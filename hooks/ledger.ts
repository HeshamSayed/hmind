// The usage ledger: every model call the session makes, by who made it and on which model,
// with the tokens it cost at list price, and the tokens Hmind kept out of the context window, priced by what re-reading them would have cost.
// Two copies live in the store: this session's (keyed by when it began) and all sessions'. The last dozen sessions are kept.

import type { EngineInterface } from 'claude-code'

import { localTime } from './platform'
import { fmt, money, priceOf, resolveModel, usdOf } from './pricing'
import type { Usage } from './pricing'
import { asList, drop, mutate, peek, put } from './store'

export type Who = 'main' | 'subagent' | 'routed' | 'orchestrated' | 'compact' | 'judge' | 'digest'

export type Line = {
  who: Who
  model: string
  calls: number
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
  usd: number
  /** routed subagents: what the same tokens would have cost on the parent model */
  insteadUsd: number
}

export type Ledger = {
  since: string
  lines: Record<string, Line>
  avoided: {
    /** tokens currently kept out of the live window (reset by a compaction); a session's own, 0 in the all-sessions copy */
    tokens: number
    /** of those, not yet charged their first re-read at the cache-write rate */
    fresh: number
    /** all tokens ever kept out */
    total: number
    rereads: number
    rereadTokens: number
    usd: number
  }
  /** main-loop requests counted */
  requests: number
  /** actions that save tokens but cannot be priced honestly */
  notPriced: { effortLowered: number; compactions: number }
}

const ALL = 'ledger'
const SESSIONS = 'ledger:sessions'
const KEEP_SESSIONS = 12
let sessionKey = 'ledger:session'
/** main-loop requests counted in memory: a store write on every model request would sit on the hottest path */
let pending = { n: 0, model: '' }
/** whether the session's cache writes are kept an hour, which sets what a trimmed token would have cost to carry */
let hourCache = false

export const emptyLedger = (): Ledger => ({
  since: new Date().toISOString(),
  lines: {},
  avoided: { tokens: 0, fresh: 0, total: 0, rereads: 0, rereadTokens: 0, usd: 0 },
  requests: 0,
  notPriced: { effortLowered: 0, compactions: 0 },
})

const shape = (raw: unknown): Ledger => {
  const e = emptyLedger()
  if (!raw || typeof raw !== 'object') return e
  const r = raw as Partial<Ledger>
  return { ...e, ...r, lines: { ...(r.lines ?? {}) }, avoided: { ...e.avoided, ...(r.avoided ?? {}) }, notPriced: { ...e.notPriced, ...(r.notPriced ?? {}) } }
}

/** Name this session's ledger (`startedAt` stays the same across a resume) and let go of the ledgers of sessions long past. */
export async function openLedger($: EngineInterface, key: string): Promise<void> {
  sessionKey = `ledger:${key}`
  pending = { n: 0, model: '' }
  const mine = sessionKey
  const keep = await mutate<string[]>($, SESSIONS, asList, list => [...list.filter(k => k !== mine), mine].slice(-KEEP_SESSIONS))
  if (!keep) return
  const keys = await $.store.keys().catch(() => [] as string[])
  await drop($, keys.filter(k => k.startsWith('ledger:') && k !== SESSIONS && !keep.includes(k)))
}

/** Cache writes of this session are kept `ttl`: an hour costs 2x the input price to write, five minutes 1.25x. */
export function setCacheLifetime(ttl: string | undefined): void {
  hourCache = ttl === '1h'
}

export async function loadLedger($: EngineInterface, scope: 'session' | 'all'): Promise<Ledger> {
  await flushRequests($)
  return peek($, scope === 'all' ? ALL : sessionKey, shape)
}

export async function clearLedgers($: EngineInterface): Promise<void> {
  pending = { n: 0, model: pending.model }
  await put($, ALL, emptyLedger())
  await put($, sessionKey, emptyLedger())
}

/** Apply one additive change to both ledgers. Never throws: a ledger that cannot be written loses the entry, not the hook. */
export async function updateLedger($: EngineInterface, fn: (l: Ledger) => void): Promise<void> {
  await Promise.all([mutate($, sessionKey, shape, fn), mutate($, ALL, shape, fn)])
}

/** One Claude call (or a turn of `calls` requests) by `who` on `model`; `insteadOf` prices the counterfactual for a routed subagent. */
export async function recordModelCall($: EngineInterface, who: Who, model: string, u: Usage, calls = 1, insteadOf?: string): Promise<void> {
  const id = resolveModel(model)
  const usd = usdOf(id, u, calls)
  const insteadUsd = insteadOf ? usdOf(resolveModel(insteadOf), u, calls) : 0
  if (who === 'main') await flushRequests($)
  await updateLedger($, l => {
    const key = `${who}|${id}`
    const line = (l.lines[key] ??= { who, model: id, calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, usd: 0, insteadUsd: 0 })
    line.calls += calls
    line.input += u.input_tokens
    line.cacheWrite += u.cache_creation_input_tokens
    line.cacheRead += u.cache_read_input_tokens
    line.output += u.output_tokens
    line.usd += usd
    line.insteadUsd += insteadUsd
  })
}

/** Characters of output Hmind kept out of the window (about 4 characters per token). */
export async function recordAvoided($: EngineInterface, chars: number): Promise<void> {
  const tokens = Math.round(chars / 4)
  await flushRequests($)
  await mutate($, sessionKey, shape, l => {
    l.avoided.tokens += tokens
    l.avoided.fresh += tokens
    l.avoided.total += tokens
  })
  await mutate($, ALL, shape, l => {
    l.avoided.total += tokens
  })
}

/**
 * Characters kept out of a subagent's window. Its later requests are not the main loop's to count,
 * so this is priced as the one cache write it would have cost on `model`: a floor, not the whole saving.
 */
export async function recordAvoidedOnce($: EngineInterface, chars: number, model: string): Promise<void> {
  const tokens = Math.round(chars / 4)
  const p = priceOf(model)
  const usd = p ? (tokens * (hourCache ? p.cacheWrite1h : p.cacheWrite)) / 1e6 : 0
  await updateLedger($, l => {
    l.avoided.total += tokens
    l.avoided.usd += usd
  })
}

/** A main-loop request on `model`, counted in memory until the next ledger write. */
export function noteRequest(model: string): void {
  pending = { n: pending.n + 1, model }
}

/**
 * Write the requests counted since the last flush. The avoided tokens would have ridden along on each:
 * written to the cache once, then read from it. What is live belongs to this session alone, so the
 * all-sessions ledger takes the amounts this one came to.
 */
export async function flushRequests($: EngineInterface): Promise<void> {
  if (pending.n === 0) return
  const { n, model } = pending
  pending = { n: 0, model }
  const p = priceOf(model)
  let rereadTokens = 0
  let usd = 0
  await mutate($, sessionKey, shape, l => {
    rereadTokens = 0
    usd = 0
    l.requests += n
    if (l.avoided.tokens <= 0) return
    rereadTokens = n * l.avoided.tokens
    if (p) usd = (l.avoided.fresh * (hourCache ? p.cacheWrite1h : p.cacheWrite) + (l.avoided.tokens - l.avoided.fresh) * p.cacheRead + (n - 1) * l.avoided.tokens * p.cacheRead) / 1e6
    l.avoided.rereads += n
    l.avoided.rereadTokens += rereadTokens
    l.avoided.usd += usd
    l.avoided.fresh = 0
  })
  await mutate($, ALL, shape, l => {
    l.requests += n
    if (rereadTokens <= 0) return
    l.avoided.rereads += n
    l.avoided.rereadTokens += rereadTokens
    l.avoided.usd += usd
  })
}

/** A main-loop request on `model`, written at once. */
export async function recordRequest($: EngineInterface, model: string): Promise<void> {
  noteRequest(model)
  await flushRequests($)
}

/** After a compaction the trimmed output would have been summarized away anyway. */
export async function resetAvoided($: EngineInterface): Promise<void> {
  await flushRequests($)
  await mutate($, sessionKey, shape, l => {
    l.avoided.tokens = 0
    l.avoided.fresh = 0
  })
}

// ---------------------------------------------------------------- text

const WHO_LABEL: Record<Who, string> = { main: 'main loop', subagent: 'subagents', routed: 'routed by Hmind', orchestrated: 'orchestrated', compact: 'compaction', judge: 'Hmind judge', digest: 'Hmind digest' }
const ORDER: Who[] = ['main', 'subagent', 'routed', 'orchestrated', 'compact', 'judge', 'digest']
const CHEAPER = new Set<Who>(['routed', 'orchestrated'])

export type LedgerExtras = { title: string; cliUsd?: number }

export type LedgerSummary = { claudeUsd: number; ownUsd: number; savedUsd: number; mainModel: string; requests: number }

export function summarize(l: Ledger): LedgerSummary {
  const lines = Object.values(l.lines)
  const sum = (f: (r: Line) => boolean) => lines.filter(f).reduce((s, r) => s + r.usd, 0)
  const routedSaved = lines.filter(r => CHEAPER.has(r.who)).reduce((s, r) => s + r.insteadUsd - r.usd, 0)
  const main = lines.filter(r => r.who === 'main').sort((a, b) => b.calls - a.calls)[0]
  return { claudeUsd: sum(() => true), ownUsd: sum(r => r.who === 'judge' || r.who === 'digest'), savedUsd: l.avoided.usd + routedSaved, mainModel: main?.model ?? '', requests: l.requests }
}

const cell = (s: string, w: number, right = true) => (right ? s.padStart(w) : s.padEnd(w))
const row = (who: string, model: string, calls: string, input: string, write: string, read: string, output: string, cost: string) =>
  `  ${cell(who, 16, false)} ${cell(model.slice(0, 24), 24, false)} ${cell(calls, 6)} ${cell(input, 10)} ${cell(write, 12)} ${cell(read, 12)} ${cell(output, 9)} ${cell(cost, 10)}`

export function ledgerText(l: Ledger, x: LedgerExtras): string {
  const lines = Object.values(l.lines).sort((a, b) => ORDER.indexOf(a.who) - ORDER.indexOf(b.who) || b.usd - a.usd)
  const s = summarize(l)
  const out = [`${x.title} (since ${localTime(l.since)})`, row('who', 'model', 'calls', 'input', 'cache write', 'cache read', 'output', 'est. cost')]
  for (const r of lines) {
    const note = CHEAPER.has(r.who) && r.insteadUsd > r.usd ? `  (≈ ${money(r.insteadUsd)} on the parent model)` : priceOf(r.model) ? '' : '  (no list price known)'
    out.push(row(WHO_LABEL[r.who], r.model, fmt(r.calls), fmt(r.input), fmt(r.cacheWrite), fmt(r.cacheRead), fmt(r.output), money(r.usd)) + note)
  }
  if (lines.length === 0) out.push('  no model calls recorded yet.')
  out.push(row('total Claude', '', '', '', '', '', '', money(s.claudeUsd)) + (x.cliUsd !== undefined ? `  (the CLI's own ledger: ${money(x.cliUsd)})` : ''))
  const main = lines.filter(r => r.who === 'main')
  const mainIn = main.reduce((a, r) => a + r.input + r.cacheWrite + r.cacheRead, 0)
  const cached = main.reduce((a, r) => a + r.cacheRead, 0)
  if (mainIn > 0) out.push(`  main loop: ${fmt(l.requests)} requests, ${fmt(mainIn)} input tokens, ${Math.round((cached / mainIn) * 100)}% served from the prompt cache`)
  const routed = lines.filter(r => CHEAPER.has(r.who))
  const routedUsd = routed.reduce((a, r) => a + r.usd, 0)
  const routedInstead = routed.reduce((a, r) => a + r.insteadUsd, 0)
  const net = s.savedUsd - s.ownUsd
  out.push('Savings estimate:')
  out.push(
    l.avoided.total > 0
      ? `  trimmed output: ≈ ${fmt(l.avoided.total)} tokens kept out of the context window, re-read by ${fmt(l.avoided.rereads)} later requests (${fmt(l.avoided.rereadTokens)} cached tokens avoided) ≈ ${money(l.avoided.usd)}`
      : '  trimmed output: nothing trimmed yet',
  )
  out.push(
    routed.length > 0
      ? `  cheaper subagents: ${fmt(routed.reduce((a, r) => a + r.calls, 0))} requests on ${routed.map(r => r.model).join(', ')} for ${money(routedUsd)} instead of ≈ ${money(routedInstead)} on the parent model: ${money(routedInstead - routedUsd)}`
      : '  cheaper subagents: none routed yet',
  )
  out.push(`  Hmind's own Claude calls: ${money(s.ownUsd)}`)
  out.push(`  net ≈ ${money(Math.abs(net))} ${net >= 0 ? 'saved' : 'spent'}; not priced: effort lowered on ${l.notPriced.effortLowered} turns, ${l.notPriced.compactions} boundary compactions`)
  out.push('  An estimate at list API prices; a cache write is priced by how long it is kept where the API says, else at the 5-minute rate. On a subscription this is plan usage, not a bill.')
  return out.join('\n')
}
