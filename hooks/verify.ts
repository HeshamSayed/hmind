// Auto-verify: when a turn claims completion without running anything, run the
// project's own test or build command and put the result in front of the model.
// Opt-in per project (`/hmind verify on`) or globally (`autoVerify`).
// Works on macOS, Linux and Windows: paths follow the project root's separator
// and commands are spelled for the platform.

import type { EngineInterface } from 'claude-code'

import { isWindowsPath, joinPath, pythonFor, wrapperFor } from './platform'

const PLACEHOLDER = /no test specified/i
/** Files that say a project is a Python one; a `tests` folder beside one of them means pytest. */
const PYTHON_MARKERS = ['pytest.ini', 'conftest.py', 'pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini', 'requirements.txt', 'Pipfile']

/** The three file-system reads detection needs; the engine's `$.fs` in a session, a fake in tests. */
export type VerifyFs = {
  exists: (path: string) => Promise<boolean>
  read: (path: string) => Promise<string>
  list: (path: string) => Promise<readonly { name: string }[]>
}

async function has(fs: VerifyFs, root: string, name: string): Promise<boolean> {
  return fs.exists(joinPath(root, name)).catch(() => false)
}

async function anyNamed(fs: VerifyFs, root: string, test: (name: string) => boolean): Promise<boolean> {
  const entries = await fs.list(root).catch(() => [])
  return entries.some(e => test(e.name))
}

/** The command that verifies this project, from its manifests; undefined when none is recognised. */
export async function detectWith(fs: VerifyFs, root: string): Promise<string | undefined> {
  const win = isWindowsPath(root)

  if (await has(fs, root, 'package.json')) {
    try {
      const pkg = JSON.parse(await fs.read(joinPath(root, 'package.json'))) as { scripts?: Record<string, string> }
      const scripts = pkg.scripts ?? {}
      const pm = (await has(fs, root, 'pnpm-lock.yaml')) ? 'pnpm' : (await has(fs, root, 'yarn.lock')) ? 'yarn' : (await has(fs, root, 'bun.lockb')) || (await has(fs, root, 'bun.lock')) ? 'bun' : 'npm'
      if (scripts.test && !PLACEHOLDER.test(scripts.test)) return `${pm} test`
      if (scripts.typecheck) return `${pm} run typecheck`
      if (scripts.build) return `${pm} run build`
    } catch {
      /* unreadable manifest: try the others */
    }
  }
  // A manifest names the toolchain; a bare `tests` folder does not (Rust, Go and PHP projects have one too).
  if (await has(fs, root, 'Cargo.toml')) return 'cargo test -q'
  if (await has(fs, root, 'go.mod')) return 'go test ./...'
  if (await has(fs, root, 'pubspec.yaml')) return 'flutter test'
  if (await has(fs, root, 'mix.exs')) return 'mix test'
  if ((await has(fs, root, 'build.gradle')) || (await has(fs, root, 'build.gradle.kts'))) {
    const wrapped = (await has(fs, root, 'gradlew')) || (await has(fs, root, 'gradlew.bat'))
    return `${wrapped ? wrapperFor(win, 'gradlew', 'gradlew.bat') : 'gradle'} test -q`
  }
  if (await has(fs, root, 'pom.xml')) {
    const wrapped = (await has(fs, root, 'mvnw')) || (await has(fs, root, 'mvnw.cmd'))
    return `${wrapped ? wrapperFor(win, 'mvnw', 'mvnw.cmd') : 'mvn'} -q test`
  }
  let python = false
  for (const marker of PYTHON_MARKERS) python ||= await has(fs, root, marker)
  if (python && ((await has(fs, root, 'pytest.ini')) || (await has(fs, root, 'conftest.py')) || (await has(fs, root, 'tests')) || (await has(fs, root, 'test')))) {
    return `${pythonFor(win)} -m pytest -q -x --no-header -p no:cacheprovider`
  }
  if (await anyNamed(fs, root, n => /\.(sln|csproj|fsproj)$/i.test(n))) return 'dotnet test'
  if (await has(fs, root, 'Makefile')) {
    const mk = await fs.read(joinPath(root, 'Makefile')).catch(() => '')
    if (/^test:/m.test(mk)) return 'make test'
    if (/^check:/m.test(mk)) return 'make check'
  }
  if ((await has(fs, root, 'Gemfile')) && (await has(fs, root, 'spec'))) return 'bundle exec rspec'
  if (await has(fs, root, 'composer.json')) {
    if ((await has(fs, root, 'phpunit.xml')) || (await has(fs, root, 'phpunit.xml.dist'))) return win ? 'vendor\\bin\\phpunit' : 'vendor/bin/phpunit'
  }
  return undefined
}

/** `detectWith` over the session's own file system. */
export function detectVerifyCommand($: EngineInterface, root: string): Promise<string | undefined> {
  return detectWith({ exists: p => $.fs.exists(p), read: p => $.fs.read(p), list: p => $.fs.list(p) }, root)
}

export type VerifyResult = { ok: boolean; text: string; denied?: string }

/** A test runner that watches when it thinks a person is there runs once under CI. */
const JS_RUNNER = /^(npm|pnpm|yarn|bun)\s/

/** Run the command through the session's own Bash tool (permissions and hooks included). */
export async function runVerify($: EngineInterface, command: string): Promise<VerifyResult> {
  const ran = await $.tool.call({ tool: 'Bash', command: JS_RUNNER.test(command) ? `CI=1 ${command}` : command, timeout: 300000, description: 'Hmind verification run' })
  if (ran.deny !== undefined) return { ok: false, text: '', denied: ran.deny }
  if (typeof ran.text === 'string') return { ok: ran.isError === undefined, text: ran.text }
  // A hook above (Hmind's own trim among them) answered with a record of its own: read the streams, not the record's JSON.
  const rec = ran.result as { stdout?: unknown; stderr?: unknown } | undefined
  const streams = [rec?.stdout, rec?.stderr].filter((x): x is string => typeof x === 'string' && x.trim() !== '').join('\n')
  return { ok: ran.isError === undefined, text: streams || JSON.stringify(ran.result ?? '').slice(0, 20000) }
}
