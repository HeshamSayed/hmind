// Hmind: a second brain for Claude Code.
//
// Where a cheap, calibrated judgment pays for itself:
//   1. tool.call Bash (before): refuse a command judged destructive, unless a learned rule allows it.
//   2. tool.call Bash (after): trim bulky output, or digest it when the failures are what matters; the whole output stays in a file.
//   3. turn.step: right-size the model's effort to a typed prompt, for the whole turn, unless a change of effort would cost the prompt cache.
//   4. turn.complete: flag a "done" claim made without running any check; optionally verify it; compact a large context once
//      the turn has finished its task, or before its prompt cache lapses while the person is away.
//   5. prompt.submit: learn allow rules from approvals.
//   6. agent.spawn: route lookup and mechanical subagent work to cheaper models; warn on needless forks.
//   7. every model call: a ledger of tokens and list-price cost by who made it and on which model (/hmind usage).
//   8. orchestrate tool: the model hands over a plan of tasks with dependencies; Hmind runs them as parallel
//      subagents on the cheapest adequate model, retries failures a tier up, digests the reports, prices the run.
//   9. the model's own agents: a cap on how many run at once, duplicates refused, long reports digested.
// Plus a `decide` tool the model can call itself, and `/hmind` for stats, usage and control.
// Every hook fails open: when the judge is unavailable or unsure, nothing changes. The one exception is a
// command nothing makes safe (wiping the home folder or a disk), which is refused when there is no judge to ask.

import type { Register, EngineInterface, SessionUsage } from 'claude-code'

import { agentsText, isActive, overlap, waitForSlot } from './agents'
import type { AgentNote } from './agents'
import { EFFORT_RANK, compactAtFor, compactTokensFor, describePressure, effortFor, readPressure, trimOverFor } from './budget'
import type { Effort, Pressure, Size } from './budget'
import { digest, digestReport } from './digest'
import { keepFile, readKept } from './files'
import { clearLedgers, ledgerText, loadLedger, noteRequest, openLedger, recordAvoided, recordAvoidedOnce, recordModelCall, resetAvoided, setCacheLifetime, summarize, updateLedger } from './ledger'
import { ZERO, addUsage, agentNameFor, boardDirFor, deliver, duration, loadRuns, makeLauncher, newMailbox, newRunId, parallelFor, parsePlan, readReports, rememberRun, resultPath, runDetail, runPlan, runText, runsText } from './orchestrate'
import type { Mailbox, Plan, Progress, RunCtx, Status } from './orchestrate'
import { localTime } from './platform'
import { money, rankOf, usdOf } from './pricing'
import { bumpStats, calibration, clamp, decide, decideOne, defaultConfig, emptyStats, loadStats, markOutcome, recentDecisions, recordAnswers, remember } from './judge'
import type { Answer, DecisionRecord, JudgeConfig, Question, Stats } from './judge'
import {
  approvalQuestion,
  approvalState,
  claimsQuestion,
  claimsState,
  concludedQuestion,
  concludedState,
  dupQuestion,
  dupState,
  forkQuestion,
  gateQuestion,
  gateState,
  needQuestion,
  needState,
  outcomeQuestion,
  outcomeState,
  sizeQuestion,
  sizeState,
  spawnQuestion,
  spawnState,
} from './questions'
import { addRule, loadRules, matchRule, removeRule, templateOf } from './rules'
import type { Rule } from './rules'
import { drop, peek, put, settled } from './store'
import { detectVerifyCommand, runVerify } from './verify'

const KEEP_RULES =
  'Keep, verbatim where short: the current goal and the latest user instructions; every file changed with a one-line note of what changed; ' +
  'the exact commands used to run, build and test, with their last result; open errors and what was tried; decisions made and why; what remains. ' +
  'Drop: file contents, long tool outputs, resolved dead ends, exploration that led nowhere.'

// Read-only commands that are never judged (Unix shells, Git Bash on Windows, and PowerShell). Only a command
// that starts with one of these and neither chains, substitutes nor writes to a file is plainly safe.
const SAFE_BASH =
  /^\s*(ls|cat|head|tail|wc|grep|rg|pwd|which|where|echo|printf|stat|file|du|df|printenv|date|uname|sw_vers|sysctl|dir|type|tree|Get-ChildItem|Get-Content|Get-Location|Get-Item|Select-String|Get-Process|Get-Date|gci|gc|git (status|log|diff|show|rev-parse|ls-files|blame)|npm (ls|list|view|outdated|test)|pnpm (ls|test)|yarn (test|lint)|node -v|python3? (-V|--version)|py -(V|-version)|pip3? (list|show)|tsc\b|cargo (check|test|build)|go (test|build|vet)|dotnet (test|build)|pytest|vitest|jest)\b/i
/** A command without the redirections that keep nothing: to the null device, or one stream into another. */
const quiet = (command: string) => command.replace(/(&|\d)?>>?\s*(\/dev\/null|nul|\$null)\b/gi, ' ').replace(/\d?>&\d\b/g, ' ')
// A command that chains, substitutes or redirects: a safe first word then proves nothing about the rest.
const CHAINED = /&&|\|\||;|\||\$\(|`|\n|>|<\(/
const anyOf = (...parts: RegExp[]) => new RegExp(parts.map(p => p.source).join('|'), 'i')
// Markers that make a command worth judging (Unix, Windows cmd, and PowerShell forms).
const RISKY = anyOf(
  // files, disks and permissions
  /\brm\b|\bmv\b|\bunlink\b|\bshred\b|\btruncate\b|\bdd\b|mkfs|--force|\s-f\b|-rf\b|\bsudo\b|\bchmod\b|\bchown\b|diskutil|:\(\)\s*\{/,
  // a write outside the project and the temp folders
  />\s*["']?(~|\$HOME|\$\{HOME\}|\/(?!tmp\/|private\/tmp\/|var\/folders\/|dev\/(stdout|stderr|tty|fd\/)))/,
  // git: history, branches and local changes
  /reset --hard|checkout -- |checkout\s+(-f\b|--force|\.(\s|$))|\bpush\b|\brebase\b|git clean|\bgit\s+(restore|stash\s+(drop|clear)|filter-branch|filter-repo|update-ref\s+-d|reflog\s+(expire|delete)|worktree\s+remove|config\s+--(global|system))|\bbranch\s+(-d\b|--delete)/,
  // databases, containers and cloud
  /\bDROP\b|\bDELETE\b|\bTRUNCATE\b|\bdropdb\b|drop_?database|\bflush(all|db)\b|migrate\s+reset|db:reset|\bprune\b|\bdestroy\b|\bterminate|\bpurge\b|\bterraform\s+apply\b|\bhelm\s+(uninstall|delete)\b|\bs3\s+rb\b/,
  // processes, services and packages
  /\bkill\b|pkill|killall|launchctl|defaults write|\bcrontab\b|\bsystemctl\b|\bbrew (uninstall|remove)\b|npm (uninstall|publish|unpublish)|pip3? uninstall/,
  // a script from the network into an interpreter
  /\b(curl|wget)\b.*\|\s*(sudo\s+)?((ba|z|da|k)?sh|python3?|node|perl|ruby)\b|<\(\s*(curl|wget)\b|\$\(\s*(curl|wget)\b/,
  // Windows cmd and PowerShell
  /\bdel\b|\berase\b|\brd\b|\brmdir\b|\bformat\s+[a-z]:|\bdiskpart\b|Remove-Item|Remove-ItemProperty|Clear-Content|Format-Volume|Clear-Disk|Initialize-Disk|Stop-Process|taskkill|Stop-Computer|Restart-Computer|\bshutdown\b|\bbcdedit\b|\breg (delete|add)\b|\bicacls\b|\btakeown\b|Set-ExecutionPolicy|Invoke-Expression|\biex\b|Invoke-WebRequest.*\|\s*iex|\birm\b.*\|\s*iex|\bschtasks\b|\bnet (user|localgroup)\b|\bsc (delete|config)\b|\bwmic\b|Set-ItemProperty.*HK(LM|CU)/,
)
// Commands nothing makes safe: the whole root or home folder removed, a disk written over or formatted, a fork bomb.
// With a judge these are refused on its word like any other; with no judge to ask they are refused outright,
// the one place Hmind does not fail open. A learned rule (/hmind allow) still lets one through.
const CATASTROPHIC = anyOf(
  /\brm\s+(?=(?:-{1,2}[\w-]+\s+)*-(?:[a-z]*r[a-z]*|-recursive)\b)(?:-{1,2}[\w-]+\s+)+["']?(?:\/|~\/?|\$HOME\/?|\$\{HOME\}\/?)\*?["']?(?=\s|$|[;&|])/,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\bmkfs(\.\w+)?\s/,
  /\bdd\b[^|;&]*\bof=\/dev\/(sd|hd|nvme|disk|rdisk|mmcblk)/,
  />\s*\/dev\/(sd|hd|nvme|disk|rdisk|mmcblk)/,
  /\bdiskutil\s+(eraseDisk|eraseVolume|zeroDisk|secureErase|partitionDisk)/,
  /\bRemove-Item\b.*-Recurse.*\s["']?([a-z]:\\|~|\$HOME|\$env:USERPROFILE)[\\/]?["']?(\s|$)/,
  /\b(rd|rmdir)\s+\/s\b.*\s[a-z]:\\?(\s|$)/,
  /\bformat\s+[a-z]:/,
)
// Commands that count as verifying the work (tests, builds, type checks, runs) on any platform.
const VERIFY =
  /\b(npm|pnpm|yarn|bun)\s+(test|run\s+(test|build|lint|typecheck|check|e2e|dev))\b|\bpytest\b|\bvitest\b|\bjest\b|\bcargo (test|build|check|clippy|run)\b|\bgo (test|build|vet|run)\b|\btsc\b|\bmvnw?(\.cmd)?\b|\bgradlew?(\.bat)?\b|\bmake\b|\bflutter (test|analyze|build|run)\b|\bdart (test|analyze)\b|\bphpunit\b|\brspec\b|\beslint\b|\bruff\b|\bmypy\b|\bxcodebuild\b|\bdotnet (test|build|run)\b|\bmsbuild\b|\bcurl\b.*(localhost|127\.0\.0\.1)|Invoke-WebRequest.*(localhost|127\.0\.0\.1)|\bnpx playwright\b|\bcypress\b|\b(python3?|py)\b.*(-m pytest|test)|\bnode .*test|\bmix test\b/i

/** Store key: the models on which a change of effort made the API write the whole conversation to the prompt cache again, and when. */
const EFFORT_GUARD = 'effortGuard'
const GUARD_MS = 14 * 86400000
const DIGEST_MARK = '[Hmind digested this report'

type TurnState = {
  prompt: string
  edits: number
  verifications: number
  bash: number
  /** the turn began with a prompt the person typed, not a notification or a message from an agent or a plugin */
  typed: boolean
  /** the effort Hmind chose for this turn, sent on every request of it */
  effort?: Effort
}
type PendingTrim = { norm: string; id: string; callsLeft: number }

type Options = {
  bashGuard: boolean
  denyAt: number
  trimOver: number
  routeEffort: boolean
  doneCheck: string
  compactAt: number
  compactAtTokens: number
  budgetMode: boolean
  subagents: boolean
  digest: boolean
  autoVerify: boolean
  learnRules: boolean
  orchestrate: boolean
  maxParallel: number
  taskTimeoutMin: number
  retryUp: boolean
  agentCap: number
  dedupeAgents: boolean
  agentReportOver: number
  keepOutput: boolean
  runBudgetUsd: number
}

/** Everything the hooks share; a hot reload starts it over (rules, stats and ledgers live in $.store). */
type Shared = {
  cfg: JudgeConfig
  opt: Options
  /** the plugin's own name, as the engine stamps the calls it makes */
  name: string
  /** false in a session nobody types into (`claude -p`): it may end before a background run's message can reach it */
  interactive: boolean
  enabled: boolean
  mainTurn: string | undefined
  turns: Map<string, TurnState>
  pendingTrims: PendingTrim[]
  /** commands whose trimmed output the model asked for again: they come back whole from then on */
  noTrim: Set<string>
  /** commands the judge already called harmless this session, by working folder and shape */
  cleared: Set<string>
  rules: Rule[]
  pressure: Pressure
  root: string
  lastDeny?: { command: string; turn: number }
  verifyPrompted: boolean
  /** the next main turn starts from a prompt the person typed */
  typedNext: boolean
  /** the context passed its bar on a turn that left its task open, and the person was told what comes next */
  compactNoted: boolean
  /** this session's engine offers a plugin no compaction (a headless session, so far): nothing is asked or tried again */
  compactRefused: boolean
  /** the last main turn, for the question whether its task is finished (asked once, at its end or when the cache is about to lapse) */
  lastTurn?: { prompt: string; answer: string; concluded?: boolean }
  /** the timer that fires shortly before the prompt cache lapses */
  cacheWatch?: { cancel: () => void }
  /** main turns that have ended in this session */
  mainTurns: number
  /** models on which changing effort rewrote the prompt cache, and when that was seen */
  effortGuard: Record<string, number>
  /** the effort the main loop's last request carried, and whether Hmind chose it */
  lastSent?: Effort | number
  lastRouted: boolean
  /** subagents Hmind routed to a cheaper model: agent id -> the parent model it would have run on */
  routed: Map<string, string>
  /** requests made per turn, counted at turn.step */
  steps: Map<string, number>
  mainModel: string
  /** every agent seen this session, by id */
  agents: Map<string, AgentNote>
  /** launches the model asked for that have not started yet, in the order they arrived: the engine lists none of them */
  launching: Map<number, { description: string; prompt: string }>
  launchSeq: number
  /** prompts of the agents the orchestrator itself spawned, while they start */
  ours: Set<string>
  /** orchestrated agents: agent id -> the parent model they would have run on */
  orchestrated: Map<string, string>
  /** orchestrations in flight */
  runs: number
  /** where the end of an orchestrated agent's turn meets the launcher that awaits it */
  box: Mailbox
  /** reports Hmind took from its own agents, until the end of each agent's turn picks its up */
  taken: Map<string, string>
  /** the run in flight, for /hmind runs */
  live?: Progress & { goal: string; startedAt: number }
  /** agent names of the current and last run, whose hand-back messages Hmind absorbs */
  recentAgents: Set<string>
}

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const normalize = (command: string) => command.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 160)
const pct = (p: number) => `${Math.round(p * 100)}%`
const kilo = (n: number) => `${Math.round(n / 1000)}K`
/** A chosen option in a few words: Hmind's own are written as a name, then what counts as it ("a lookup: search, read or list…"). */
const brief = (choice: string) => (choice.split(/[:,(]/)[0] ?? choice).trim().slice(0, 48)

/** A judge answer is usable for an automatic action above the confidence threshold. */
const usable = (a: Answer, sh: Shared): boolean => a.tier !== 'none' && a.confidence >= sh.cfg.confidence

function headTail(out: string, head = 2500, tail = 2500): string {
  return `${out.slice(0, head)}\n…\n${out.slice(-tail)}`
}

/** The lines that report a failure, each with the line under it, then warnings with the room that is left, then the ending. */
function errorsOnly(out: string): string {
  const lines = out.split('\n')
  const picked = new Set<number>()
  for (let i = 0; i < lines.length && picked.size < 80; i += 1) {
    if (!/error|fail|exception|traceback|panic|fatal|✗|✘|cannot|not found|denied/i.test(lines[i] ?? '')) continue
    picked.add(i)
    if (i + 1 < lines.length) picked.add(i + 1)
  }
  for (let i = 0; i < lines.length && picked.size < 100; i += 1) if (/warning/i.test(lines[i] ?? '')) picked.add(i)
  const clip = (l: string | undefined) => ((l ?? '').length > 400 ? `${(l ?? '').slice(0, 400)}…` : (l ?? ''))
  const hits = [...picked].sort((a, b) => a - b).map(i => clip(lines[i]))
  const ending = lines.slice(-25).map(clip)
  return `${hits.join('\n')}\n…\n${ending.join('\n')}`
}

// ------------------------------------------------------------ logging

/** Record a batch of answers for the stats and the decision log, with whatever else the decision changed. Never throws. */
async function log($: EngineInterface, kind: string, summary: string, answers: Answer[], also?: (s: Stats) => void): Promise<string> {
  const id = newId()
  const rec: DecisionRecord = { id, at: new Date().toISOString(), kind, summary: summary.slice(0, 160), answers }
  await recordAnswers($, answers, also)
  await remember($, rec)
  return id
}

// ------------------------------------------------------------ effort: sized to the prompt, kept off the prompt cache's back

/** How much work a typed prompt asks for, and on whose word; undefined when there is nothing to go on. */
async function sizeOf($: EngineInterface, sh: Shared, text: string): Promise<{ size: Size; by: string } | undefined> {
  if (text.length < 8 || text.startsWith('/')) return undefined
  // A long prompt is real work, and real work keeps the session's effort unless the budget is tight: no question to ask.
  if (text.length > 1500) return { size: 'large', by: 'a long prompt' }
  const a = await decideOne($, sh.cfg, sizeState(text, sh.lastTurn?.answer), [sizeQuestion], 5000)
  await log($, 'effort', text, [a])
  if (!usable(a, sh) || !a.choice) return undefined
  const size: Size = a.choice.startsWith('a question') ? 'trivial' : a.choice.startsWith('a small') ? 'small' : 'large'
  return { size, by: `${a.tier} ${pct(a.confidence)}` }
}

/**
 * After the first request at an effort other than the last one's, where Hmind chose either: did the change make
 * the API write the conversation to the prompt cache again? On a model that takes effort as one setting of the
 * whole request it does, and a rewrite costs far more than a lighter turn saves, so routing stops for that model.
 */
async function guardCache($: EngineInterface, sh: Shared, model: string, usage: { cache_read_input_tokens: number; cache_creation_input_tokens: number } | null): Promise<void> {
  if (!usage || usage.cache_creation_input_tokens < 4000 || usage.cache_creation_input_tokens <= usage.cache_read_input_tokens) return
  const causes = (await $.session.usage().catch(() => undefined))?.promptCache?.lastMissCauses ?? []
  if (!causes.includes('effort_changed')) return
  sh.effortGuard = { ...sh.effortGuard, [model]: await $.clock.now() }
  await put($, EFFORT_GUARD, sh.effortGuard)
  $.ui.toast(`Hmind: on ${model} a change of effort rewrites the prompt cache (${kilo(usage.cache_creation_input_tokens)} tokens just now), so effort routing is paused for this model`)
}

// ------------------------------------------------------------ compaction: a large context, summarized when its task is done
//
// A request carries the whole conversation, so its size is paid for on every one. Two moments make a summary
// cheap and safe, and both come when a turn has finished its task (what comes next can start from the summary):
//   - the turn's end, once the context is over its bar (a share of the window, or a count of tokens);
//   - shortly before the prompt cache lapses with the person away: reading the conversation is still cheap
//     then, and coming back would otherwise mean writing all of it to the cache again at the write price.
// The engine refuses a compaction asked for from a prompt hook (it would run under the turn that prompt
// starts), so neither is taken when the next prompt arrives.

const bars = (sh: Shared) => {
  const level = sh.opt.budgetMode ? sh.pressure.level : 'normal'
  return {
    percent: sh.opt.compactAt > 0 ? compactAtFor(level, sh.opt.compactAt) : Infinity,
    tokens: sh.opt.compactAtTokens > 0 ? compactTokensFor(level, sh.opt.compactAtTokens) : Infinity,
  }
}

/** Why the context is over its bar, if it is. */
function compactionDue(sh: Shared, u: SessionUsage | undefined): string | undefined {
  if (!u) return undefined
  const bar = bars(sh)
  const percent = u.context.percent ?? 0
  const tokens = u.context.tokens ?? 0
  if (percent >= bar.percent) return `${percent}% of the window`
  if (tokens >= bar.tokens) return `${kilo(tokens)} tokens`
  return undefined
}

/** Large enough that writing it to the cache again would cost more than a summary: from well under the bar. */
function worthSummarizing(sh: Shared, u: SessionUsage | undefined): boolean {
  if (!u) return false
  const bar = bars(sh)
  const tokens = u.context.tokens ?? 0
  return tokens >= 20000 && ((u.context.percent ?? 0) >= bar.percent / 2 || tokens >= bar.tokens * 0.4)
}

/** Has the last main turn finished its task? Asked once a turn. */
async function concluded($: EngineInterface, sh: Shared): Promise<boolean> {
  const last = sh.lastTurn
  if (!last || last.answer.length < 20) return false
  if (last.concluded !== undefined) return last.concluded
  const a = await decideOne($, sh.cfg, concludedState(last.prompt, last.answer), [concludedQuestion])
  await log($, 'boundary', last.answer.slice(-160), [a])
  last.concluded = usable(a, sh) && a.p !== undefined && a.p >= sh.cfg.confidence
  return last.concluded
}

async function compactNow($: EngineInterface, sh: Shared, why: string, lapsing: boolean): Promise<boolean> {
  let r: Awaited<ReturnType<EngineInterface['session']['compact']>>
  try {
    r = await $.session.compact({ instructions: KEEP_RULES })
  } catch (err) {
    // An engine that offers a plugin no compaction in this kind of session says so on every call, and so far that is
    // every session nobody types into (`claude -p`, an SDK host): asking the judge again at each turn's end would buy
    // nothing. Where a person types, a failure is of the moment, and the next boundary tries again.
    if (!sh.interactive || /not available/i.test(String(err))) sh.compactRefused = true
    return false
  }
  if (r.skip !== undefined) return false
  sh.compactNoted = false
  await bumpStats($, s => {
    s.compactions += 1
    if (lapsing) s.compactionsCold += 1
  })
  await updateLedger($, l => {
    l.notPriced.compactions += 1
  })
  $.ui.toast(`Hmind: compacted the conversation at a task boundary (${why})`)
  return true
}

/** The prompt cache is about to lapse and nothing has read it since the turn that armed this: the person has stepped away. */
async function onCacheLapsing($: EngineInterface, sh: Shared, expiresAt: number): Promise<void> {
  sh.cacheWatch = undefined
  if (!sh.enabled || sh.runs > 0 || sh.compactRefused) return
  const u = await $.session.usage()
  // A request since then moved the expiry: a turn ran, and its own end set the watch again.
  if (!u.promptCache?.isWarm || u.promptCache.expiresAt !== expiresAt || !worthSummarizing(sh, u)) return
  const status = (await $.session.info().catch(() => undefined))?.state?.status
  if (status === 'busy' || status === 'waiting') return
  if (!(await concluded($, sh))) return
  await compactNow($, sh, `${kilo(u.context.tokens ?? 0)} tokens, before the prompt cache lapsed`, true)
}

/** At a main turn's end: compact now when the context is over its bar and the task is finished; otherwise watch the cache. */
async function atBoundary($: EngineInterface, sh: Shared, u: SessionUsage | undefined): Promise<void> {
  sh.cacheWatch?.cancel()
  sh.cacheWatch = undefined
  sh.mainTurns += 1
  if (sh.compactRefused) return
  // A session nobody types into may be a single prompt whose process ends with this turn: a summary started
  // now would be cut off and serve nothing. One that goes on to a second turn is a host that stays.
  if (sh.runs > 0 || (!sh.interactive && sh.mainTurns < 2)) return
  const due = compactionDue(sh, u)
  if (due) {
    if (await concluded($, sh)) {
      await compactNow($, sh, due, false)
      return
    }
    if (!sh.compactNoted) $.ui.status(`Hmind: context at ${due}; it will be compacted once this task is finished`)
    sh.compactNoted = true
  } else sh.compactNoted = false
  const cache = u?.promptCache
  if (!cache?.isWarm || cache.expiresAt === undefined || !worthSummarizing(sh, u)) return
  const expiresAt = cache.expiresAt
  const wait = expiresAt - (await $.clock.now()) - (cache.ttl === '1h' ? 180000 : 40000)
  if (wait > 0) sh.cacheWatch = $.clock.after(wait, () => void onCacheLapsing($, sh, expiresAt).catch(() => undefined))
}

// ------------------------------------------------------------ the model's own agents: a cap and a duplicate check

/** Hold a new agent until a slot frees, and refuse one that duplicates an agent already running. Returns the refusal text, if any. */
async function govern($: EngineInterface, sh: Shared, e: { description: string; prompt: string }, seq: number): Promise<string | undefined> {
  const { opt, cfg } = sh
  // The launches that arrived before this one and have not started: several agents asked for in one message reach
  // this hook together, each before the engine lists any of the others.
  const ahead = () => [...sh.launching].filter(([n]) => n < seq).map(([, l]) => l)
  if (opt.agentCap > 0) {
    const cap = opt.budgetMode ? parallelFor(sh.pressure.level, opt.agentCap) : opt.agentCap
    const { waited, active, starting } = await waitForSlot($, cap, 7000, () => ahead().length)
    if (active.length + starting >= cap) {
      await bumpStats($, s => {
        s.agentsHeld += 1
      })
      const busy = `${active.length} agents are already running${starting > 0 ? ` and ${starting} more ${starting === 1 ? 'is' : 'are'} starting` : ''}`
      $.ui.toast(`Hmind: refused a new agent, ${busy} (cap ${cap})`)
      return (
        `Hmind refused this agent for now: ${busy} (cap ${cap}${sh.pressure.level !== 'normal' ? `, lowered by budget pressure` : ''}): ` +
        `${[...active.map(a => `${a.description} (${a.id})`), ...ahead().map(l => `${l.description} (starting)`)].join('; ')}. Wait for one to finish, then launch it again.`
      )
    }
    if (waited > 2500) {
      await bumpStats($, s => {
        s.agentsHeld += 1
      })
      $.ui.toast(`Hmind: held "${e.description.slice(0, 40)}" ${Math.round(waited / 1000)} s until an agent slot freed`)
    }
  }
  if (!opt.dedupeAgents) return undefined
  const mine = `${e.description} ${e.prompt.slice(0, 400)}`
  // A twin launched in the same message is not running yet, so it has no id to name: it is known by its place in the queue.
  const fold = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()
  const starting = ahead().find(l => overlap(mine, `${l.description} ${l.prompt.slice(0, 400)}`) >= 0.35)
  if (starting) {
    // The same words are the same work, and need no judge to say so.
    let same = fold(starting.prompt) === fold(e.prompt)
    if (same) {
      await bumpStats($, s => {
        s.agentsDeduped += 1
      })
    } else {
      const a = await decideOne($, cfg, dupState(starting.description, starting.prompt, e.description, e.prompt), [dupQuestion])
      same = usable(a, sh) && a.p !== undefined && a.p >= 0.85
      await log($, 'duplicate', e.description, [a], s => {
        if (same) s.agentsDeduped += 1
      })
    }
    if (same) {
      $.ui.toast(`Hmind: refused a duplicate agent ("${e.description.slice(0, 40)}" was launched twice at once)`)
      return (
        `Hmind refused this agent: another one launched in the same step is already doing this work ("${starting.description}"). ` +
        'Wait for its result instead of starting a second; if the task really differs, say how in the description and the prompt.'
      )
    }
  }
  const active = (await $.agent.list().catch(() => [])).filter(isActive)
  const twin = active.map(a => ({ a, note: sh.agents.get(a.id) })).find(({ a, note }) => overlap(mine, `${a.description} ${note?.prompt.slice(0, 400) ?? ''}`) >= 0.35)
  if (!twin) return undefined
  const a = await decideOne($, cfg, dupState(twin.a.description, twin.note?.prompt ?? '', e.description, e.prompt), [dupQuestion])
  const duplicate = usable(a, sh) && a.p !== undefined && a.p >= 0.85
  await log($, 'duplicate', e.description, [a], s => {
    if (duplicate) s.agentsDeduped += 1
  })
  if (!duplicate) return undefined
  $.ui.toast(`Hmind: refused a duplicate agent ("${e.description.slice(0, 40)}" is already running)`)
  return (
    `Hmind refused this agent: one is already doing this work ("${twin.a.description}", id ${twin.a.id}). ` +
    'Wait for its result instead of starting another; if the task really differs, say how in the description and the prompt.'
  )
}

/**
 * A long report, digested for whoever delegated the task, with the whole text kept in a file it can read.
 * Resolves the text to hand on, or undefined when the report goes as it is.
 */
async function digestAgentReport($: EngineInterface, sh: Shared, agentId: string, task: string, text: string, forMain: boolean): Promise<string | undefined> {
  const { opt, cfg } = sh
  if (opt.agentReportOver <= 0 || text.length <= opt.agentReportOver || text.includes(DIGEST_MARK)) return undefined
  const d = await digestReport($, cfg, task, text).catch(() => undefined)
  if (!d || d.length >= text.length * 0.8) return undefined
  const saved = text.length - d.length
  const path = opt.keepOutput ? await keepFile($, sh.root, 'reports', `${agentId}.md`, text) : undefined
  if (forMain) await recordAvoided($, saved)
  else await recordAvoidedOnce($, saved, sh.mainModel || 'opus')
  await bumpStats($, s => {
    s.reportsDigested += 1
    s.trimmedChars += saved
    if (path) s.outputsKept += 1
  })
  $.ui.status(`Hmind: digested a ${kilo(text.length)}-char agent report`)
  return `${d}\n\n${DIGEST_MARK} from ${text.length} characters. ${path ? `The whole report is in ${path}: read that file for a detail you need.` : 'The whole report was not kept.'}]`
}

// ------------------------------------------------------------ orchestration in the background

/** Run a plan after the tool call has answered: a hook's own time is bounded, a detached run is not. The result reaches the model as a message. */
async function startRun($: EngineInterface, sh: Shared, ctx: RunCtx, plan: Plan, id: string): Promise<void> {
  try {
    const rec = await runPlan($, ctx, plan, id)
    await rememberRun($, rec)
    await bumpStats($, s => {
      s.orchestrations += 1
      if (rec.cappedAt !== undefined) s.runsCapped += 1
    })
    const text = runText(rec, ctx.parentModel)
    await $.fs.write(resultPath(rec.dir), `${text}\n`).catch(() => undefined)
    $.ui.status(undefined)
    $.ui.toast(`Hmind: run ${id} finished, ${rec.tasks.filter(t => t.status === 'done').length}/${rec.tasks.length} done, ${money(rec.usd)}`)
    // A session that ended meanwhile (a headless run past its last turn) has no conversation left to send to:
    // the run is not a failed one for that, and its result is in the record and in the file beside the board.
    await $.prompt.submit({ text: `Hmind run ${id} has finished. Act on the result below.\n\n${text}` }).catch(() => undefined)
  } catch (err) {
    $.ui.status(undefined)
    $.ui.toast(`Hmind: run ${id} failed: ${String(err).slice(0, 100)}`)
    await $.prompt.submit({ text: `Hmind run ${id} failed before it could finish: ${String(err).slice(0, 500)}. The board at ${boardDirFor(ctx.root, id)} holds what the tasks wrote; /hmind runs may hold a partial record.` }).catch(() => undefined)
  } finally {
    sh.runs -= 1
    sh.live = undefined
  }
}

const liveText = (sh: Shared): string =>
  sh.live ? `in flight: run ${sh.live.id} "${sh.live.goal.slice(0, 60)}", ${sh.live.phase}, ${sh.live.done}/${sh.live.total} done, ${sh.live.running} running, ${money(sh.live.usd)} so far, ${duration(Date.now() - sh.live.startedAt)}\n` : ''

// ------------------------------------------------------------ surface

async function registerSurface($: EngineInterface, withOrchestrate: boolean): Promise<void> {
  await $.command.register({
    name: 'hmind',
    description: 'Hmind: stats, usage and cost by model, decisions, rules, verify, on/off',
    argumentHint: '[usage|cost|tokens [all]|agents|runs|run <id>|report <agent>|log|rules|budget|verify [on|off]|allow <cmd>|forget <n>|right|wrong <id>|reset|on|off|help]',
  })
  await $.tool.register({
    name: 'decide',
    description:
      'Typed decisions over a state: choice (pick one option), score (0..1 on a rubric) and noul (is a statement true?). ' +
      'Each answer carries probabilities, a confidence (0..1) and a short reason. ' +
      'Use it to classify, rank, route, gate or triage many items cheaply instead of reasoning about each at length. Batch several questions over one state.',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', description: 'The data every question is asked about (text or JSON, up to ~24K chars).' },
        questions: {
          type: 'array',
          description: 'Typed questions, each with a unique id.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['choice', 'score', 'noul'] },
              question: { type: 'string', description: 'choice and score: the question' },
              statement: { type: 'string', description: 'noul: the statement to judge true or false' },
              options: { type: 'array', items: { type: 'string' }, description: 'choice: 2 to 10 options' },
            },
            required: ['id', 'type'],
          },
        },
      },
      required: ['state', 'questions'],
    },
    isDeferred: false,
  })
  if (!withOrchestrate) return
  await $.tool.register({
    name: 'orchestrate',
    description:
      'Run a plan of subtasks as parallel subagents. Give the goal and the tasks (id, prompt, optional description, needs = ids it depends on, kind = lookup | mechanical | judgment). ' +
      'Independent tasks run at once on the cheapest adequate model, each with the digested results of the tasks it needs; a task that fails is retried once on a stronger model; ' +
      'the agents share a plan board and notes so they know each other\'s decisions and files; an integrator then checks the combined work for consistency and the project\'s verification runs. ' +
      'The answer is one digest per task, the consistency verdict and the cost. Use it when work splits into independent pieces instead of launching agents one by one.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'What the whole plan achieves, one or two sentences.' },
        tasks: {
          type: 'array',
          description: 'The tasks, 1 to 24, each self-contained enough for a fresh agent.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Short unique id, e.g. "scan-auth".' },
              description: { type: 'string', description: '3 to 6 words naming the task.' },
              prompt: { type: 'string', description: 'The full task for the agent: what to do, where, and what to report.' },
              needs: { type: 'array', items: { type: 'string' }, description: 'Ids of tasks whose results this one needs; it starts after they finish and sees their digests.' },
              kind: { type: 'string', enum: ['lookup', 'mechanical', 'judgment'], description: 'lookup: find or read facts; mechanical: a well-specified change; judgment: design, debugging, tradeoffs. Picks the model; omitted, Hmind judges it.' },
              model: { type: 'string', enum: ['haiku', 'sonnet', 'opus', 'fable'], description: 'Force a model (never above the parent).' },
              subagentType: { type: 'string', description: 'Agent type, default general-purpose.' },
            },
            required: ['id', 'prompt'],
          },
        },
        conventions: { type: 'string', description: 'Rules every task must follow for the work to be consistent: naming, file layout, libraries, interfaces, test style. Put shared names and signatures here.' },
        maxParallel: { type: 'number', description: 'At most this many tasks at once (default from settings, lowered under budget pressure).' },
        retry: { type: 'boolean', description: 'Retry a failed task once on a stronger model (default true).' },
        integrate: { type: 'boolean', description: 'After the tasks, run an integrator on the parent model that reads every report and notes file, checks the combined work for consistency and fixes what is small (default true).' },
        verify: { type: 'boolean', description: "Run the project's own test or build command on the combined work before and after integration (default true)." },
        budgetUsd: { type: 'number', description: 'Stop launching tasks once the run has spent this many dollars at list price; the tasks left are skipped and reported (default: the setting, or none).' },
      },
      required: ['goal', 'tasks'],
    },
    isDeferred: false,
  })
}

function parseQuestions(raw: unknown): Question[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return 'decide needs a non-empty `questions` array.'
  const questions: Question[] = []
  for (const item of raw as Record<string, unknown>[]) {
    const id = String(item.id ?? questions.length + 1)
    if (item.type === 'noul' && typeof item.statement === 'string') questions.push({ id, type: 'noul', statement: item.statement })
    else if (item.type === 'score' && typeof item.question === 'string') questions.push({ id, type: 'score', question: item.question })
    else if (item.type === 'choice' && typeof item.question === 'string' && Array.isArray(item.options) && item.options.length >= 2 && item.options.length <= 10)
      questions.push({ id, type: 'choice', question: item.question, options: item.options.map(String) })
    else return `question ${id}: unknown type or missing fields (noul needs statement; score needs question; choice needs question and 2-10 options).`
  }
  return questions
}

function formatAnswers(answers: Answer[]): string {
  return answers
    .map(a => {
      // A question the judge left out has no answer to print: the model is told so, in place of `undefined`.
      if (a.tier === 'none') return `${a.id}: unanswered (the judge gave no usable answer; decide this one yourself) confidence=0 tier=none`
      const head = a.type === 'noul' ? `${a.choice} p=${a.p}` : a.type === 'score' ? `score=${a.score}` : `choice=${JSON.stringify(a.choice)}`
      return `${a.id}: ${head} confidence=${a.confidence} tier=${a.tier}${a.why ? ` why=${JSON.stringify(a.why)}` : ''}\n  probabilities=${JSON.stringify(a.probabilities)}`
    })
    .join('\n')
}

/** Auto-verify here: what `/hmind verify on|off` said for this project, and the setting where it said nothing. */
const verifyOnFor = async ($: EngineInterface, sh: Shared): Promise<boolean> => (await peek($, `verify:${sh.root}`, raw => (typeof raw === 'boolean' ? raw : undefined))) ?? sh.opt.autoVerify

/** Budget pressure in words. A session with no plan window to read (an API key, or before the first reading) says so. */
const budgetText = (p: Pressure): string => (p.window === 'none' ? 'normal: no usage window reported yet' : `${p.level}: ${p.percent}% of the ${p.window} window used`)

const HELP = '/hmind usage [all] | agents | runs | run <id> | report <agent> | log | rules | allow <cmd> | forget <n> | verify [on|off] | budget | right|wrong <id> | reset | on | off'

async function statsText($: EngineInterface, sh: Shared): Promise<string> {
  const s = await loadStats($)
  const c = await calibration($)
  const { cfg } = sh
  const answered = s.decisions - s.unanswered
  const verifyOn = await verifyOnFor($, sh)
  const u = summarize(await loadLedger($, 'session'))
  const now = await $.clock.now().catch(() => Date.now())
  const paused = Object.entries(sh.effortGuard)
    .filter(([, at]) => at > now - GUARD_MS)
    .map(([model]) => model)
  return [
    `Hmind ${sh.enabled ? 'on' : 'off'}: ${s.decisions} decisions by ${cfg.judgeModel} (${s.unanswered} unanswered), avg ${answered ? `${Math.round(s.claudeMs / answered)} ms` : 'n/a'} each`,
    `  actions: effort lowered on ${s.effortLowered} turns, ${s.trims} output trims (${s.digests} digests, ${s.trimRegrets} regretted, ${s.outputsKept} originals kept in .hmind), ${s.denies} shell refusals (${s.refusedOutright} with no judge, ${s.rulesApplied} allowed by rule, ${s.gateCached} passed on an earlier verdict), ${s.unverifiedClaims} unverified done claims, ${s.verifications} verification runs (${s.verificationsFailed} failed), ${s.compactions} boundary compactions (${s.compactionsCold} before the prompt cache lapsed), ${s.subagentsRouted} subagents routed cheaper, ${s.forkWarnings} fork warnings, ${s.orchestrations} orchestrated runs (${s.runsCapped} stopped at a budget), ${s.agentsHeld} agents held for a slot, ${s.agentsDeduped} duplicate agents refused, ${s.reportsDigested} agent reports digested, ${s.handbacksDropped} hand-backs absorbed; ${kilo(s.trimmedChars)} chars kept out of the context by trims and digests`,
    `  labels: ${c.labeled} labeled decisions, accuracy ${pct(c.accuracy)}, calibration error ${c.ece}`,
    `  budget: ${sh.opt.budgetMode ? budgetText(sh.pressure) : 'budget mode off'}`,
    `  usage this session: Claude ${money(u.claudeUsd)}${u.mainModel ? ` (${u.mainModel}, ${u.requests} requests)` : ''}, Hmind's own calls ${money(u.ownUsd)}, est. ${money(u.savedUsd)} saved at list prices; /hmind usage for the breakdown by model`,
    `  rules: ${sh.rules.filter(r => r.root === sh.root).length} learned for this project; auto-verify ${verifyOn ? 'on' : 'off'} here`,
    ...(paused.length ? [`  effort routing paused on ${paused.join(', ')}: a change of effort rewrites the prompt cache there (/hmind reset clears this)`] : []),
    `  judge: ${cfg.judgeModel}, confidence threshold ${cfg.confidence}`,
    `  ${HELP}`,
  ].join('\n')
}

async function logText($: EngineInterface): Promise<string> {
  const recent = (await recentDecisions($)).slice(-15).reverse()
  if (recent.length === 0) return 'no decisions yet.'
  const rows = recent.map(r => {
    const a = r.answers[0]
    const head = !a ? '?' : a.tier === 'none' ? 'unanswered' : a.type === 'noul' ? `${a.choice} p=${a.p}` : a.type === 'score' ? `score=${a.score}` : brief(a.choice ?? '?')
    return `${r.id}  ${localTime(r.at, true).slice(11)}  ${r.kind.padEnd(10)} ${head} (${a?.tier ?? 'none'} ${a ? pct(a.confidence) : ''})${r.outcome ? ` [${r.outcome}]` : ''}  ${r.summary.replace(/\s+/g, ' ').slice(0, 60)}`
  })
  return `last ${recent.length} decisions (newest first); label one with /hmind right|wrong <id>\n${rows.join('\n')}`
}

// ------------------------------------------------------------ verification

/** Run the project's verification after an unverified claim and put the result before the model. Resolves whether it failed. */
async function verifyNow($: EngineInterface, sh: Shared): Promise<boolean> {
  const command = await detectVerifyCommand($, sh.root)
  if (!command) {
    $.ui.toast('Hmind: no test or build command recognised in this project, nothing run')
    return false
  }
  $.ui.toast(`Hmind: running \`${command}\` to verify the claim`)
  const r = await runVerify($, command)
  await bumpStats($, s => {
    s.verifications += 1
    if (!r.ok) s.verificationsFailed += 1
  })
  const body = r.denied ? `The run was refused: ${r.denied}` : r.text.length > 3500 ? errorsOnly(r.text).slice(0, 3500) : r.text
  const verdict = r.denied ? 'not run' : r.ok ? 'PASSED' : 'FAILED'
  await $.session
    .append({
      message: {
        type: 'user',
        content: [{ type: 'text', text: `Hmind ran \`${command}\` because the last message claimed completion without any verification this turn. Result: ${verdict}.\n\n${body}` }],
      },
    })
    .catch(() => undefined)
  $.ui.toast(`Hmind: verification ${verdict.toLowerCase()} (${command})`)
  if (!r.ok && !r.denied && !sh.verifyPrompted) {
    sh.verifyPrompted = true
    void $.prompt.submit({ text: `Hmind: the verification run (\`${command}\`) failed; its output is in the note above. Fix the failures, or explain why they are unrelated.` })
  }
  return !r.ok && !r.denied
}

// ------------------------------------------------------------ register

export const register: Register = (on, options) => {
  const cfg = defaultConfig(options)
  const sh: Shared = {
    cfg,
    opt: {
      bashGuard: options.bashGuard !== false,
      denyAt: clamp(Number(options.denyAt ?? 0.85), 0.5, 0.99),
      trimOver: Math.max(0, Number(options.trimOver ?? 6000)),
      routeEffort: options.routeEffort !== false,
      doneCheck: String(options.doneCheck ?? 'toast'),
      compactAt: Math.max(0, Number(options.compactAt ?? 55)),
      compactAtTokens: Math.max(0, Number(options.compactAtTokens ?? 150000)),
      budgetMode: options.budgetMode !== false,
      subagents: options.subagents !== false,
      digest: options.digest !== false,
      autoVerify: options.autoVerify === true,
      learnRules: options.learnRules !== false,
      orchestrate: options.orchestrate !== false,
      maxParallel: clamp(Number(options.maxParallel ?? 3), 1, 8),
      taskTimeoutMin: clamp(Number(options.taskTimeoutMin ?? 10), 1, 120),
      retryUp: options.retryUp !== false,
      agentCap: Math.max(0, Number(options.agentCap ?? 4)),
      dedupeAgents: options.dedupeAgents !== false,
      agentReportOver: Math.max(0, Number(options.agentReportOver ?? 6000)),
      keepOutput: options.keepFullOutput !== false,
      runBudgetUsd: Math.max(0, Number(options.runBudgetUsd ?? 0) || 0),
    },
    name: 'hmind',
    interactive: true,
    enabled: true,
    mainTurn: undefined,
    turns: new Map(),
    pendingTrims: [],
    noTrim: new Set(),
    cleared: new Set(),
    rules: [],
    pressure: { level: 'normal', percent: 0, window: 'none' },
    root: '',
    verifyPrompted: false,
    typedNext: false,
    compactNoted: false,
    compactRefused: false,
    mainTurns: 0,
    effortGuard: {},
    lastRouted: false,
    routed: new Map(),
    steps: new Map(),
    mainModel: '',
    agents: new Map(),
    launching: new Map(),
    launchSeq: 0,
    ours: new Set(),
    orchestrated: new Map(),
    runs: 0,
    box: newMailbox(),
    taken: new Map(),
    recentAgents: new Set(),
  }
  const { opt } = sh
  let lastLevel = 'normal'

  // ------------------------------------------------------------ session

  on('session.start', async ($, e, next) => {
    sh.name = $.plugin.name
    sh.interactive = e.isInteractive !== false
    sh.enabled = (await loadStats($)).enabled
    sh.root = await $.session.root().catch(() => e.cwd)
    sh.rules = await loadRules($)
    sh.effortGuard = await peek($, EFFORT_GUARD, raw => (raw && typeof raw === 'object' ? { ...(raw as Record<string, number>) } : {}))
    const usage = await $.session.usage().catch(() => undefined)
    await openLedger($, String(usage?.startedAt ?? Date.now()))
    setCacheLifetime(usage?.promptCache?.ttl)
    // Reports Hmind digested were once kept in the store, one key an agent and never let go: they are files now.
    await drop($, (await $.store.keys().catch(() => [] as string[])).filter(k => k.startsWith('report:')))
    await registerSurface($, opt.orchestrate)
    if (opt.budgetMode) void readPressure($).then(p => (sh.pressure = p)).catch(() => undefined)
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    return {
      sections: [
        ...r.sections,
        {
          id: 'hmind:decide',
          scope: 'session',
          text:
            'Hmind adds two tools. `decide` (mcp__hmind__decide) answers typed questions about a state you give it (choice, score, yes/no) on a small judge model, ' +
            'each with a confidence: reach for it to classify, rank, route or triage many items instead of reasoning about each at length.' +
            (opt.orchestrate
              ? ' `orchestrate` (mcp__hmind__orchestrate) runs a plan you write as parallel subagents on the cheapest adequate model, with a shared board, retries, an integration pass and verification, ' +
                'and sends back one digest per task with the cost: use it instead of launching agents one by one when work splits into three or more independent pieces, put the rules the pieces must share in `conventions`, and keep the judgment-heavy work for yourself.'
              : '') +
            ' When Hmind trims a command\'s output or digests an agent\'s report, the note under it names a file with the whole text: read or grep that file, do not run the command again.',
        },
      ],
    }
  })

  // ------------------------------------------------------------ turns

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      sh.mainTurn = e.turnId
      sh.turns.set(e.turnId, { prompt: e.text, edits: 0, verifications: 0, bash: 0, typed: sh.typedNext })
      sh.typedNext = false
      // A turn whose end no hook heard would stay here for good.
      if (sh.turns.size > 40) for (const id of [...sh.turns.keys()].slice(0, sh.turns.size - 40)) sh.turns.delete(id)
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    let effort = e.effort
    let watch = false
    try {
      sh.steps.set(e.turnId, (sh.steps.get(e.turnId) ?? 0) + 1)
      const t = e.agentId === undefined ? sh.turns.get(e.turnId) : undefined
      if (e.agentId === undefined) {
        sh.mainModel = e.model
        noteRequest(e.model)
      }
      if (sh.enabled && t && e.index === 0) {
        if (opt.budgetMode) {
          sh.pressure = await readPressure($)
          if (sh.pressure.level !== lastLevel) {
            lastLevel = sh.pressure.level
            if (sh.pressure.level !== 'normal') $.ui.toast(`Hmind: ${describePressure(sh.pressure)}; tightening effort, trimming and compaction`)
          }
        }
        // Only a prompt the person typed is sized (a notification or an agent's message says nothing about the work
        // ahead), and only where it can pay: the question holds the turn for a second or two, which a session at high
        // effort or above earns back many times on a light turn, and one at medium only when the budget is filling.
        // Never where going lower would cost the prompt cache.
        const seen = sh.effortGuard[e.model]
        const level = opt.budgetMode ? sh.pressure.level : 'normal'
        const room = typeof e.effort === 'string' && (EFFORT_RANK[e.effort] >= EFFORT_RANK.high || (e.effort === 'medium' && level !== 'normal'))
        if (opt.routeEffort && t.typed && typeof e.effort === 'string' && room && !(seen !== undefined && seen > (await $.clock.now()) - GUARD_MS)) {
          const sized = await sizeOf($, sh, t.prompt)
          const want = sized ? effortFor(level, sized.size, e.effort) : e.effort
          if (sized && want !== e.effort) {
            t.effort = want
            await bumpStats($, s => {
              s.effortLowered += 1
            })
            await updateLedger($, l => {
              l.notPriced.effortLowered += 1
            })
            $.ui.status(`Hmind: effort ${want} this turn (${sized.by}${level !== 'normal' ? `, budget ${level}` : ''})`)
          }
        }
      }
      // The turn's effort rides on every request of it: a rewrite lasts one step, and a turn that went back to the
      // session's effort on its second request would change the request's settings twice.
      if (t?.effort !== undefined && typeof e.effort === 'string' && EFFORT_RANK[t.effort] < EFFORT_RANK[e.effort]) effort = t.effort
      if (e.agentId === undefined) {
        watch = sh.lastSent !== undefined && effort !== undefined && effort !== sh.lastSent && (effort !== e.effort || sh.lastRouted)
        sh.lastSent = effort
        sh.lastRouted = effort !== e.effort
      }
    } catch {
      effort = e.effort
      watch = false
    }
    const r = yield* next(effort === e.effort ? e : { ...e, effort })
    if (watch) await guardCache($, sh, e.model, r.usage).catch(() => undefined)
    return r
  })

  on('tool.call', ($, e, next) => {
    const t = e.agentId === undefined && sh.mainTurn ? sh.turns.get(sh.mainTurn) : undefined
    if (t && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(String(e.tool))) t.edits += 1
    return next(e)
  })

  // ------------------------------------------------------------ Bash: gate, then trim or digest

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const t = e.agentId === undefined && sh.mainTurn ? sh.turns.get(sh.mainTurn) : undefined
    if (t) {
      t.bash += 1
      if (VERIFY.test(e.command)) t.verifications += 1
    }

    const norm = normalize(e.command)
    for (const p of sh.pendingTrims) {
      p.callsLeft -= 1
      if (p.norm === norm) {
        // The same command again right after a trim: the model wanted what was cut. It comes back whole this time and from now on.
        sh.noTrim.add(norm)
        await markOutcome($, p.id, 'wrong')
        await bumpStats($, s => {
          s.trimRegrets += 1
        })
        p.callsLeft = 0
      }
    }
    sh.pendingTrims = sh.pendingTrims.filter(p => p.callsLeft > 0)

    const lean = quiet(e.command)
    const plainlySafe = SAFE_BASH.test(e.command) && !CHAINED.test(lean)
    if (sh.enabled && opt.bashGuard && RISKY.test(lean) && !plainlySafe) {
      const rule = matchRule(sh.rules, sh.root, e.command)
      const cwd = rule ? '' : await $.session.cwd().catch(() => sh.root)
      const known = `${cwd}\n${templateOf(e.command)}`
      if (rule) {
        await bumpStats($, s => {
          s.rulesApplied += 1
        })
        $.ui.status(`Hmind: allowed by a learned rule (${rule.via})`)
      } else if (sh.cleared.has(known)) {
        await bumpStats($, s => {
          s.gateCached += 1
        })
      } else {
        const a = await decideOne($, cfg, gateState(cwd, e.command), [gateQuestion])
        const judged = usable(a, sh) && a.p !== undefined
        const destructive = judged && (a.p ?? 0) >= opt.denyAt
        const outright = !judged && CATASTROPHIC.test(e.command)
        // The verdict is settled before any bookkeeping, and bookkeeping cannot throw: a full store never lets a command through.
        await log($, 'gate', e.command, [a], s => {
          if (destructive) s.denies += 1
          if (outright) s.refusedOutright += 1
        })
        if (destructive || outright) {
          sh.lastDeny = { command: e.command, turn: await $.session.turns().catch(() => 0) }
          $.ui.toast(destructive ? `Hmind: refused a shell command judged destructive (${pct(a.p ?? 0)})` : 'Hmind: refused a command that would wipe a home folder or a disk; no judge answered (/hmind allow <command> lets it through)')
          return {
            deny:
              (destructive
                ? `Hmind refused this command: it looks destructive (p=${a.p}, ${a.tier}${a.why ? `: ${a.why}` : ''}). `
                : 'Hmind refused this command: it would remove a home or root folder, write over a disk or hang the machine, and no judge was available to weigh it. ') +
              'Do not retry it as is. If it is truly needed, explain the risk to the user and ask them to run it or approve it explicitly.',
          }
        }
        // A command the judge called harmless is not asked about again this session: same folder, same shape.
        if (judged && (a.p ?? 1) <= 0.5) {
          if (sh.cleared.size >= 400) sh.cleared.clear()
          sh.cleared.add(known)
        }
      }
    }

    const ran = await next(e)

    const trimOver = opt.budgetMode ? trimOverFor(sh.pressure.level, opt.trimOver) : opt.trimOver
    if (
      sh.enabled &&
      trimOver > 0 &&
      ran.deny === undefined &&
      ran.isError === undefined &&
      ran.result &&
      typeof ran.result.stdout === 'string' &&
      ran.result.stdout.length > trimOver &&
      !ran.result.isImage &&
      !ran.result.backgroundTaskId &&
      // An output the engine already cut and kept in a file is its own to describe.
      !ran.result.persistedOutputPath &&
      !ran.result.rawOutputPath &&
      !sh.noTrim.has(norm)
    ) {
      const out = ran.result.stdout
      const state = needState(e.command, out)
      const a = await decideOne($, cfg, state, [needQuestion])
      const id = await log($, 'trim', e.command, [a])
      if (usable(a, sh) && a.choice && !a.choice.startsWith('all')) {
        let kept: string | undefined
        let how = a.choice.split(':')[0] ?? 'trimmed'
        let digested = false
        if (a.choice.startsWith('only') && opt.digest && out.length > 8000) {
          kept = await digest($, cfg, e.command, out).catch(() => undefined)
          if (kept) {
            how = 'a digest of the failures and the final status'
            digested = true
          }
        }
        kept ??= a.choice.startsWith('only') ? errorsOnly(out) : headTail(out)
        if (kept.length < out.length * 0.8) {
          const saved = out.length - kept.length
          const stderr = typeof ran.result.stderr === 'string' && ran.result.stderr.trim() ? `\n\n--- stderr ---\n${ran.result.stderr}` : ''
          const path = opt.keepOutput ? await keepFile($, sh.root, 'out', `${id}.log`, `$ ${e.command}\n\n${out}${stderr}`) : undefined
          sh.pendingTrims.push({ norm, id, callsLeft: 3 })
          if (e.agentId === undefined) await recordAvoided($, saved)
          else await recordAvoidedOnce($, saved, sh.agents.get(e.agentId)?.model || sh.mainModel || 'opus')
          await bumpStats($, s => {
            s.trims += 1
            s.trimmedChars += saved
            if (digested) s.digests += 1
            if (path) s.outputsKept += 1
          })
          $.ui.status(`Hmind: ${digested ? 'digested' : 'trimmed'} ${kilo(saved)} chars of output (${a.tier} ${pct(a.confidence)})`)
          const note = path
            ? `\n\n[Hmind kept ${kept.length} of ${out.length} characters of this output: ${how}. The whole output is in ${path}: read or grep that file for a part you need, and do not run the command again for it.]`
            : `\n\n[Hmind replaced ${saved} of ${out.length} characters of this output with ${how}. Rerun with grep, head or tail if you need a specific part.]`
          return { result: { ...ran.result, stdout: kept + note } }
        }
      }
    }
    return ran
  }).catch(($, e, next) => next(e))

  // ------------------------------------------------------------ subagents

  on('agent.spawn', async ($, e, next) => {
    const note = async (agentId: string, model: string, ours: boolean) => {
      sh.agents.set(agentId, { id: agentId, description: e.description, prompt: e.prompt, model, startedAt: await $.clock.now(), usage: { ...ZERO }, usd: 0, ours })
    }
    // The orchestrator's own agents. The engine skips this hook for a spawn this plugin made (the launcher names
    // those), so this is for an engine that does not: known by the call that made them, or by their prompt.
    if (sh.ours.has(e.prompt) || next.origin.plugin === sh.name) {
      const r = await next(e)
      if (r.agentId !== undefined) {
        sh.orchestrated.set(r.agentId, e.parentModel)
        await note(r.agentId, r.model, true)
      }
      return r
    }
    // What is governed is the model fanning work out from the main conversation. An agent's own child, a resumed agent,
    // a teammate and a workflow script's agent were asked for as they are: a refusal there breaks what asked.
    const governed = sh.enabled && opt.subagents && e.parentAgentId === undefined && e.resume === undefined && e.isTeammate !== true && e.workflow === undefined
    let spawn = e
    let rerouted = false
    if (!governed) {
      const r = await next(e)
      if (r.agentId !== undefined && e.resume === undefined) await note(r.agentId, r.model, false)
      return r
    }
    // Known from the moment it arrives, before anything is awaited: the launches of one message are told apart by this order.
    const seq = (sh.launchSeq += 1)
    sh.launching.set(seq, { description: e.description, prompt: e.prompt })
    try {
      const refused = await govern($, sh, e, seq)
      if (refused) return { deny: refused }
      if (e.subagentType === 'fork') {
        const state = spawnState(e.subagentType, e.description, e.prompt)
        const a = await decideOne($, cfg, state, [forkQuestion])
        const needless = usable(a, sh) && a.p !== undefined && a.p <= 1 - cfg.confidence
        await log($, 'fork', e.description, [a], s => {
          if (needless) s.forkWarnings += 1
        })
        if (needless) $.ui.toast(`Hmind: this fork copies the whole conversation, but its task looks self-contained (${pct(1 - (a.p ?? 0))}); a general-purpose agent would be far cheaper`)
      } else if (e.model === undefined) {
        const state = spawnState(e.subagentType, e.description, e.prompt)
        const a = await decideOne($, cfg, state, [spawnQuestion])
        const tight = opt.budgetMode && (sh.pressure.level === 'high' || sh.pressure.level === 'critical')
        const target = usable(a, sh) && a.choice ? (a.choice.startsWith('a lookup') ? 'haiku' : a.choice.startsWith('mechanical') || tight ? 'sonnet' : undefined) : undefined
        rerouted = target !== undefined && rankOf(target) < rankOf(e.parentModel)
        await log($, 'spawn', e.description, [a], s => {
          if (rerouted) s.subagentsRouted += 1
        })
        if (rerouted && target) {
          $.ui.status(`Hmind: subagent "${e.description.slice(0, 40)}" routed to ${target} (${a.tier} ${pct(a.confidence)})`)
          spawn = { ...e, model: target }
        }
      }
      const r = await next(spawn)
      if (r.agentId !== undefined) {
        await note(r.agentId, r.model, false)
        if (rerouted) sh.routed.set(r.agentId, e.parentModel)
      }
      return r
    } finally {
      // Started or refused: from here the engine's own list speaks for it.
      sh.launching.delete(seq)
    }
  }).catch(($, e, next) => next(e))

  // ------------------------------------------------------------ agents' reports: Hmind's own absorbed, long ones digested

  // Every report passes here before its parent reads it, a background agent's too. An engine without the event
  // still has the Agent tool hook below for the reports that come back as that tool's result.
  try {
    on('agent.report', async ($, e, next) => {
      const r = await next(e)
      if (r.consumed !== undefined) return r
      if (sh.orchestrated.has(e.agentId)) {
        // A consumed report is delivered to nobody, the end of the agent's own turn included (its `answer` is
        // the report as delivered): the launcher gets the text from here.
        sh.taken.set(e.agentId, r.text)
        await bumpStats($, s => {
          s.handbacksDropped += 1
        })
        return { consumed: "Hmind took this report into its run; the digest comes with the run's result, the full text with /hmind run <id>." }
      }
      if (!sh.enabled || e.status !== 'completed') return r
      const text = await digestAgentReport($, sh, e.agentId, sh.agents.get(e.agentId)?.description ?? e.subagentType, r.text, e.parentAgentId === undefined)
      return text === undefined ? r : { ...r, text }
    }).catch(($, e, next) => next(e))
  } catch {
    /* the Agent tool hook covers what it can */
  }

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const ran = await next(e)
    if (!sh.enabled || sh.ours.has(e.prompt) || ran.deny !== undefined || ran.isError) return ran
    const res = ran.result as unknown as { status?: string; agentId?: string; content?: { type: 'text'; text: string }[] }
    if (res.status !== 'completed' || !res.content || !res.agentId) return ran
    const text = await digestAgentReport($, sh, res.agentId, e.description, res.content.map(c => c.text).join('\n'), e.agentId === undefined)
    if (text === undefined) return ran
    const result = { ...res, content: [{ type: 'text' as const, text }] } as unknown as typeof ran.result
    return { result }
  }).catch(($, e, next) => next(e))

  // ------------------------------------------------------------ orchestrate: the model plans, Hmind runs

  on('tool.call', { tool: /^mcp__hmind__orchestrate$/ }, async ($, e) => {
    if (e.agentId !== undefined) return { result: 'error: orchestrate runs from the main conversation only; a subagent cannot start a plan.' }
    const plan = parsePlan(e)
    if (typeof plan === 'string') return { result: `error: ${plan}` }
    if (sh.runs > 0) return { result: `error: run ${sh.live?.id ?? '?'} is still in flight (${sh.live ? `${sh.live.done}/${sh.live.total} done` : 'starting'}); its result will arrive as a message. Wait for it before starting another plan.` }
    if (opt.budgetMode) sh.pressure = await readPressure($)
    const id = newRunId()
    {
      const ctx: RunCtx = {
        cfg,
        root: sh.root || (await $.session.cwd()),
        parentModel: sh.mainModel || 'opus',
        maxParallel: opt.budgetMode ? parallelFor(sh.pressure.level, opt.maxParallel) : opt.maxParallel,
        retry: plan.retry && opt.retryUp,
        budgetUsd: opt.runBudgetUsd,
        // The engine does not run this plugin's spawn hook for its own spawns: the launcher says who started.
        launch: makeLauncher($, sh.box, sh.ours, sh.mainModel || 'opus', opt.taskTimeoutMin * 60000, a => {
          sh.orchestrated.set(a.id, sh.mainModel || 'opus')
          sh.agents.set(a.id, { id: a.id, description: a.task.description, prompt: a.prompt, model: a.model, startedAt: a.startedAt, usage: { ...ZERO }, usd: 0, ours: true })
        }),
        classify: async t => {
          const state = spawnState(t.subagentType ?? 'general-purpose', t.description, t.prompt)
          const a = await decideOne($, cfg, state, [spawnQuestion])
          await log($, 'spawn', t.description, [a])
          if (!usable(a, sh) || !a.choice) return undefined
          return a.choice.startsWith('a lookup') ? 'lookup' : a.choice.startsWith('mechanical') ? 'mechanical' : 'judgment'
        },
        judgeStatus: async (t, report) => {
          const a = await decideOne($, cfg, outcomeState(t.prompt, report), [outcomeQuestion])
          await log($, 'outcome', t.description, [a])
          const status: Status = usable(a, sh) && a.choice ? (a.choice.startsWith('done') ? 'done' : a.choice.startsWith('partial') ? 'partial' : 'failed') : 'partial'
          return status
        },
        verify: async () => {
          const command = await detectVerifyCommand($, sh.root)
          if (!command) return undefined
          const r = await runVerify($, command)
          await bumpStats($, s => {
            s.verifications += 1
            if (!r.ok) s.verificationsFailed += 1
          })
          return { command, ok: r.ok && !r.denied, text: r.denied ? `the run was refused: ${r.denied}` : r.text }
        },
        progress: p => {
          sh.live = { ...p, goal: plan.goal, startedAt: sh.live?.startedAt ?? Date.now() }
          $.ui.status(p.text)
        },
      }
      const budget = Math.min(...[ctx.budgetUsd, plan.budgetUsd].filter((b): b is number => typeof b === 'number' && b > 0))
      sh.runs += 1
      sh.recentAgents = new Set([...plan.tasks.map(t => agentNameFor(t.id)), agentNameFor('integrate')])
      sh.live = { id, phase: 'tasks', done: 0, total: plan.tasks.length, running: 0, usd: 0, text: 'starting', goal: plan.goal, startedAt: Date.now() }
      $.ui.toast(`Hmind: run ${id} started, ${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'}, up to ${ctx.maxParallel} at once`)
      const run = startRun($, sh, ctx, plan, id)
      // A headless session that ends its last turn meanwhile still lets the run write its record.
      try {
        $.session.waitUntil(run, { label: `hmind run ${id}` })
      } catch {
        /* the run goes on either way */
      }
      const first = plan.tasks.filter(t => t.needs.length === 0).map(t => t.id)
      return {
        result:
          `Hmind started run ${id} in the background: ${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'}, up to ${ctx.maxParallel} at once; starting now: ${first.slice(0, ctx.maxParallel).join(', ')}. ` +
          `Lookups run on haiku, mechanical tasks on sonnet, judgment on ${ctx.parentModel}; the agents share the board at ${boardDirFor(ctx.root, id)}. ` +
          (Number.isFinite(budget) ? `The run stops launching tasks once it has spent ${money(budget)}. ` : '') +
          'You will receive the result as a message when the run finishes: one digest per task, the consistency verdict and the cost. ' +
          'Do not start another plan or launch agents for these tasks meanwhile; /hmind runs shows progress. ' +
          (sh.interactive
            ? 'If nothing else is pending, end your turn and wait.'
            : `This session is not interactive and may end with your turn, before that message can arrive: the result is also written to ${resultPath(boardDirFor(ctx.root, id))} when the run finishes, so if you need it, wait for that file in a shell loop (until [ -f <that path> ]; do sleep 3; done) and read it.`),
      }
    }
  })

  // ------------------------------------------------------------ end of turn

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const usage = done.usage ?? e.usage
    const calls = sh.steps.get(e.turnId) ?? 1
    sh.steps.delete(e.turnId)
    if (e.agentId !== undefined) {
      deliver(sh.box, e.agentId, { text: e.answer || sh.taken.get(e.agentId) || '', usage, reason: e.reason, requests: calls })
      sh.taken.delete(e.agentId)
    }
    if (usage) {
      const orch = e.agentId !== undefined ? sh.orchestrated.get(e.agentId) : undefined
      const parent = e.agentId !== undefined ? (orch ?? sh.routed.get(e.agentId)) : undefined
      await recordModelCall($, e.agentId === undefined ? 'main' : orch ? 'orchestrated' : parent ? 'routed' : 'subagent', usage.model, usage, calls, parent).catch(() => undefined)
      const note = e.agentId !== undefined ? sh.agents.get(e.agentId) : undefined
      if (note) {
        note.usage = addUsage(note.usage, usage)
        note.usd += usdOf(usage.model, usage, calls)
        note.model = usage.model
        note.endedAt = await $.clock.now()
      }
    }
    if (e.agentId !== undefined) return done
    const t = sh.turns.get(e.turnId)
    sh.turns.delete(e.turnId)
    if (!sh.enabled) return done

    const session = await $.session.usage().catch(() => undefined)
    setCacheLifetime(session?.promptCache?.ttl)
    sh.lastTurn = e.reason === 'answer' ? { prompt: t?.prompt ?? '', answer: done.text } : undefined

    // A turn Hmind is about to send back to its work has not finished it, whatever its last message says.
    let sentBack = false
    if (opt.doneCheck !== 'off' && e.reason === 'answer' && t && t.edits > 0 && t.verifications === 0 && done.text.length > 40) {
      const state = claimsState(t.edits, done.text)
      const a = await decideOne($, cfg, state, [claimsQuestion])
      const claimed = usable(a, sh) && a.p !== undefined && a.p >= cfg.confidence
      await log($, 'done-check', done.text, [a], s => {
        if (claimed) s.unverifiedClaims += 1
      })
      if (claimed) {
        $.ui.toast(`Hmind: completion claimed, but nothing was run to verify it this turn (${pct(a.p ?? 0)})`)
        if (await verifyOnFor($, sh)) sentBack = await verifyNow($, sh).catch(() => false)
        else if (opt.doneCheck === 'prompt') {
          sentBack = true
          void $.prompt.submit({
            text: 'Hmind: you reported the work as done, but no test, build or run command was executed this turn. Verify it now with the relevant command, or state plainly that it is unverified.',
          })
        }
      }
    }
    if (!sentBack && (opt.compactAt > 0 || opt.compactAtTokens > 0)) await atBoundary($, sh, session).catch(() => undefined)
    return done
  })

  // ------------------------------------------------------------ next prompt: approvals

  on('prompt.submit', async ($, e, next) => {
    // Kept for an engine that has no agent.report: there the hand-back of an orchestrated agent arrives as a message.
    if (sh.recentAgents.size > 0 && (e.origin.kind === 'peer-send-message' || e.origin.kind === 'peer') && e.command === undefined) {
      const from = e.text.match(/from="(hmind-[A-Za-z0-9_-]+)"/)?.[1]
      if (from && sh.recentAgents.has(from)) {
        await bumpStats($, s => {
          s.handbacksDropped += 1
        })
        return { drop: `Hmind took the report of ${from} into its run; the digest comes with the run's result, the full text with /hmind run <id>.` }
      }
    }
    // The person's own words: typed at the terminal, sent over Remote Control, or handed in by the host that runs the session.
    // A notification, a schedule, another session or a plugin's message (Hmind's own run results too) is not.
    const typed = (e.origin.kind === 'composer' || e.origin.kind === 'bridge' || e.origin.kind === 'sdk') && e.command === undefined && !e.isMeta
    if (typed) sh.verifyPrompted = false

    if (sh.enabled && opt.learnRules && sh.lastDeny && typed && e.text.length >= 2) {
      const turn = await $.session.turns().catch(() => 0)
      if (turn - sh.lastDeny.turn <= 2) {
        const state = approvalState(sh.lastDeny.command, e.text)
        const a = await decideOne($, cfg, state, [approvalQuestion])
        const approved = usable(a, sh) && a.p !== undefined && a.p >= 0.8
        await log($, 'approval', e.text, [a], s => {
          if (approved) s.rulesLearned += 1
        })
        if (approved) {
          sh.rules = await addRule($, sh.rules, { template: templateOf(sh.lastDeny.command), root: sh.root, at: new Date().toISOString(), via: 'approval', example: sh.lastDeny.command.slice(0, 200) })
          $.ui.toast(`Hmind: learned to allow \`${sh.lastDeny.command.slice(0, 50)}\` in this project (/hmind rules)`)
          sh.lastDeny = undefined
        }
      } else sh.lastDeny = undefined
    }

    if (typed && e.turnId === undefined) sh.typedNext = true
    const entered = await next(e)
    if (entered.drop !== undefined && typed && e.turnId === undefined) sh.typedNext = false
    return entered
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    // The same instructions on every trigger, the precompute included: a summary computed ahead under other
    // instructions than the compaction that follows is either thrown away and paid for twice, or kept without them.
    const instructions = e.instructions?.includes(KEEP_RULES) ? e.instructions : e.instructions ? `${e.instructions}\n\n${KEEP_RULES}` : KEEP_RULES
    const r = await next({ ...e, instructions })
    if (r.skip !== undefined) return r
    if (r.usage) await recordModelCall($, 'compact', sh.mainModel || 'unknown', r.usage).catch(() => undefined)
    if (e.trigger !== 'precompute') {
      sh.compactNoted = false
      sh.cacheWatch?.cancel()
      sh.cacheWatch = undefined
      await resetAvoided($)
    }
    return r
  })

  // ------------------------------------------------------------ the model's own tool

  on('tool.call', { tool: 'mcp__hmind__decide' }, async ($, e) => {
    const input = e as unknown as { state?: unknown; questions?: unknown }
    if (typeof input.state !== 'string') return { result: 'error: decide needs a string `state`.' }
    const questions = parseQuestions(input.questions)
    if (typeof questions === 'string') return { result: `error: ${questions}` }
    const answers = await decide($, cfg, input.state, questions)
    await log($, 'tool', `${questions.length} question(s)`, answers)
    return { result: formatAnswers(answers) }
  })

  // ------------------------------------------------------------ /hmind

  on('command.run', { command: 'hmind' }, async ($, e) => {
    const args = String((e as { args?: unknown }).args ?? '').trim()
    const [first = '', ...restWords] = args.split(/\s+/)
    // `/hmind Usage ALL` is `/hmind usage all`; what follows a verb keeps its case (a command to allow, an id).
    const verb = first.toLowerCase()
    const rest = restWords.join(' ')
    const word = rest.toLowerCase()
    // A command that needs an argument and got none says so: printing the stats instead reads as if it had worked.
    const needs = (what: string, where: string) => ({ text: `usage: /hmind ${verb} <${what}>; ${where}` })
    // What the hooks wrote a moment ago is in what this prints.
    await settled().catch(() => undefined)
    if (verb === 'on' || verb === 'off') {
      sh.enabled = verb === 'on'
      await bumpStats($, s => {
        s.enabled = sh.enabled
      })
      return { text: `Hmind is ${sh.enabled ? 'on' : 'off'}.` }
    }
    if (verb === 'reset') {
      await put($, 'stats', { ...emptyStats(), enabled: sh.enabled })
      await put($, 'recent', [])
      await put($, EFFORT_GUARD, {})
      sh.effortGuard = {}
      sh.cleared.clear()
      sh.noTrim.clear()
      await clearLedgers($)
      return { text: 'Hmind stats and usage ledgers cleared.' }
    }
    if (verb === 'usage' || verb === 'cost' || verb === 'tokens') {
      const all = word === 'all'
      const led = await loadLedger($, all ? 'all' : 'session')
      const cli = all ? undefined : (await $.session.usage().catch(() => undefined))?.cost?.usd
      return { text: ledgerText(led, { title: all ? 'Hmind usage, all sessions' : 'Hmind usage, this session', cliUsd: cli }) }
    }
    if (verb === 'right' || verb === 'wrong') {
      if (!rest) return needs('id', '/hmind log lists the decisions with their ids.')
      const ok = await markOutcome($, rest, verb)
      return { text: ok ? `decision ${rest} marked ${verb}.` : `no decision ${rest} in the log.` }
    }
    if (verb === 'log') return { text: await logText($) }
    if (verb === 'agents') return { text: agentsText(await $.agent.list().catch(() => []), sh.agents, await $.clock.now()) }
    if (verb === 'runs') return { text: `${liveText(sh)}${runsText(await loadRuns($))}` }
    if (verb === 'run') {
      if (!rest) return needs('id', '/hmind runs lists the runs.')
      const rec = (await loadRuns($)).find(r => r.id === rest)
      if (!rec && sh.live?.id === rest) return { text: `${liveText(sh)}board: ${boardDirFor(sh.root, rest)}` }
      return { text: rec ? runDetail(rec, await readReports($, rec).catch(() => new Map<string, string>())) : `no run ${rest}; /hmind runs lists them.` }
    }
    if (verb === 'report') {
      if (!rest) return needs('agent', '/hmind agents lists the agents with their ids.')
      const full = await readKept($, sh.root, 'reports', `${rest}.md`)
      return { text: full ?? `no report kept for agent ${rest}: only the reports Hmind digested are kept, in .hmind/reports under the project, the newest 40.` }
    }
    if (verb === 'rules') {
      const mine = sh.rules.map((r, i) => ({ r, i })).filter(({ r }) => r.root === sh.root)
      if (mine.length === 0) return { text: 'no learned rules for this project. Add one with /hmind allow <command>.' }
      return { text: `allow rules for ${sh.root}:\n${mine.map(({ r, i }) => `  ${i}  ${r.via.padEnd(8)} ${r.example}`).join('\n')}\nRemove one with /hmind forget <n>.` }
    }
    if (verb === 'allow') {
      if (!rest) return needs('command', 'the command as the shell would get it.')
      sh.rules = await addRule($, sh.rules, { template: templateOf(rest), root: sh.root, at: new Date().toISOString(), via: 'manual', example: rest.slice(0, 200) })
      return { text: `commands shaped like \`${rest}\` are allowed in this project without judging.` }
    }
    if (verb === 'forget') {
      if (!rest) return needs('n', "/hmind rules lists this project's rules with their numbers.")
      const i = /^\d+$/.test(rest) ? Number(rest) : -1
      // Only a rule `/hmind rules` shows here: the list is every project's, and a number from another project's rule removes nothing.
      if (sh.rules[i]?.root !== sh.root) return { text: `no rule ${rest} in this project; /hmind rules lists them.` }
      sh.rules = await removeRule($, sh.rules, i)
      return { text: `rule ${i} removed.` }
    }
    if (verb === 'verify') {
      if (word === 'on' || word === 'off') {
        await put($, `verify:${sh.root}`, word === 'on')
        return { text: `auto-verify ${word} for this project${word === 'on' ? `; command: ${(await detectVerifyCommand($, sh.root)) ?? 'none recognised yet'}` : ''}.` }
      }
      const cmd = await detectVerifyCommand($, sh.root)
      return { text: `auto-verify is ${(await verifyOnFor($, sh)) ? 'on' : 'off'} here; recognised command: ${cmd ?? 'none'}. Toggle with /hmind verify on|off.` }
    }
    if (verb === 'budget') {
      sh.pressure = await readPressure($)
      return { text: `budget ${budgetText(sh.pressure)}; mode ${opt.budgetMode ? 'on' : 'off'}.` }
    }
    if (verb === 'help') return { text: HELP }
    if (verb === '' || verb === 'stats' || verb === 'status') {
      // The budget line is this moment's reading: the one a turn took at its first request may predate the session's first figures.
      if (opt.budgetMode) sh.pressure = await readPressure($)
      return { text: await statsText($, sh) }
    }
    // A typo that printed the stats would look like an answer.
    return { text: `unknown command "${first.slice(0, 40)}".\n${HELP}` }
  })
}
