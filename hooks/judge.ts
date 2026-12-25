// The typed-decision engine behind Hmind.
//
// Typed questions over one state go to a Claude model (haiku by default) through the
// session's own client, which reads the whole state with real understanding and answers
// every question with an option, a confidence and a short reason. Every answer carries
// probabilities; callers fail open: no confident answer means "do nothing".

import type { EngineInterface } from 'claude-code'

import { recordModelCall } from './ledger'
import { asList, mutate, peek } from './store'

export type Question =
  | { id: string; type: 'noul'; statement: string }
  | { id: string; type: 'choice'; question: string; options: readonly string[] }
  | { id: string; type: 'score'; question: string }

export type Answer = {
  id: string
  type: Question['type']
  /** choice: the option picked; noul: 'yes' | 'no' */
  choice?: string
  /** choice: probability per option; noul: { yes, no } */
  probabilities?: Record<string, number>
  /** noul: P(statement is true) */
  p?: number
  /** score: 0..1 expected value */
  score?: number
  /** how sure: the probability of the option picked */
  confidence: number
  tier: 'claude' | 'none'
  ms: number
  why?: string
}

export type JudgeConfig = {
  judgeModel: string
  confidence: number
  timeoutMs: number
}

export const defaultConfig = (o: Readonly<Record<string, unknown>>): JudgeConfig => ({
  judgeModel: String(o.judgeModel ?? 'haiku'),
  confidence: clamp(Number(o.confidence ?? 0.75), 0.5, 0.99),
  timeoutMs: 12000,
})

const LETTERS = 'ABCDEFGHIJ'
const SCORE_OPTIONS = ['0 (not at all)', '0.25 (slightly)', '0.5 (somewhat)', '0.75 (mostly)', '1 (completely)']
const SCORE_VALUES = [0, 0.25, 0.5, 0.75, 1]

export const clamp = (n: number, lo: number, hi: number) => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo)

const optionsOf = (q: Question): readonly string[] =>
  q.type === 'noul' ? ['yes', 'no'] : q.type === 'choice' ? q.options : SCORE_OPTIONS

const questionText = (q: Question): string =>
  q.type === 'noul' ? `Is this statement true?\n${q.statement}` : q.question

const round = (n: number) => Math.round(n * 1000) / 1000

function answerFrom(q: Question, options: readonly string[], probs: number[], ms: number, why?: string): Answer {
  const probabilities: Record<string, number> = {}
  options.forEach((o, i) => (probabilities[o] = round(probs[i] ?? 0)))
  const best = probs.reduce((b, p, i, arr) => (p > (arr[b] ?? 0) ? i : b), 0)
  const top = probs[best] ?? 0
  if (q.type === 'noul') {
    const p = probs[0] ?? 0
    return { id: q.id, type: q.type, choice: p >= 0.5 ? 'yes' : 'no', probabilities, p: round(p), confidence: round(Math.max(p, 1 - p)), tier: 'claude', ms, why }
  }
  if (q.type === 'score') {
    const score = probs.reduce((acc, p, i) => acc + p * (SCORE_VALUES[i] ?? 0), 0)
    return { id: q.id, type: q.type, probabilities, score: round(score), confidence: round(top), tier: 'claude', ms, why }
  }
  return { id: q.id, type: q.type, choice: options[best] ?? '', probabilities, confidence: round(top), tier: 'claude', ms, why }
}

/**
 * Every JSON object in a reply: one per line as asked, and also what a model writes instead
 * (a fenced block, one array, one object spread over lines, an object wrapping `answers`).
 */
export function objectsIn(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const take = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(take)
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      if (Array.isArray(o.answers)) o.answers.forEach(take)
      else out.push(o)
    }
  }
  const body = text.replace(/```[a-z]*/gi, '').trim()
  try {
    take(JSON.parse(body))
    if (out.length > 0) return out
  } catch {
    /* not one JSON value: read it line by line */
  }
  for (const line of body.split('\n')) {
    const m = line.match(/\{.*\}/)
    if (!m) continue
    try {
      take(JSON.parse(m[0]))
    } catch {
      /* a line that is not JSON answers nothing */
    }
  }
  return out
}

async function claudeAnswers($: EngineInterface, cfg: JudgeConfig, state: string, questions: Question[], timeoutMs: number): Promise<Map<string, Answer>> {
  const started = await $.clock.now()
  const spec = questions
    .map(q => {
      const opts = optionsOf(q).map((o, i) => `${LETTERS[i]}) ${o}`).join(' | ')
      return `- id "${q.id}": ${questionText(q).replace(/\n/g, ' ')}\n  options: ${opts}`
    })
    .join('\n')
  const system =
    'You are a careful judge inside a software engineering tool. You answer typed questions about a STATE. ' +
    'For every question output exactly one JSON object on its own line: {"id":"<id>","answer":"<option letter>","confidence":<0..1>,"why":"<at most 12 words>"}. ' +
    'confidence is the probability that your answer is right. No prose, no markdown, nothing but the JSON lines.'
  const prompt = `STATE:\n${state}\n\nQUESTIONS:\n${spec}\n\nAnswer every id, one JSON object per line.`
  // The cap is room, not spend: a judge model that thinks before it answers draws on it too, and a reply cut short answers nothing.
  const r = await $.model.complete({ model: cfg.judgeModel, system, prompt, effort: 'low', maxTokens: 300 + 100 * questions.length, timeoutMs })
  await recordModelCall($, 'judge', r.isAnswered ? (r.model ?? cfg.judgeModel) : cfg.judgeModel, r.usage).catch(() => undefined)
  const out = new Map<string, Answer>()
  if (!r.isAnswered) return out
  const ms = (await $.clock.now()) - started
  for (const parsed of objectsIn(r.text)) {
    const q = questions.find(x => x.id === String(parsed.id)) ?? (questions.length === 1 ? questions[0] : undefined)
    if (!q || out.has(q.id) || (typeof parsed.answer !== 'string' && typeof parsed.answer !== 'number')) continue
    const given = String(parsed.answer).trim()
    const options = optionsOf(q)
    // A letter stands alone or before `)`, `.` or `:`; an option's own text may begin with one ("a small change").
    const letter = given.match(/^\(?([A-J])(?:[).:]|$)/i)?.[1]
    let idx = letter ? LETTERS.indexOf(letter.toUpperCase()) : -1
    if (idx < 0 && q.type === 'noul' && /^(true|false)$/i.test(given)) idx = /^true$/i.test(given) ? 0 : 1
    if (idx < 0 || idx >= options.length) idx = options.findIndex(o => o.toLowerCase() === given.toLowerCase())
    if (idx < 0 || idx >= options.length) idx = options.findIndex(o => o.toLowerCase().startsWith(given.toLowerCase()) && given.length >= 2)
    if (idx < 0) continue
    const conf = clamp(Number(parsed.confidence ?? 0.8), 0.5, 0.99)
    const rest = options.length > 1 ? (1 - conf) / (options.length - 1) : 0
    const probs = options.map((_, i) => (i === idx ? conf : rest))
    out.set(q.id, answerFrom(q, options, probs, ms, typeof parsed.why === 'string' ? parsed.why.slice(0, 160) : undefined))
  }
  return out
}

const none = (q: Question | undefined): Answer => ({ id: q?.id ?? '?', type: q?.type ?? 'noul', confidence: 0, tier: 'none', ms: 0 })

/**
 * Answer typed questions over one state. Never throws: a question nobody could
 * answer comes back with tier 'none' and confidence 0.
 */
export async function decide($: EngineInterface, cfg: JudgeConfig, state: string, questions: Question[], timeoutMs = cfg.timeoutMs): Promise<Answer[]> {
  const clipped = state.length > 24000 ? `${state.slice(0, 16000)}\n…[${state.length - 20000} chars omitted]…\n${state.slice(-4000)}` : state
  const m = await claudeAnswers($, cfg, clipped, questions, timeoutMs).catch(() => new Map<string, Answer>())
  return questions.map(q => m.get(q.id) ?? none(q))
}

/** `decide` for a single question: always one Answer back. */
export async function decideOne($: EngineInterface, cfg: JudgeConfig, state: string, questions: Question[], timeoutMs = cfg.timeoutMs): Promise<Answer> {
  const [a] = await decide($, cfg, state, questions, timeoutMs)
  return a ?? none(questions[0])
}

/** True when the answer is usable for an automatic action. */
export const isConfident = (a: Answer | undefined, threshold: number): a is Answer => !!a && a.tier !== 'none' && a.confidence >= threshold

// ---------------------------------------------------------------- stats

export type Stats = {
  decisions: number
  unanswered: number
  claudeMs: number
  trims: number
  trimmedChars: number
  trimRegrets: number
  denies: number
  effortLowered: number
  unverifiedClaims: number
  compactions: number
  enabled: boolean
  digests: number
  subagentsRouted: number
  forkWarnings: number
  verifications: number
  verificationsFailed: number
  rulesApplied: number
  rulesLearned: number
  orchestrations: number
  agentsHeld: number
  agentsDeduped: number
  reportsDigested: number
  handbacksDropped: number
  /** risky commands passed on a verdict the judge already gave this session */
  gateCached: number
  /** commands refused with no judge to ask, because nothing makes them safe */
  refusedOutright: number
  /** full outputs and reports kept in a file beside what the model was given */
  outputsKept: number
  /** boundary compactions taken shortly before the prompt cache lapsed, with the person away */
  compactionsCold: number
  /** orchestrated runs that stopped launching tasks at their budget */
  runsCapped: number
}

export const emptyStats = (): Stats => ({
  decisions: 0,
  unanswered: 0,
  claudeMs: 0,
  trims: 0,
  trimmedChars: 0,
  trimRegrets: 0,
  denies: 0,
  effortLowered: 0,
  unverifiedClaims: 0,
  compactions: 0,
  enabled: true,
  digests: 0,
  subagentsRouted: 0,
  forkWarnings: 0,
  verifications: 0,
  verificationsFailed: 0,
  rulesApplied: 0,
  rulesLearned: 0,
  orchestrations: 0,
  agentsHeld: 0,
  agentsDeduped: 0,
  reportsDigested: 0,
  handbacksDropped: 0,
  gateCached: 0,
  refusedOutright: 0,
  outputsKept: 0,
  compactionsCold: 0,
  runsCapped: 0,
})

const STATS = 'stats'
const RECENT = 'recent'
const asStats = (raw: unknown): Stats => ({ ...emptyStats(), ...(raw && typeof raw === 'object' ? (raw as Partial<Stats>) : {}) })

export function loadStats($: EngineInterface): Promise<Stats> {
  return peek($, STATS, asStats)
}

/** Change the stats: one writer at a time, and never a throw (a count is not worth a hook). */
export async function bumpStats($: EngineInterface, fn: (s: Stats) => void): Promise<Stats> {
  return (await mutate($, STATS, asStats, fn)) ?? emptyStats()
}

/** Count a batch of answers and what they took, with whatever else the decision changed. */
export async function recordAnswers($: EngineInterface, answers: Answer[], also?: (s: Stats) => void): Promise<void> {
  await bumpStats($, s => {
    for (const a of answers) {
      s.decisions += 1
      if (a.tier === 'none') s.unanswered += 1
      else s.claudeMs += a.ms
    }
    also?.(s)
  })
}

export type DecisionRecord = {
  at: string
  kind: string
  summary: string
  answers: Answer[]
  outcome?: 'right' | 'wrong'
  id: string
}

/** Keep the last 200 decisions in the store for `/hmind log`. */
export async function remember($: EngineInterface, rec: DecisionRecord): Promise<void> {
  await mutate<DecisionRecord[]>($, RECENT, asList, list => [...list, rec].slice(-200))
}

export function recentDecisions($: EngineInterface): Promise<DecisionRecord[]> {
  return peek<DecisionRecord[]>($, RECENT, asList)
}

export async function markOutcome($: EngineInterface, id: string, outcome: 'right' | 'wrong'): Promise<boolean> {
  let found = false
  await mutate<DecisionRecord[]>($, RECENT, asList, list => {
    const rec = list.find(r => r.id === id)
    found = rec !== undefined
    if (rec) rec.outcome = outcome
  })
  return found
}

/** Accuracy and calibration over the decisions that have an outcome. */
export async function calibration($: EngineInterface): Promise<{ labeled: number; accuracy: number; ece: number }> {
  const list = await recentDecisions($)
  const labeled = list.filter(r => r.outcome && r.answers.length > 0)
  if (labeled.length === 0) return { labeled: 0, accuracy: 0, ece: 0 }
  const bins = new Map<number, { n: number; conf: number; right: number }>()
  let right = 0
  for (const r of labeled) {
    const a = r.answers[0]
    if (!a) continue
    const isRight = r.outcome === 'right'
    if (isRight) right += 1
    const bin = Math.min(9, Math.floor(a.confidence * 10))
    const b = bins.get(bin) ?? { n: 0, conf: 0, right: 0 }
    b.n += 1
    b.conf += a.confidence
    b.right += isRight ? 1 : 0
    bins.set(bin, b)
  }
  let ece = 0
  for (const b of bins.values()) ece += (b.n / labeled.length) * Math.abs(b.conf / b.n - b.right / b.n)
  return { labeled: labeled.length, accuracy: round(right / labeled.length), ece: round(ece) }
}
