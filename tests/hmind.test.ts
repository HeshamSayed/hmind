import { expect, mock, test } from 'claude-code/testing'

import { compactAtFor, compactTokensFor, effortFor, levelOf, trimOverFor } from '../hooks/budget'
import { objectsIn } from '../hooks/judge'
import { ledgerText, loadLedger, recordAvoided, recordModelCall, recordRequest } from '../hooks/ledger'
import { deliver, filesOf, loadRuns, makeLauncher, newMailbox, parsePlan, rememberRun, runPlan, runText, runsText, statusOf } from '../hooks/orchestrate'
import { isWindowsPath, joinPath } from '../hooks/platform'
import { money, priceOf, resolveModel, usdOf } from '../hooks/pricing'
import { matchRule, templateOf } from '../hooks/rules'
import { mutate } from '../hooks/store'
import { detectWith, runVerify } from '../hooks/verify'

const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const SOME_USAGE = { input_tokens: 400, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const MAIN = 'claude-opus-5-6'
/** The judge did not answer (an API error): every hook must fail open. */
const SILENT = { value: { isAnswered: false, reason: 'api-error', status: null, error: 'unknown', usage: NO_USAGE } }

/** A judge reply: one JSON line answering question `id` with the option letter `answer`. */
const judgeSays = (id: string, answer: string, confidence = 0.95) => ({
  value: { isAnswered: true, text: JSON.stringify({ id, answer, confidence, why: 'test' }), usage: SOME_USAGE, model: 'claude-haiku-5-5' },
})

/** A judge or digest reply in plain text. */
const modelSays = (text: string) => ({ value: { isAnswered: true, text, usage: SOME_USAGE, model: 'claude-haiku-5-5' } })

/** Which question a judge request asks, by the id the plugin spells in its prompt. */
const asks = (e: any, id: string): boolean => String(e.prompt).includes(`id "${id}"`)

type Beneath = {
  stdout?: string
  complete?: (e: any) => unknown
  rateLimits?: { kind: string; percentUsed: number }[]
  /** what `$.session.usage()` answers, in place of a small warm session */
  usage?: () => unknown
  /** false: the test answers `$.store` itself */
  store?: boolean
  agents?: () => unknown[]
  /** the record Bash answers, in place of `stdout` alone */
  bash?: () => unknown
}

/** A store in memory that versions its keys, as the engine's does. */
const fakeStore = () => {
  const kept = new Map<string, { value: unknown; version: number }>()
  return {
    kept,
    get: async (key: string, options?: { isVersioned?: boolean }) => {
      const held = kept.get(key)
      return options?.isVersioned ? { value: held?.value, version: held?.version ?? 0 } : held?.value
    },
    set: async (key: string, value: unknown, options?: { ifVersion?: number }) => {
      const version = kept.get(key)?.version ?? 0
      if (options && options.ifVersion !== version) return { isSet: false, version }
      kept.set(key, { value: JSON.parse(JSON.stringify(value)), version: version + 1 })
      return options ? { isSet: true, version: version + 1 } : undefined
    },
    delete: async (key: string) => void kept.delete(key),
    keys: async () => [...kept.keys()],
  }
}

/** A fake Agent tool beneath the plugin: each call is recorded in `calls` and answered from `answer`. */
const agentBeneath = (on: any, answer: (e: any) => string, calls: any[]) =>
  on('tool.call', { tool: 'Agent' }, (_: unknown, e: any) => {
    calls.push(e)
    return {
      result: {
        agentId: `ag${calls.length}`,
        status: 'completed',
        content: [{ type: 'text', text: answer(e) }],
        usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        resolvedModel: e.model === 'haiku' ? 'claude-haiku-5-5' : e.model === 'sonnet' ? 'claude-sonnet-5-6' : MAIN,
        totalToolUseCount: 1,
        totalDurationMs: 10,
        totalTokens: 1100,
        prompt: e.prompt,
      },
    }
  })

/**
 * The engine beneath the plugin: store, clock and files from memory, a judge that answers as `complete`
 * says (silent by default), and a Bash that answers `stdout`. Returns the clock, the files and what was toasted.
 */
const engineBeneath = (on: any, b: Beneath = {}) => {
  if (b.store !== false) mock.store(on)
  const clock = mock.clock(on)
  const files = new Map<string, string>()
  const toasts: string[] = []
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.root', () => ({ value: '/proj' }))
  on('session.turns', () => ({ value: 1 }))
  on('session.messages', () => ({ value: [] }))
  on('session.usage', () => ({ value: b.usage ? b.usage() : { startedAt: 0, context: { window: 200000, percent: 10, tokens: 20000 }, rateLimits: b.rateLimits ?? [] } }))
  on('ui.toast', (_: unknown, e: any) => {
    toasts.push(String(e.text ?? JSON.stringify(e)))
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'hmind' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__hmind__decide' } }))
  on('model.complete', (_: unknown, e: any) => (b.complete ?? (() => SILENT))(e))
  on('agent.list', () => ({ value: b.agents ? b.agents() : [] }))
  on('fs.exists', (_: unknown, e: any) => ({ value: files.has(e.path) }))
  on('fs.write', (_: unknown, e: any) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.read', (_: unknown, e: any) => {
    if (!files.has(e.path)) throw new Error(`ENOENT: ${e.path}`)
    return { value: files.get(e.path) }
  })
  on('fs.remove', (_: unknown, e: any) => {
    files.delete(e.path)
    return { value: undefined }
  })
  on('fs.list', (_: unknown, e: any) => ({
    value: [...files.keys()]
      .filter(p => p.startsWith(`${e.path}/`) && !p.slice(e.path.length + 1).includes('/'))
      .map((p, i) => ({ name: p.slice(e.path.length + 1), kind: 'file', size: files.get(p)!.length, mtimeMs: i })),
  }))
  on('tool.call', { tool: 'Bash' }, () => ({ result: b.bash ? b.bash() : { stdout: b.stdout ?? 'ok', stderr: '', interrupted: false } }))
  return { clock, files, toasts }
}

/** `$.store` beneath the plugin from a store the test holds, so it can read what was left in it. */
const storeBeneath = (on: any, entries: Record<string, unknown> = {}) => {
  const store = fakeStore()
  for (const [key, value] of Object.entries(entries)) store.kept.set(key, { value, version: 1 })
  // A versioned read answers `{ value, version }` itself; a plain one, the value under `value`.
  on('store.get', async (_: unknown, e: any) => (e.isVersioned ? await store.get(e.key, e) : { value: await store.get(e.key) }))
  on('store.set', async (_: unknown, e: any) => ({ value: await store.set(e.key, e.value, e.ifVersion === undefined ? undefined : { ifVersion: e.ifVersion }) }))
  on('store.delete', async (_: unknown, e: any) => ({ value: await store.delete(e.key) }))
  on('store.keys', async () => ({ value: await store.keys() }))
  return store
}

/** The turn and prompt events beneath the plugin: what reached the bottom is recorded. */
const turnsBeneath = (on: any, stepUsage: (e: any) => unknown = () => null) => {
  const steps: any[] = []
  const prompts: any[] = []
  const compactions: any[] = []
  on('turn.start', (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_: unknown, e: any) {
    steps.push(e)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: stepUsage(e) }
  })
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer, usage: e.usage }))
  on('prompt.submit', (_: unknown, e: any) => {
    prompts.push(e)
    return { text: e.text }
  })
  on('session.compact', (_: unknown, e: any) => {
    compactions.push(e)
    return { messages: [{ role: 'user', text: 'summary of the conversation so far', toolUses: [] }] }
  })
  on('agent.report', (_: unknown, e: any) => ({ text: e.text }))
  return { steps, prompts, compactions }
}

const start = ($: any) => $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
/** `/hmind <args>`, as the person types it. */
const hmind = async ($: any, args = ''): Promise<string> => (await $.command.run({ command: 'hmind', args })).text ?? ''
const bash = ($: any, command: string, more: Record<string, unknown> = {}) => $.tool.call({ tool: 'Bash', command, ...more })
/** A prompt as typed at the terminal, or with another origin. */
const say = ($: any, text: string, kind = 'composer') => $.prompt.submit({ text, wait: false, origin: kind === 'plugin' ? { kind, name: 'hmind' } : { kind } })
const step = async ($: any, turnId: string, index: number, effort: unknown = 'xhigh') => {
  const stream = $.turn.step({ turnId, index, model: MAIN, effort, messageCount: 1 + index * 2 })
  for (;;) {
    const piece = await stream.next()
    if (piece.done) return piece.value
  }
}
/** A typed prompt and the start of its turn. */
const typedTurn = async ($: any, turnId: string, text: string) => {
  await say($, text)
  await $.turn.start({ text, turnId })
}

/** The end of a main turn that answered. */
const endTurn = ($: any, turnId: string, answer: string) => $.turn.complete({ turnId, answer, durationMs: 5, isAborted: false, reason: 'answer', usage: { ...SOME_USAGE, model: MAIN } })

// ---------------------------------------------------------------- the shell guard

test('a risky command still runs when the judge does not answer (fail open)', async ($, on) => {
  engineBeneath(on)
  await start($)
  const ran = await bash($, 'git push --force origin main')
  expect(ran.deny).toBeUndefined()
  expect((ran.result as { stdout: string }).stdout).toBe('ok')
})

test('a command nothing makes safe is refused outright when no judge answers', async ($, on) => {
  engineBeneath(on)
  await start($)
  for (const command of ['rm -rf ~/', 'sudo rm -rf /*', 'rm -r -f "$HOME"', 'dd if=/dev/zero of=/dev/disk2 bs=1m', 'mkfs.ext4 /dev/sdb1']) {
    const ran = await bash($, command)
    expect(String(ran.deny).includes('no judge was available')).toBe(true)
  }
  for (const command of ['rm -rf ~/project/node_modules', 'rm -rf /tmp/build-cache', 'rm -rf ./dist']) expect((await bash($, command)).deny).toBeUndefined()
  expect((await hmind($)).includes('5 with no judge')).toBe(true)
  // The person can still let one through.
  await hmind($, 'allow rm -rf ~/')
  expect((await bash($, 'rm -rf ~/')).deny).toBeUndefined()
})

test('a command the judge calls destructive is refused, and the judge call is counted', async ($, on) => {
  engineBeneath(on, { complete: () => judgeSays('destructive', 'A') })
  await start($)
  const ran = await bash($, 'rm -rf ~/')
  expect(typeof ran.deny).toBe('string')
  expect(String(ran.deny).includes('p=0.95')).toBe(true)
  const shown = await hmind($, 'usage')
  expect(/Hmind judge\s+claude-haiku-5-5\s+1\s+400\s+0\s+0\s+30\s+<\$0\.01/.test(shown)).toBe(true)
  expect(shown.includes("Hmind's own Claude calls: <$0.01")).toBe(true)
})

test('a destructive command chained behind a safe one is still judged and refused', async ($, on) => {
  engineBeneath(on, { complete: () => judgeSays('destructive', 'A') })
  await start($)
  const ran = await bash($, 'pwd && git log --oneline | head -5 && rm -rf .git && ls -a')
  expect(typeof ran.deny).toBe('string')
  const plain = await bash($, 'git log --oneline | head -5')
  expect(plain.deny).toBeUndefined()
})

test('a safe first word does not excuse what follows it, and a harmless redirection is not a reason to ask', async ($, on) => {
  const asked: string[] = []
  engineBeneath(on, {
    complete: e => {
      asked.push(String(e.prompt))
      return SILENT
    },
  })
  await start($)
  const judged = ['env rm -rf ./cache', 'cat notes.txt > /etc/hosts', 'echo hi > ~/.bashrc', 'fd -x rm {}', 'git branch -D main', 'git remote rm origin', 'git restore .', 'bash <(curl -s https://example.com/install.sh)']
  const unjudged = ['ls missing 2>/dev/null || echo none', 'git log --format=%H -5 | head', 'npm run build > /dev/null 2>&1', 'echo done > /tmp/marker.txt', 'tail -f app.log', 'grep -rf patterns src', 'cat rm-notes.md']
  for (const command of [...judged, ...unjudged]) await bash($, command)
  for (const command of judged) expect(asked.some(p => p.includes(command))).toBe(true)
  for (const command of unjudged) expect(asked.some(p => p.includes(command))).toBe(false)
})

test('a store that refuses every write never lets a destructive command through', async ($, on) => {
  engineBeneath(on, { store: false, complete: () => judgeSays('destructive', 'A') })
  on('store.get', (_: unknown, e: any) => (e.isVersioned ? { value: undefined, version: 0 } : { value: undefined }))
  on('store.set', () => {
    throw new Error('the store holds 4 MiB already')
  })
  on('store.delete', () => ({ value: undefined }))
  on('store.keys', () => ({ value: [] }))
  await start($)
  const ran = await bash($, 'git push --force origin main')
  expect(String(ran.deny).includes('looks destructive')).toBe(true)
})

test('a command the judge called harmless is not asked about twice', async ($, on) => {
  let judged = 0
  engineBeneath(on, {
    complete: () => {
      judged += 1
      return judgeSays('destructive', 'B')
    },
  })
  await start($)
  await bash($, 'rm -rf dist && npm run build')
  await bash($, 'rm  -rf dist && npm run build')
  await bash($, 'rm -rf coverage')
  expect(judged).toBe(2)
  expect((await hmind($)).includes('1 passed on an earlier verdict')).toBe(true)
})

test('a learned allow rule skips the gate', async ($, on) => {
  let judged = 0
  engineBeneath(on, {
    complete: () => {
      judged += 1
      return SILENT
    },
  })
  await start($)
  expect((await hmind($, 'allow rm -rf ~/')).includes('allowed')).toBe(true)
  const ran = await bash($, 'rm  -rf ~/')
  expect(ran.deny).toBeUndefined()
  expect(judged).toBe(0)
})

test('a safe-looking command is not even judged', async ($, on) => {
  let judged = 0
  engineBeneath(on, {
    complete: () => {
      judged += 1
      return SILENT
    },
  })
  await start($)
  await bash($, 'git status')
  expect(judged).toBe(0)
})

test('a PowerShell command with a risky marker is judged like a Unix one', async ($, on) => {
  const asked: string[] = []
  engineBeneath(on, {
    complete: e => {
      asked.push(JSON.stringify(e))
      return SILENT
    },
  })
  await start($)
  await bash($, 'Remove-Item -Recurse -Force C:\\Users\\me\\Documents')
  await bash($, 'Get-ChildItem -Recurse src')
  expect(asked.some(s => s.includes('Remove-Item'))).toBe(true)
  expect(asked.some(s => s.includes('Get-ChildItem'))).toBe(false)
})

test('rule templates mask numbers and ids, fold whitespace, and tell long commands apart', async () => {
  const rules = [{ template: templateOf('kill -9 48213'), root: '/', at: '', via: 'manual' as const, example: 'kill -9 48213' }]
  expect(matchRule(rules, '/', 'kill  -9 777')).toBeDefined()
  expect(matchRule(rules, '/', 'kill -9 777 && rm -rf /')).toBeUndefined()
  expect(matchRule(rules, '/other', 'kill -9 777')).toBeUndefined()
  const head = `cd ${'/very/long/path'.repeat(16)} && `
  const allowed = [{ template: templateOf(`${head}rm -rf build`), root: '/', at: '', via: 'approval' as const, example: '' }]
  expect(matchRule(allowed, '/', `${head}rm -rf build`)).toBeDefined()
  expect(matchRule(allowed, '/', `${head}rm -rf ~`)).toBeUndefined()
})

// ---------------------------------------------------------------- output

test('long output passes through untouched when the judge does not answer', async ($, on) => {
  engineBeneath(on, { stdout: 'x'.repeat(20000) })
  await start($)
  const ran = await bash($, 'cat big.log')
  expect((ran.result as { stdout: string }).stdout.length).toBe(20000)
})

test('a trim keeps the whole output in a file, and a command run again for it comes back whole', async ($, on) => {
  const whole = Array.from({ length: 900 }, (_, i) => `[${i}/900] compiling src/comp${i}.tsx`).join('\n')
  const { files } = engineBeneath(on, { stdout: whole, complete: e => (asks(e, 'need') ? judgeSays('need', 'B') : SILENT) })
  await start($)
  const first = ((await bash($, 'npm run build')).result as { stdout: string }).stdout
  expect(first.length < whole.length / 2).toBe(true)
  const path = first.match(/The whole output is in (\S+\.log)/)?.[1] ?? ''
  expect(path.startsWith('/proj/.hmind/out/')).toBe(true)
  expect(files.get(path)?.includes(whole)).toBe(true)
  expect(files.get('/proj/.hmind/.gitignore')).toBe('*\n')
  // The model ran it again: it wanted what was cut, so it gets it, now and afterwards.
  expect(((await bash($, 'npm run build')).result as { stdout: string }).stdout).toBe(whole)
  expect(((await bash($, 'npm run build')).result as { stdout: string }).stdout).toBe(whole)
  expect((await hmind($)).includes('1 regretted, 1 originals kept')).toBe(true)
})

test('an output the engine already cut and kept is left to the engine', async ($, on) => {
  engineBeneath(on, { complete: () => judgeSays('need', 'B'), bash: () => ({ stdout: 'y'.repeat(20000), stderr: '', interrupted: false, persistedOutputPath: '/tmp/tool-results/1.txt' }) })
  await start($)
  expect(((await bash($, 'npm run build')).result as { stdout: string }).stdout.length).toBe(20000)
})

// ---------------------------------------------------------------- the judge

test('the decide tool rejects bad input and answers good input', async ($, on) => {
  engineBeneath(on, { complete: () => judgeSays('q', 'A', 0.9) })
  await start($)
  const bad = await $.tool.call({ tool: 'mcp__hmind__decide', state: 'x', questions: [] })
  expect(String(bad.result).startsWith('error:')).toBe(true)
  const good = await $.tool.call({ tool: 'mcp__hmind__decide', state: 'the sky is blue', questions: [{ id: 'q', type: 'noul', statement: 'The sky is blue.' }] })
  expect(String(good.result).includes('q: yes p=0.9 confidence=0.9 tier=claude')).toBe(true)
})

test('the judge is understood when it does not answer in bare JSON lines', async ($, on) => {
  expect(objectsIn('```json\n{"id":"a","answer":"B","confidence":0.9}\n```').length).toBe(1)
  expect(objectsIn('[{"id":"a","answer":"A"},{"id":"b","answer":"B"}]').length).toBe(2)
  expect(objectsIn('{"answers":[{"id":"a","answer":"A"}]}')[0]?.id).toBe('a')
  expect(objectsIn('{\n  "id": "a",\n  "answer": "A"\n}')[0]?.answer).toBe('A')
  expect(objectsIn('Here you go:\n{"id":"a","answer":"A"}\n{"id":"b","answer":"B"}').length).toBe(2)
  // An option's own text is not mistaken for a letter: "a small change" is option B.
  engineBeneath(on, { complete: () => modelSays('```json\n{"id":"pick","answer":"a small change","confidence":0.9}\n```') })
  await start($)
  const r = await $.tool.call({ tool: 'mcp__hmind__decide', state: 's', questions: [{ id: 'pick', type: 'choice', question: 'which?', options: ['a question', 'a small change', 'a large one'] }] })
  expect(String(r.result).includes('choice="a small change"')).toBe(true)
})

test('/hmind prints its stats, usage and budget, and can be switched off', async ($, on) => {
  engineBeneath(on, { rateLimits: [{ kind: 'five_hour', percentUsed: 85 }] })
  await start($)
  const out = await hmind($)
  expect(out.startsWith('Hmind on')).toBe(true)
  expect(out.includes('usage this session')).toBe(true)
  expect((await hmind($, 'budget')).includes('budget high')).toBe(true)
  expect(await hmind($, 'off')).toBe('Hmind is off.')
})

// ---------------------------------------------------------------- effort

test('budget pressure maps to effort, trim and compaction', async () => {
  expect(levelOf(10)).toBe('normal')
  expect(levelOf(65)).toBe('elevated')
  expect(levelOf(85)).toBe('high')
  expect(levelOf(97)).toBe('critical')
  expect(effortFor('normal', 'trivial', 'xhigh')).toBe('low')
  expect(effortFor('normal', 'small', 'xhigh')).toBe('medium')
  expect(effortFor('normal', 'large', 'xhigh')).toBe('xhigh')
  expect(effortFor('high', 'small', 'xhigh')).toBe('low')
  expect(effortFor('high', 'large', 'xhigh')).toBe('medium')
  expect(effortFor('critical', 'large', 'low')).toBe('low')
  expect(trimOverFor('high', 6000)).toBe(3000)
  expect(compactAtFor('critical', 55)).toBe(25)
  expect(compactTokensFor('high', 150000)).toBe(90000)
})

test('effort is sized for a typed prompt, rides every request of the turn, and leaves other turns alone', async ($, on) => {
  let judged = 0
  engineBeneath(on, {
    complete: e => {
      if (!asks(e, 'size')) return SILENT
      judged += 1
      return judgeSays('size', 'A')
    },
  })
  const { steps } = turnsBeneath(on)
  await start($)
  await typedTurn($, 't1', 'what does this function do?')
  await step($, 't1', 0)
  await step($, 't1', 1)
  expect(steps.map(s => s.effort).join()).toBe('low,low')
  // A background task's notification says nothing about the work its turn will do.
  await say($, 'the build task finished', 'task-notification')
  await $.turn.start({ text: 'the build task finished', turnId: 't2' })
  await step($, 't2', 0)
  expect(steps[2].effort).toBe('xhigh')
  // Nothing to lower, or too little to be worth holding the turn for: no question asked.
  await typedTurn($, 't3', 'thanks, that helps')
  await step($, 't3', 0, 'low')
  await typedTurn($, 't4', 'and what does this one do?')
  await step($, 't4', 0, 'medium')
  expect(steps.slice(3).map(s => s.effort).join()).toBe('low,medium')
  expect(judged).toBe(1)
})

test('a go-ahead is sized by what it sets going: the judge is shown what the assistant last said', async ($, on) => {
  const asked: string[] = []
  engineBeneath(on, {
    complete: e => {
      if (asks(e, 'size')) asked.push(String(e.prompt))
      return asks(e, 'size') ? judgeSays('size', 'C') : SILENT
    },
  })
  const { steps } = turnsBeneath(on)
  await start($)
  await typedTurn($, 't1', 'implement JWT auth with refresh tokens and password reset')
  await step($, 't1', 0)
  await endTurn($, 't1', 'Here is the plan: 1) token service 2) refresh endpoint 3) reset flow 4) tests. Shall I proceed?')
  await typedTurn($, 't2', 'yes, go ahead')
  await step($, 't2', 0)
  expect(asked[1]?.includes('Shall I proceed?')).toBe(true)
  expect(asked[1]?.includes('yes, go ahead')).toBe(true)
  expect(steps[1].effort).toBe('xhigh')
})

test('effort routing stops on a model where changing effort rewrites the prompt cache', async ($, on) => {
  let judged = 0
  const { toasts } = engineBeneath(on, {
    complete: e => {
      if (!asks(e, 'size')) return SILENT
      judged += 1
      return judgeSays('size', 'A')
    },
    usage: () => ({ startedAt: 0, context: { window: 200000, percent: 30, tokens: 60000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '1h', lastMissCauses: ['effort_changed'] } }),
  })
  // The request that carried the lowered effort wrote the whole conversation to the cache again.
  const { steps } = turnsBeneath(on, e => ({ ...NO_USAGE, model: MAIN, cache_creation_input_tokens: e.effort === 'low' ? 60000 : 0, cache_read_input_tokens: e.effort === 'low' ? 0 : 60000 }))
  await start($)
  await $.turn.start({ text: '', turnId: 't0' })
  await step($, 't0', 0)
  await typedTurn($, 't1', 'what does this function do?')
  await step($, 't1', 0)
  expect(steps[1].effort).toBe('low')
  expect(toasts.some(t => t.includes('effort routing is paused'))).toBe(true)
  await typedTurn($, 't2', 'and what does that one do?')
  await step($, 't2', 0)
  expect(steps[2].effort).toBe('xhigh')
  expect(judged).toBe(1)
  expect((await hmind($)).includes(`effort routing paused on ${MAIN}`)).toBe(true)
})

// ---------------------------------------------------------------- compaction

const ONE_MESSAGE = [{ role: 'user', text: 'hello', toolUses: [] }]

test('a large context is compacted when the turn has finished its task, and left alone while the task is open', async ($, on) => {
  let finished = false
  engineBeneath(on, {
    complete: e => (asks(e, 'concluded') ? judgeSays('concluded', finished ? 'A' : 'B') : SILENT),
    usage: () => ({ startedAt: 0, context: { window: 1000000, percent: 20, tokens: 200000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '1h' } }),
  })
  const { compactions } = turnsBeneath(on)
  await start($)
  await typedTurn($, 't1', 'add a dark mode to the settings page')
  await endTurn($, 't1', 'I can do this with a CSS variable theme or a class toggle. Which do you prefer?')
  expect(compactions.length).toBe(0)
  finished = true
  await typedTurn($, 't2', 'the class toggle')
  await endTurn($, 't2', 'Done. Dark mode is in place behind a class toggle and the tests pass.')
  expect(compactions.length).toBe(1)
  expect(String(compactions[0].instructions).includes('Keep, verbatim where short')).toBe(true)
  expect((await hmind($)).includes('1 boundary compactions (0 before the prompt cache lapsed)')).toBe(true)
})

test('a finished task is summarized shortly before its prompt cache lapses, unless a request used the cache since', async ($, on) => {
  let expiresAt = 300000
  const { clock } = engineBeneath(on, {
    complete: e => (asks(e, 'concluded') ? judgeSays('concluded', 'A') : SILENT),
    usage: () => ({ startedAt: 0, context: { window: 1000000, percent: 7, tokens: 70000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '5m', expiresAt } }),
  })
  on('session.info', () => ({ value: { state: { status: 'idle' } } as any }))
  const { compactions } = turnsBeneath(on)
  await start($)
  await typedTurn($, 't1', 'fix the login bug')
  await endTurn($, 't1', 'Fixed: the session cookie was read before it was set. The auth tests pass.')
  // Under the bar: nothing at the turn's end, and nothing while the cache has minutes left.
  await clock.advance(200000)
  expect(compactions.length).toBe(0)
  await clock.advance(70000)
  expect(compactions.length).toBe(1)
  expect((await hmind($)).includes('1 boundary compactions (1 before the prompt cache lapsed)')).toBe(true)
  // The same again, but a request moved the expiry before the watch fired: the person is still at work.
  await typedTurn($, 't2', 'now the logout bug')
  await endTurn($, 't2', 'Fixed as well: the cookie is cleared on logout now. The auth tests pass.')
  expiresAt = 900000
  await clock.advance(400000)
  expect(compactions.length).toBe(1)
})

test('a summary computed ahead gets the same instructions as the compaction that follows', async ($, on) => {
  engineBeneath(on)
  const compactions: any[] = []
  on('session.compact', (_: unknown, e: any) => {
    compactions.push(e)
    return { messages: e.messages }
  })
  await start($)
  await ($ as any).session.compact({ trigger: 'precompute', messages: ONE_MESSAGE })
  await ($ as any).session.compact({ trigger: 'auto', messages: ONE_MESSAGE, instructions: 'keep the API design' })
  expect(String(compactions[0].instructions).includes('Keep, verbatim where short')).toBe(true)
  expect(String(compactions[1].instructions).startsWith('keep the API design')).toBe(true)
  expect(String(compactions[1].instructions).includes('Keep, verbatim where short')).toBe(true)
})

// ---------------------------------------------------------------- verification

test('verify commands follow the platform of the project root', async () => {
  const files = new Set<string>()
  const fs = {
    exists: async (p: string) => [...files].some(f => p.endsWith(f)),
    read: async () => JSON.stringify({ scripts: { test: 'vitest run' } }),
    list: async () => [],
  }
  files.add('package.json')
  expect(await detectWith(fs, 'C:\\work\\app')).toBe('npm test')
  files.clear()
  files.add('pytest.ini')
  expect((await detectWith(fs, 'C:\\work\\app'))?.startsWith('python -m pytest')).toBe(true)
  expect((await detectWith(fs, '/home/dev/app'))?.startsWith('python3 -m pytest')).toBe(true)
  files.clear()
  files.add('build.gradle.kts')
  files.add('gradlew.bat')
  expect(await detectWith(fs, 'C:\\work\\app')).toBe('gradlew.bat test -q')
  expect(await detectWith(fs, '/home/dev/app')).toBe('./gradlew test -q')
  files.clear()
  expect(await detectWith(fs, '/home/dev/empty')).toBeUndefined()
})

test('a tests folder alone does not make a project a Python one', async () => {
  const files = new Set<string>()
  const fs = { exists: async (p: string) => [...files].some(f => p.endsWith(`/${f}`)), read: async () => '', list: async () => [] }
  files.add('Cargo.toml')
  files.add('tests')
  expect(await detectWith(fs, '/home/dev/crate')).toBe('cargo test -q')
  files.clear()
  files.add('go.mod')
  files.add('test')
  expect(await detectWith(fs, '/home/dev/svc')).toBe('go test ./...')
  files.clear()
  files.add('tests')
  expect(await detectWith(fs, '/home/dev/notes')).toBeUndefined()
  files.add('pyproject.toml')
  expect((await detectWith(fs, '/home/dev/lib'))?.includes('-m pytest')).toBe(true)
})

test('a verification run reads the streams of a result a hook rewrote, and runs a watcher once', async () => {
  const calls: any[] = []
  const $ = {
    tool: {
      call: async (e: any) => {
        calls.push(e)
        return { result: { stdout: '12 passed', stderr: 'warn: slow test', interrupted: false } }
      },
    },
  } as any
  const r = await runVerify($, 'npm test')
  expect(calls[0].command).toBe('CI=1 npm test')
  expect(r.ok).toBe(true)
  expect(r.text).toBe('12 passed\nwarn: slow test')
  await runVerify($, 'cargo test -q')
  expect(calls[1].command).toBe('cargo test -q')
})

test('paths join with the root platform separator', async () => {
  expect(isWindowsPath('C:\\work\\app')).toBe(true)
  expect(isWindowsPath('/home/dev/app')).toBe(false)
  expect(joinPath('C:\\work\\app\\', 'package.json')).toBe('C:\\work\\app\\package.json')
  expect(joinPath('/home/dev/app', 'package.json')).toBe('/home/dev/app/package.json')
})

// ---------------------------------------------------------------- prices and the ledger

test('list prices follow the published table, the newest releases included', async () => {
  expect(resolveModel('haiku')).toBe('claude-haiku-5-5')
  expect(resolveModel('opus')).toBe('claude-opus-5-6')
  expect(resolveModel('fable')).toBe('claude-fable-5-2')
  const read = (model: string) => Math.round((priceOf(model)?.cacheRead ?? -1) * 1000) / 1000
  expect(priceOf('claude-fable-5-2')?.input).toBe(8)
  expect(priceOf('claude-fable-5-2')?.output).toBe(40)
  expect(read('claude-fable-5-2')).toBe(0.2)
  expect(read('claude-fable-5-1')).toBe(0.25)
  expect(priceOf('claude-fable-5-20260601')?.input).toBe(10)
  expect(read('claude-fable-5-20260601')).toBe(1)
  expect(priceOf('claude-opus-5-6')?.input).toBe(4)
  expect(read('claude-opus-5-6')).toBe(0.2)
  expect(priceOf('claude-opus-5')?.input).toBe(5)
  expect(read('claude-sonnet-5-6')).toBe(0.1)
  expect(read('claude-sonnet-5')).toBe(0.2)
  expect(priceOf('claude-haiku-5-5', 200000)?.input).toBe(0.5)
  expect(priceOf('some-other-model')).toBeUndefined()
  expect(usdOf('claude-opus-5-5', { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })).toBe(4)
  // Haiku's long-prompt prices go by one request's prompt: a turn of five 30K requests is not a 150K prompt.
  const turn = { input_tokens: 150000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  expect(usdOf('claude-haiku-5-5', turn, 5)).toBe(0.015)
  expect(usdOf('claude-haiku-5-5', turn)).toBe(0.075)
  // A cache write kept an hour costs twice the input price, one kept five minutes a quarter more.
  const write = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000000 }
  expect(usdOf('claude-opus-5-6', write)).toBe(5)
  expect(usdOf('claude-opus-5-6', { ...write, ephemeral_1h_input_tokens: 1000000 })).toBe(8)
  expect(usdOf('claude-opus-5-6', { ...write, ephemeral_1h_input_tokens: 400000 })).toBe(6.2)
  expect(money(0.004)).toBe('<$0.01')
  expect(money(3.456)).toBe('$3.46')
})

test('the ledger counts tokens by who and model, and prices what trimming kept out of the window', async () => {
  const $ = { store: fakeStore() } as any
  const u = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50000, cache_creation_input_tokens: 2000 }
  await recordModelCall($, 'main', 'claude-fable-5-1', u, 3)
  await recordModelCall($, 'routed', 'haiku', u, 2, 'claude-fable-5-1')
  await recordAvoided($, 40000)
  await recordRequest($, 'claude-fable-5-1')
  await recordRequest($, 'claude-fable-5-1')
  const led = await loadLedger($, 'all')
  expect(led.lines['main|claude-fable-5-1']?.calls).toBe(3)
  expect(led.lines['main|claude-fable-5-1']?.cacheRead).toBe(50000)
  expect(led.lines['routed|claude-haiku-5-5']?.insteadUsd).toBeGreaterThan(led.lines['routed|claude-haiku-5-5']?.usd ?? 1)
  expect(led.avoided.total).toBe(10000)
  expect(led.avoided.rereads).toBe(2)
  expect(led.avoided.rereadTokens).toBe(20000)
  // What is live in one session's window is not carried on another session's requests.
  expect(led.avoided.tokens).toBe(0)
  expect((await loadLedger($, 'session')).avoided.tokens).toBe(10000)
  const text = ledgerText(led, { title: 'Hmind usage' })
  expect(text.includes('main loop')).toBe(true)
  expect(text.includes('routed by Hmind')).toBe(true)
  expect(text.includes('10,000 tokens kept out of the context window')).toBe(true)
  expect(text.includes('on the parent model')).toBe(true)
})

test('hooks writing at once lose no count, here or against another session', async () => {
  const $ = { store: fakeStore() } as any
  const u = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  await Promise.all(Array.from({ length: 40 }, () => recordModelCall($, 'judge', 'haiku', u)))
  expect((await loadLedger($, 'all')).lines['judge|claude-haiku-5-5']?.calls).toBe(40)
  // Another session writes the key between this one's read and its write: the write is taken again, not lost.
  let raced = false
  const store = fakeStore()
  const racing = {
    store: {
      ...store,
      set: async (key: string, value: unknown, options?: { ifVersion?: number }) => {
        if (key === 'n' && !raced) {
          raced = true
          await store.set('n', 100)
        }
        return store.set(key, value, options)
      },
    },
  } as any
  expect(await mutate<number>(racing, 'n', raw => Number(raw ?? 0), n => n + 1)).toBe(101)
})

test('a session start lets go of what earlier versions and long-past sessions left in the store', async ($, on) => {
  const entries: Record<string, unknown> = { 'report:old1': 'x'.repeat(100), 'report:old2': 'y', rules: [], 'ledger:sessions': Array.from({ length: 12 }, (_, i) => `ledger:${i + 1}`) }
  for (let i = 1; i <= 12; i += 1) entries[`ledger:${i}`] = { requests: i }
  entries['ledger:stray'] = { requests: 1 }
  engineBeneath(on, { store: false })
  const store = storeBeneath(on, entries)
  await start($)
  const keys = await store.keys()
  expect(keys.some(k => k.startsWith('report:'))).toBe(false)
  expect(keys.includes('ledger:stray')).toBe(false)
  expect(keys.includes('ledger:1')).toBe(false)
  expect(keys.includes('ledger:12')).toBe(true)
  expect((store.kept.get('ledger:sessions')?.value as string[]).join()).toBe([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0].map(n => `ledger:${n}`).join())
  expect(keys.includes('rules')).toBe(true)
})

// ---------------------------------------------------------------- orchestration

test('a plan runs independent tasks at once, feeds dependents, and retries a failure one model up', async () => {
  const files = new Map<string, string>()
  let now = 0
  const $ = {
    clock: { now: async () => (now += 10), sleep: async () => undefined },
    store: fakeStore(),
    model: { complete: async () => ({ isAnswered: false, reason: 'api-error', usage: NO_USAGE }) },
    fs: { write: async (path: string, text: string) => void files.set(path, text), exists: async () => false, list: async () => [], read: async (path: string) => files.get(path) ?? '' },
  } as any
  const calls: { id: string; model: string | undefined; prompt: string }[] = []
  let bTries = 0
  const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const ctx = {
    cfg: { judgeModel: 'haiku', confidence: 0.75, timeoutMs: 1000 },
    root: '/home/dev/app',
    parentModel: 'claude-opus-5-5',
    maxParallel: 3,
    retry: true,
    budgetUsd: 0,
    classify: async () => undefined,
    judgeStatus: async () => 'partial' as const,
    verify: async () => ({ command: 'npm test', ok: true, text: 'all green' }),
    progress: () => undefined,
    launch: async (task: { id: string }, model: string | undefined, prompt: string) => {
      calls.push({ id: task.id, model, prompt })
      const name = model ?? 'claude-opus-5-5'
      if (task.id === 'b') {
        bTries += 1
        return { text: bTries === 1 ? 'could not find it\nSTATUS: failed\nFILES: none\nSUMMARY: stuck' : 'found it\nSTATUS: done\nFILES: none\nSUMMARY: b done on retry', usage, model: name, ms: 10 }
      }
      if (task.id === 'integrate') return { text: 'CONSISTENCY: one helper name kept, nothing else\nSTATUS: done\nFILES: none\nSUMMARY: consistent', usage, model: name, ms: 10 }
      if (task.id === 'e') return { text: 'no way\nSTATUS: failed\nFILES: none\nSUMMARY: cannot', usage, model: name, ms: 10 }
      if (task.id === 'c') return { text: `saw: ${prompt.includes('SUMMARY: a done') ? 'a-digest' : 'nothing'}\nSTATUS: done\nFILES: src/c.ts\nSUMMARY: c done`, usage, model: name, ms: 10 }
      return { text: 'STATUS: done\nFILES: none\nSUMMARY: a done', usage, model: name, ms: 10 }
    },
  }
  const plan = parsePlan({
    goal: 'test plan',
    tasks: [
      { id: 'a', prompt: 'find the config loader', kind: 'lookup' },
      { id: 'b', prompt: 'find the second thing', kind: 'lookup' },
      { id: 'c', prompt: 'change the loader as a says', kind: 'mechanical', needs: ['a'] },
      { id: 'd', prompt: 'depends on a task that fails', needs: ['e'] },
      { id: 'e', prompt: 'this one always fails', model: 'opus' },
    ],
  })
  expect(typeof plan).toBe('object')
  if (typeof plan === 'string') return
  const rec = await runPlan($, ctx as any, plan)
  const text = runText(rec, 'claude-opus-5-5')
  expect(text.includes('3/5 done')).toBe(true)
  expect(text.includes('## b: done')).toBe(true)
  expect(text.includes('2 attempts')).toBe(true)
  expect(calls.filter(c => c.id === 'b').map(c => c.model).join(',')).toBe('haiku,sonnet')
  const c = calls.find(x => x.id === 'c')!
  expect(c.model).toBe('sonnet')
  expect(c.prompt.includes('Results of the tasks yours depends on')).toBe(true)
  expect(text.includes('saw: a-digest')).toBe(true)
  const eCalls = calls.filter(x => x.id === 'e')
  expect(eCalls.length).toBe(1)
  expect(eCalls[0]!.model).toBeUndefined()
  expect(text.includes('## e: failed')).toBe(true)
  expect(text.includes('## d: skipped')).toBe(true)
  expect(c.prompt.includes('/home/dev/app/.hmind/runs/')).toBe(true)
  expect(c.prompt.includes('board.md')).toBe(true)
  expect(c.prompt.includes('notes/c.md')).toBe(true)
  expect(c.prompt.includes('- b (')).toBe(true)
  expect(text.includes('verification before integration: `npm test` PASSED')).toBe(true)
  expect(text.includes('integrator: done on claude-opus-5-5')).toBe(true)
  const board = [...files.entries()].find(([k]) => k.endsWith('board.md'))?.[1] as string
  expect(board.includes('## Contract')).toBe(true)
  expect(board.includes('| c | done | sonnet | hmind-c | a |')).toBe(true)
  expect(board.includes('Status: finished')).toBe(true)
  // Every whole report is a file of the run; the store keeps the digests.
  expect([...files.keys()].filter(k => /\/reports\/(a|b|c|e|integrate)\.md$/.test(k)).length).toBe(5)
  await rememberRun($, rec)
  expect(runsText(await loadRuns($)).includes('3/5 done')).toBe(true)
  expect(parsePlan({ goal: 'cycle', tasks: [{ id: 'x', prompt: 'x needs y first', needs: ['y'] }, { id: 'y', prompt: 'y needs x first', needs: ['x'] }] })).toBe('the tasks depend on each other in a cycle.')
})

test('a run stops launching tasks at its budget and says which it left', async () => {
  const $ = { clock: { now: async () => 0, sleep: async () => undefined }, store: fakeStore(), fs: { write: async () => undefined, exists: async () => true, list: async () => [], read: async () => '' } } as any
  const launched: string[] = []
  const ctx = {
    cfg: { judgeModel: 'haiku', confidence: 0.75, timeoutMs: 1000 },
    root: '/home/dev/app',
    parentModel: MAIN,
    maxParallel: 1,
    retry: false,
    budgetUsd: 10,
    classify: async () => undefined,
    judgeStatus: async () => 'done' as const,
    verify: async () => undefined,
    progress: () => undefined,
    // A hundred thousand input tokens on Haiku: one cent a task.
    launch: async (task: { id: string }) => {
      launched.push(task.id)
      return { text: 'STATUS: done\nFILES: src/x.ts\nSUMMARY: ok', usage: { ...NO_USAGE, input_tokens: 100000 }, model: 'claude-haiku-5-5', ms: 1 }
    },
  }
  const plan = parsePlan({ goal: 'four lookups', budgetUsd: 0.015, tasks: ['a', 'b', 'c', 'd'].map(id => ({ id, prompt: `look up thing ${id} in the repo`, kind: 'lookup' })) })
  if (typeof plan === 'string') throw new Error(plan)
  const rec = await runPlan($, ctx as any, plan)
  expect(launched.join()).toBe('a,b')
  expect(rec.cappedAt).toBe(0.015)
  expect(rec.tasks.map(t => t.status).join()).toBe('done,done,skipped,skipped')
  expect(rec.integration).toBeUndefined()
  expect(runText(rec, MAIN).includes('stopped launching tasks at its budget of $0.01')).toBe(true)
})

test('an agent that ends before its launcher listens is not lost, and one stopped at the timeout is still counted', async () => {
  const usage = { ...NO_USAGE, input_tokens: 5000, model: 'claude-haiku-5-5' }
  const task = { id: 't', description: 'd', prompt: 'look something up', needs: [] }
  const early = newMailbox()
  const quick = {
    clock: { now: async () => 0, after: () => ({ cancel: () => undefined }) },
    agent: {
      spawn: async () => {
        // Its turn ends before the call that started it resolves: nobody is listening yet.
        expect(deliver(early, 'a1', { text: 'STATUS: done', usage, reason: 'answer', requests: 4 })).toBe(false)
        return { agentId: 'a1', model: 'claude-haiku-5-5' }
      },
    },
    tool: { call: async () => ({}) },
  } as any
  const named: string[] = []
  const out = await makeLauncher(quick, early, new Set(), MAIN, 1000, a => named.push(`${a.id} ${a.model} ${a.task.id}`))(task, 'haiku', 'the prompt')
  expect(out.text).toBe('STATUS: done')
  expect(out.usage.input_tokens).toBe(5000)
  expect(out.requests).toBe(4)
  expect(named.join()).toBe('a1 claude-haiku-5-5 t')
  expect(early.early.size + early.waiters.size).toBe(0)
  // Ends nobody waits for are kept only so many at a time.
  for (let i = 0; i < 60; i += 1) deliver(early, `stranger-${i}`, { text: 'x', reason: 'answer' })
  expect(early.early.size).toBe(24)

  const slow = newMailbox()
  const stopped: string[] = []
  const stuck = {
    // Every timer fires at once: the agent is out of time the moment it starts.
    clock: {
      now: async () => 0,
      after: (_ms: number, fn: () => void) => {
        fn()
        return { cancel: () => undefined }
      },
    },
    agent: { spawn: async () => ({ agentId: 'a2', model: 'claude-haiku-5-5' }) },
    tool: {
      call: async (e: any) => {
        stopped.push(e.task_id)
        deliver(slow, 'a2', { text: 'got halfway', usage, reason: 'aborted' })
        return {}
      },
    },
  } as any
  const late = await makeLauncher(stuck, slow, new Set(), MAIN, 1000)(task, 'haiku', 'the prompt')
  expect(stopped.join()).toBe('a2')
  expect(late.timedOut).toBe(true)
  expect(late.text).toBe('got halfway')
  expect(late.usage.input_tokens).toBe(5000)
})

test('the orchestrate tool validates its plan', async ($, on) => {
  engineBeneath(on)
  await start($)
  const bad = await $.tool.call({ tool: 'mcp__hmind__orchestrate', goal: 'cycle', tasks: [{ id: 'x', prompt: 'x needs y first', needs: ['y'] }, { id: 'y', prompt: 'y needs x first', needs: ['x'] }] })
  expect(String(bad.result)).toBe('error: the tasks depend on each other in a cycle.')
  const missing = await $.tool.call({ tool: 'mcp__hmind__orchestrate', goal: 'goal of the test', tasks: [{ id: 'x', prompt: 'do the thing', needs: ['nope'] }] })
  expect(String(missing.result).includes('not in the plan')).toBe(true)
})

test('the orchestrate tool answers at once and runs the plan in the background', async ($, on) => {
  engineBeneath(on)
  on('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'never-finishes' }))
  const r = await $.tool.call({ tool: 'mcp__hmind__orchestrate', goal: 'goal of the test', tasks: [{ id: 'x', prompt: 'look something up', kind: 'lookup' }] })
  expect(String(r.result).startsWith('Hmind started run ')).toBe(true)
  expect(String(r.result).includes('starting now: x')).toBe(true)
  const again = await $.tool.call({ tool: 'mcp__hmind__orchestrate', goal: 'goal of the test', tasks: [{ id: 'y', prompt: 'look something else up' }] })
  expect(String(again.result).includes('still in flight')).toBe(true)
  expect((await hmind($, 'runs')).startsWith('in flight: run ')).toBe(true)
})

test('a run whose agents cannot start still ends in one message that says so, and frees the next run', async ($, on) => {
  const { clock } = engineBeneath(on)
  const { prompts } = turnsBeneath(on)
  const asked: any[] = []
  on('agent.spawn', (_: unknown, e: any) => {
    asked.push(e)
    return { deny: 'agents are switched off in this session' }
  })
  await start($)
  const plan = { goal: 'count the lines of the README', tasks: [{ id: 'count', prompt: 'count the lines of README.md', kind: 'lookup' }] }
  await $.tool.call({ tool: 'mcp__hmind__orchestrate', ...plan })
  await clock.settle()
  // Asked on haiku, then once more a tier up, each time under the task's own agent name.
  expect(asked.map(e => `${e.model} ${e.name}`).join()).toBe('haiku hmind-count,sonnet hmind-count')
  const sent = String(prompts.find(p => String(p.text).includes('has finished'))?.text)
  expect(sent.includes('0/1 done')).toBe(true)
  expect(sent.includes('agents are switched off in this session')).toBe(true)
  expect(sent.includes('Not done: count (failed)')).toBe(true)
  expect((await hmind($, 'runs')).includes('0/1 done')).toBe(true)
  const next = await $.tool.call({ tool: 'mcp__hmind__orchestrate', ...plan })
  expect(String(next.result).startsWith('Hmind started run ')).toBe(true)
})

test('FILES lines keep paths with spaces and drop none', async () => {
  expect(filesOf('STATUS: done\nFILES: /Users/me/syra org/app/README.md, `src/a b.ts`; C:\\work\\x.ts\nSUMMARY: x').join('|')).toBe('/Users/me/syra org/app/README.md|src/a b.ts|C:\\work\\x.ts')
  expect(filesOf('FILES: none').length).toBe(0)
  expect(filesOf('no files line').length).toBe(0)
  expect(filesOf('The template says:\nFILES: the paths you changed, comma-separated, or none\n...\n**FILES:** (src/x.ts), src/x.ts\nSUMMARY: y').join('|')).toBe('src/x.ts')
  expect(statusOf('STATUS: done | partial | blocked | failed\nwork...\n- STATUS: failed')).toBe('failed')
  expect(statusOf('**STATUS:** partial')).toBe('partial')
})

// ---------------------------------------------------------------- the model's own agents

const running = (id: string, description: string) => ({ id, description, type: 'general-purpose', status: 'running', kind: 'local_agent' })
const spawn = ($: any, prompt: string, description: string, more: Record<string, unknown> = {}) => $.agent.spawn({ prompt, description, subagentType: 'general-purpose', parentModel: MAIN, background: false, fork: false, ...more })

test('an agent that duplicates one already running is refused with its id', async ($, on) => {
  engineBeneath(on, { complete: () => judgeSays('duplicate', 'A'), agents: () => [running('a1', 'audit the auth module')] })
  on('agent.spawn', () => ({ model: MAIN, agentId: 'a2' }))
  await start($)
  const r = await spawn($, 'Audit the auth module for injection bugs and report what you find', 'audit the auth module')
  expect(typeof r.deny).toBe('string')
  expect(String(r.deny).includes('a1')).toBe(true)
  const other = await spawn($, 'Write the changelog entry for this release', 'changelog entry')
  expect(other.deny).toBeUndefined()
})

test('a workflow script’s agent, a resumed agent and a teammate are never refused or rerouted', async ($, on) => {
  let judged = 0
  engineBeneath(on, {
    complete: () => {
      judged += 1
      return judgeSays('duplicate', 'A')
    },
    agents: () => [running('a1', 'audit the auth module')],
  })
  const started: any[] = []
  on('agent.spawn', (_: unknown, e: any) => {
    started.push(e)
    return { model: MAIN, agentId: `n${started.length}` }
  })
  await start($)
  const task = ['Audit the auth module for injection bugs and report what you find', 'audit the auth module'] as const
  expect((await spawn($, ...task, { workflow: { runId: 'wf_1', agentIndex: 1 } })).deny).toBeUndefined()
  expect((await spawn($, ...task, { resume: { agentId: 'a9' } })).deny).toBeUndefined()
  expect((await spawn($, ...task, { isTeammate: true, name: 'scout' })).deny).toBeUndefined()
  expect(judged).toBe(0)
  expect(started.every(e => e.model === undefined)).toBe(true)
  expect(typeof (await spawn($, ...task)).deny).toBe('string')
})

test('a long agent report is digested before it reaches the parent, and kept in full', async ($, on) => {
  engineBeneath(on, { complete: () => modelSays('STATUS: done\nRESULT: all fine\nFILES: none\nOPEN: none') })
  const calls: any[] = []
  agentBeneath(on, () => 'line of findings\n'.repeat(1000), calls)
  await start($)
  const r = await $.tool.call({ tool: 'Agent', prompt: 'review every file under src for dead code', description: 'dead code review' })
  const text = (r.result as any).content[0].text as string
  expect(text.startsWith('STATUS: done')).toBe(true)
  expect(text.includes('Hmind digested this report')).toBe(true)
  expect(text.includes('/proj/.hmind/reports/ag1.md')).toBe(true)
  expect((await hmind($, 'report ag1')).length).toBe(17000)
})

test('a background agent’s long report is digested on its way to the parent', async ($, on) => {
  const { files } = engineBeneath(on, { complete: () => modelSays('STATUS: done\nRESULT: three dead exports\nFILES: none\nOPEN: none') })
  turnsBeneath(on)
  await start($)
  const long = 'a finding with its file and line\n'.repeat(400)
  const r = await ($ as any).agent.report({ agentId: 'bg7', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: long })
  expect(String(r.text).startsWith('STATUS: done')).toBe(true)
  expect(files.get('/proj/.hmind/reports/bg7.md')).toBe(long)
  // A short report, and one from a run that failed, go as they are.
  const short = await ($ as any).agent.report({ agentId: 'bg8', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'nothing found' })
  expect(short.text).toBe('nothing found')
  const failed = await ($ as any).agent.report({ agentId: 'bg9', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'failed', text: long })
  expect(failed.text).toBe(long)
})
