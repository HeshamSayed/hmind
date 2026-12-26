// Platform helpers. The hooks module has no Node, so the platform is read off
// the session's paths: a drive letter or backslashes mean Windows.

export const isWindowsPath = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p) || (p.includes('\\') && !p.includes('/'))

/** Join a root and a relative name with the root's own separator. */
export function joinPath(root: string, name: string): string {
  const sep = isWindowsPath(root) ? '\\' : '/'
  const base = root.replace(/[\\/]+$/, '')
  return `${base}${sep}${name.replace(/^[\\/]+/, '')}`
}

/**
 * A stored timestamp (ISO, so UTC) as the person's own clock shows it: `2026-12-26 13:42`, with the seconds when asked.
 * What cannot be read as a time comes back as it was written.
 */
export function localTime(iso: string, seconds = false): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, seconds ? 19 : 16).replace('T', ' ')
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}${seconds ? `:${two(d.getSeconds())}` : ''}`
}

/** The interpreter spelling that exists on this platform. */
export const pythonFor = (isWin: boolean): string => (isWin ? 'python' : 'python3')

/** A project-local wrapper script, spelled for the platform. */
export const wrapperFor = (isWin: boolean, unixName: string, winName: string): string => (isWin ? winName : `./${unixName}`)
