// What Hmind keeps on disk, under `.hmind/` in the project root, a folder that ignores itself in git:
//   runs/<id>/          the board, the notes and the full reports of an orchestrated run
//   out/<id>.log        the whole output of a command whose result Hmind trimmed or digested
//   reports/<agent>.md  the whole report of an agent whose report Hmind digested
// A trim that keeps the original within reach costs the model nothing it cannot get back,
// so it never has to run a slow command again to see what was cut.

import type { EngineInterface } from 'claude-code'

import { joinPath } from './platform'

/** A file's text is kept up to this many characters (a write is bounded at 4 MiB of UTF-8). */
const MAX_CHARS = 1_000_000

export const hmindDir = (root: string, ...parts: string[]): string => parts.reduce((dir, part) => joinPath(dir, part), joinPath(root, '.hmind'))

/** Make the folder ignore itself, once: nothing in it belongs in a commit. */
export async function ensureIgnored($: EngineInterface, root: string): Promise<void> {
  const ignore = hmindDir(root, '.gitignore')
  if (!(await $.fs.exists(ignore).catch(() => true))) await $.fs.write(ignore, '*\n')
}

/** Remove the oldest files of a folder past the newest `keep`. Never throws. */
export async function pruneFolder($: EngineInterface, dir: string, keep: number): Promise<void> {
  try {
    const files = (await $.fs.list(dir)).filter(e => e.kind === 'file').sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1))
    for (const f of files.slice(0, Math.max(0, files.length - keep))) await $.fs.remove(joinPath(dir, f.name)).catch(() => undefined)
  } catch {
    /* a folder that cannot be listed is left as it is */
  }
}

/**
 * Keep `text` as `.hmind/<folder>/<name>` and let go of the oldest files past `keep`.
 * Resolves the file's path, or undefined when it could not be written (no root, a
 * read-only tree): the caller then says the original was not kept.
 */
export async function keepFile($: EngineInterface, root: string, folder: string, name: string, text: string, keep = 40): Promise<string | undefined> {
  if (!root) return undefined
  try {
    await ensureIgnored($, root)
    const dir = hmindDir(root, folder)
    const path = joinPath(dir, name.replace(/[^A-Za-z0-9._-]+/g, '-'))
    await $.fs.write(path, text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…[${text.length - MAX_CHARS} more characters were not kept]\n` : text)
    await pruneFolder($, dir, keep)
    return path
  } catch {
    return undefined
  }
}

/** Read a file `keepFile` wrote; undefined when it is gone. */
export async function readKept($: EngineInterface, root: string, folder: string, name: string): Promise<string | undefined> {
  if (!root) return undefined
  const text = await $.fs.read(joinPath(hmindDir(root, folder), name.replace(/[^A-Za-z0-9._-]+/g, '-'))).catch(() => undefined)
  return typeof text === 'string' ? text : undefined
}
