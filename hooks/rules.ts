// Learned allow rules: commands the shell gate no longer judges in a project,
// because the user approved one like it after a refusal, or added it by hand.

import type { EngineInterface } from 'claude-code'

import { asList, mutate, peek } from './store'

export type Rule = { template: string; root: string; at: string; via: 'approval' | 'manual'; example: string }

const KEY = 'rules'

/** Two 32-bit hashes of a text, in base 36: enough to tell one long command from another. */
function digestOf(text: string): string {
  let a = 0x811c9dc5
  let b = 5381
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = (Math.imul(b, 33) + c) | 0
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`
}

/**
 * A command's shape: whitespace folded, numbers and hex ids masked, lowercase.
 * A long command keeps its head and a hash of the whole, so a rule for it never
 * matches another command that merely starts the same way.
 */
export function templateOf(command: string): string {
  const shape = command
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, '#')
    .replace(/\b\d+\b/g, '#')
  return shape.length <= 200 ? shape : `${shape.slice(0, 160)}…${digestOf(shape)}`
}

export function loadRules($: EngineInterface): Promise<Rule[]> {
  return peek<Rule[]>($, KEY, asList)
}

/** Add a rule to the store's own list (another session may have added one since this one read it). */
export async function addRule($: EngineInterface, rules: Rule[], rule: Rule): Promise<Rule[]> {
  const add = (list: Rule[]) => [...list.filter(r => !(r.root === rule.root && r.template === rule.template)), rule].slice(-200)
  return (await mutate<Rule[]>($, KEY, asList, add)) ?? add(rules)
}

/** Remove the rule the person saw at `index` of this session's list, wherever it stands in the store's. */
export async function removeRule($: EngineInterface, rules: Rule[], index: number): Promise<Rule[]> {
  const gone = rules[index]
  if (!gone) return rules
  const cut = (list: Rule[]) => list.filter(r => !(r.root === gone.root && r.template === gone.template))
  return (await mutate<Rule[]>($, KEY, asList, cut)) ?? cut(rules)
}

export function matchRule(rules: Rule[], root: string, command: string): Rule | undefined {
  const t = templateOf(command)
  return rules.find(r => r.root === root && r.template === t)
}
