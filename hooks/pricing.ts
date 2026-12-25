// List prices per million tokens, in US dollars, behind the estimate `/hmind usage` prints.
// From https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-25).
//
// A cache write costs 1.25x the input price when it is kept five minutes and 2x when it is
// kept an hour; a cache read costs 0.025x to 0.1x of it, depending on the model. Haiku 5.5
// has a second set of prices above 100K prompt tokens. A release newer than the ones listed
// is priced as the latest row of its family, and older lines stay for sessions pinned to
// them (a dated id such as `fable-5-20260601` is the base release, not a minor one). A model
// no row matches is counted in tokens and shown as unpriced.

export type Price = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number }
export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  /** the part of the cache write kept an hour, when the API says (the rest is kept five minutes) */
  ephemeral_1h_input_tokens?: number
  ephemeral_5m_input_tokens?: number
}

const ALIASES: Record<string, string> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6', fable: 'claude-fable-5-2', mythos: 'claude-mythos-5-2' }

const price = (input: number, output: number, read: number): Price => ({ input, output, cacheRead: input * read, cacheWrite: input * 1.25, cacheWrite1h: input * 2 })

const TABLE: [RegExp, Price][] = [
  [/(fable|mythos)-5-[2-9](?!\d)/, price(8, 40, 0.025)],
  [/(fable|mythos)-5-1(?!\d)/, price(10, 50, 0.025)],
  [/fable|mythos/, price(10, 50, 0.1)],
  [/opus-5-[5-9](?!\d)/, price(4, 20, 0.05)],
  [/opus-5|opus-4-[5-8]/, price(5, 25, 0.1)],
  [/opus/, price(15, 75, 0.1)],
  [/sonnet-5-[5-9](?!\d)/, price(2, 10, 0.05)],
  [/sonnet-5/, price(2, 10, 0.1)],
  [/sonnet/, price(3, 15, 0.1)],
  [/haiku-5/, price(0.1, 0.5, 0.1)],
  [/haiku-4/, price(1, 5, 0.1)],
  [/haiku/, price(0.8, 4, 0.1)],
]
const HAIKU_5_LONG = price(0.5, 2.5, 0.1)

/** An alias (`haiku`) to the id it means today; an id comes back as is. */
export const resolveModel = (model: string): string => ALIASES[model.trim().toLowerCase()] ?? model.trim()

export function priceOf(model: string, promptTokens = 0): Price | undefined {
  const id = resolveModel(model).toLowerCase()
  if (/haiku-5/.test(id) && promptTokens > 100000) return HAIKU_5_LONG
  for (const [re, p] of TABLE) if (re.test(id)) return p
  return undefined
}

/**
 * What a call cost at list price; 0 for a model without a known price. `requests` is how many requests
 * `u` sums (a turn's usage is all of its requests'): the long-prompt prices go by the prompt of one
 * request, so a turn of five 30K-token requests is five short prompts, not one of 150K.
 */
export function usdOf(model: string, u: Usage, requests = 1): number {
  const p = priceOf(model, (u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens) / Math.max(1, requests))
  if (!p) return 0
  const hour = Math.min(Math.max(0, u.ephemeral_1h_input_tokens ?? 0), u.cache_creation_input_tokens)
  return (u.input_tokens * p.input + u.output_tokens * p.output + u.cache_read_input_tokens * p.cacheRead + (u.cache_creation_input_tokens - hour) * p.cacheWrite + hour * p.cacheWrite1h) / 1e6
}

/** Haiku is rank 0, Sonnet 1, Opus 2, Fable and Mythos 3; a model none of them names counts as Opus. */
export const rankOf = (model: string): number => (/haiku/i.test(model) ? 0 : /sonnet/i.test(model) ? 1 : /opus/i.test(model) ? 2 : /fable|mythos/i.test(model) ? 3 : 2)

export const fmt = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
export const money = (usd: number) => (usd === 0 ? '$0.00' : Math.abs(usd) < 0.005 ? `${usd < 0 ? '-' : ''}<$0.01` : `${usd < 0 ? '-' : ''}$${Math.abs(usd).toFixed(2)}`)
