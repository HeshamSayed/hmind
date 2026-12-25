// The plugin's store, shared by every session on the machine.
//
// Hooks run at once (parallel tool calls, agents ending together, a run in the
// background), so a read-change-write of one key has to take turns here, and it
// has to compare-and-set against the other sessions that share the store.
// Bookkeeping never decides anything: a store that refuses a write (full, locked,
// gone) costs that update, never the hook that asked for it.

import type { EngineInterface } from 'claude-code'

const queues = new Map<string, Promise<unknown>>()

/** Read one key through `shape`, which fills in what is missing. An unreadable store reads as unset. */
export async function peek<T>($: EngineInterface, key: string, shape: (raw: unknown) => T): Promise<T> {
  try {
    return shape(await $.store.get(key))
  } catch {
    return shape(undefined)
  }
}

/**
 * Read, change and write one key as a unit: one change at a time per key in this
 * session, and written only while the key still stands at the version read, again
 * on a miss. Resolves the value written, or undefined when the store would not
 * take it. Never throws. `change` may run more than once.
 */
export function mutate<T>($: EngineInterface, key: string, shape: (raw: unknown) => T, change: (value: T) => T | void): Promise<T | undefined> {
  const run = async (): Promise<T | undefined> => {
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const held = await $.store.get(key, { isVersioned: true })
        const value = shape(held.value)
        const next = change(value) ?? value
        if ((await $.store.set(key, next, { ifVersion: held.version })).isSet) return next
      }
    } catch {
      /* the update is lost; the hook goes on */
    }
    return undefined
  }
  const done = (queues.get(key) ?? Promise.resolve()).then(run, run)
  queues.set(key, done)
  return done
}

/** Write one key outright. Never throws; resolves whether it landed. */
export async function put($: EngineInterface, key: string, value: unknown): Promise<boolean> {
  try {
    await $.store.set(key, value)
    return true
  } catch {
    return false
  }
}

/** Remove keys. Never throws. */
export async function drop($: EngineInterface, keys: readonly string[]): Promise<void> {
  for (const key of keys) await $.store.delete(key).catch(() => undefined)
}

/** Every change queued so far has landed or given up. */
export const settled = (): Promise<unknown> => Promise.all([...queues.values()])

export const asList = <T>(raw: unknown): T[] => (Array.isArray(raw) ? [...(raw as T[])] : [])
