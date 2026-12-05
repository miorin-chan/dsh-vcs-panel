import { execFileSync, spawn as spawnProcess } from 'node:child_process'
import { accessSync, constants, createReadStream, mkdirSync } from 'node:fs'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, join, resolve as resolvePath, sep } from 'node:path'

export const GIT_TEST_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
} as const

/** Keep fixture git commands independent of global/system git configuration. */
export function applyGitTestEnv(): NodeJS.ProcessEnv {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_TERMINAL_PROMPT = '0'
  return { ...process.env }
}

/** Run git during fixture setup and for read-only assertions. */
export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
}

/** Run git and keep raw bytes (needed for `-z` output). */
export function gitRaw(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' })
}

export interface InitRepoOptions {
  bare?: boolean
  objectFormat?: string
  userName?: string
  env?: NodeJS.ProcessEnv
}

/** Create one throwaway repository with a fixed identity. */
export function initRepo(path: string, options: InitRepoOptions = {}): void {
  const { bare = false, objectFormat, userName = 'Test User', env = process.env } = options
  mkdirSync(path, { recursive: true })
  const args = ['init', '-q', ...(bare ? ['--bare'] : []), '-b', 'main']
  if (objectFormat !== undefined) args.push(`--object-format=${objectFormat}`)
  git(path, args, env)
  if (bare) return
  git(path, ['config', 'user.email', 'test@example.com'], env)
  git(path, ['config', 'user.name', userName], env)
  git(path, ['config', 'commit.gpgsign', 'false'], env)
}

/** Canonicalize a path the way the local filesystem backend does. */
export async function canonicalize(path: string): Promise<string> {
  const absolute = resolvePath(path)
  let current = absolute
  const tail: string[] = []
  for (;;) {
    try {
      const base = await realpath(current)
      return tail.length === 0 ? base : join(base, ...tail)
    } catch (error: any) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) return absolute
      tail.unshift(basename(current))
      current = parent
    }
  }
}

export interface FakeFsOptions {
  symlinkAsDir?: boolean
}

/** A filesystem adapter matching the `ctx.fs` contract the handlers use. */
export function createFakeFs(options: FakeFsOptions = {}) {
  const { symlinkAsDir = false } = options
  const target = async (path: string) => {
    const canonical = await canonicalize(path)
    return { targetKey: canonical, displayPath: canonical }
  }

  return {
    resolve: (path: string) => target(path),
    processPath: (resolved: { displayPath: string }) => resolved.displayPath,
    contains: (parent: { targetKey: string }, child: { targetKey: string }) =>
      child.targetKey === parent.targetKey
      || child.targetKey.startsWith(parent.targetKey.endsWith(sep) ? parent.targetKey : `${parent.targetKey}${sep}`),
    stat: async (resolved: { targetKey: string }) => {
      try {
        const info = await stat(resolved.targetKey)
        return {
          version: 'fixture',
          type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
          size: info.size,
        }
      } catch (error: any) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
        throw error
      }
    },
    lstat: async (path: string, _options?: unknown, _signal?: AbortSignal) => {
      try {
        const info = await lstat(path)
        return {
          version: 'fixture',
          type: info.isFile()
            ? 'file'
            : info.isDirectory()
              ? 'directory'
              : info.isSymbolicLink()
                ? 'symlink'
                : 'other',
          size: info.size,
        }
      } catch (error: any) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
        throw error
      }
    },
    readBytes: async (resolved: { targetKey: string }, _signal?: AbortSignal, maxBytes?: number) => {
      const bytes = await readFile(resolved.targetKey)
      if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
        throw Object.assign(new Error('File too large'), { code: 'FS_TOO_LARGE' })
      }
      return new Uint8Array(bytes)
    },
    async *streamText(resolved: { targetKey: string }, signal?: AbortSignal) {
      const decoder = new TextDecoder('utf8', { fatal: true })
      const stream = createReadStream(resolved.targetKey, { signal })
      try {
        for await (const chunk of stream) yield decoder.decode(chunk as Buffer, { stream: true })
        yield decoder.decode()
      } catch (error) {
        if (error instanceof TypeError) throw Object.assign(error, { code: 'FS_NOT_TEXT' })
        throw error
      }
    },
    listDir: async (resolved: { targetKey: string }) => {
      const dirents = await readdir(resolved.targetKey, { withFileTypes: true })
      const entries = []
      for (const dirent of dirents) {
        entries.push({
          name: dirent.name,
          type: dirent.isDirectory() || (symlinkAsDir && dirent.isSymbolicLink()) ? 'directory' : 'file',
          target: await target(join(resolved.targetKey, dirent.name)),
        })
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      return entries
    },
  }
}

/** Find an executable on PATH, as the subprocess provider does. */
export function resolveOnPath(command: string): string {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory === '') continue
    const candidate = join(directory, command)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try the next directory.
    }
  }
  throw new Error(`${command} is not on PATH`)
}

/** A collector that keeps at most `maxBytes` and reports whether it cut. */
export function createCollector(maxBytes: number) {
  const chunks: Buffer[] = []
  let size = 0
  let lossy = false
  return {
    push(chunk: Buffer) {
      if (size >= maxBytes) {
        lossy = true
        return
      }
      const room = maxBytes - size
      const take = chunk.length <= room ? chunk : chunk.subarray(0, room)
      chunks.push(take)
      size += take.length
      if (take.length < chunk.length) lossy = true
    },
    readFrom(offset: number) {
      const buffer = Buffer.concat(chunks)
      const start = Math.min(Math.max(offset, 0), buffer.length)
      return { text: buffer.subarray(start).toString('utf8'), nextOffset: buffer.length, lossy }
    },
  }
}

export interface FakeSpawnSpec {
  argv: string[]
  cwd: string
  env?: Record<string, string>
  graceMs?: number
  signal?: AbortSignal
  stdio: {
    stdin?: 'ignore' | { data: string | Uint8Array } | null
    stdout: { maxBytes: number }
    stderr: { maxBytes: number }
  }
}

export interface FakeSubprocessOptions {
  rewriteArgv?: (argv: string[]) => string[]
  beforeSpawn?: (spec: FakeSpawnSpec) => unknown
  env?: NodeJS.ProcessEnv
  resolveExecutable?: (command: string) => Promise<string>
}

/** A subprocess adapter matching the `ctx.subprocess` contract. */
export function createFakeSubprocess(options: FakeSubprocessOptions = {}) {
  const { rewriteArgv, beforeSpawn, env: baseEnv, resolveExecutable } = options

  function startChild(spec: FakeSpawnSpec, stdout: ReturnType<typeof createCollector>, stderr: ReturnType<typeof createCollector>) {
    const [command, ...args] = rewriteArgv === undefined ? spec.argv : rewriteArgv(spec.argv)
    const child = spawnProcess(command, args, {
      cwd: spec.cwd,
      env: { ...process.env, ...baseEnv, ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.stdin.on('error', () => {})
    if (typeof spec.stdio.stdin === 'object' && spec.stdio.stdin !== null) {
      child.stdin.end(spec.stdio.stdin.data)
    } else {
      child.stdin.end()
    }

    let grace: ReturnType<typeof setTimeout> | undefined
    const terminate = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Already gone.
      }
      grace = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }, spec.graceMs ?? 200)
      grace.unref?.()
    }
    if (spec.signal !== undefined) {
      if (spec.signal.aborted) terminate()
      else spec.signal.addEventListener('abort', terminate, { once: true })
    }

    const done = new Promise<{ exitCode: number | null, signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (exitCode, signal) => {
        if (grace !== undefined) clearTimeout(grace)
        resolve({ exitCode, signal })
      })
    })
    return { child, done, terminate }
  }

  return {
    resolveExecutable: resolveExecutable ?? (async (command: string) => resolveOnPath(command)),
    spawn(spec: FakeSpawnSpec) {
      const stdout = createCollector(spec.stdio.stdout.maxBytes)
      const stderr = createCollector(spec.stdio.stderr.maxBytes)
      if (beforeSpawn === undefined) {
        const { child, done, terminate } = startChild(spec, stdout, stderr)
        return {
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          collected: { stdout, stderr },
          done,
          terminate,
          waitForExit: () => done.then(() => true, () => false),
        }
      }
      const gate = Promise.resolve(beforeSpawn(spec))
      let activeTerminate: (() => void) | undefined
      const done = gate.then(() => {
        const started = startChild(spec, stdout, stderr)
        activeTerminate = started.terminate
        return started.done
      })
      return {
        collected: { stdout, stderr },
        done,
        terminate: () => { activeTerminate?.() },
        waitForExit: () => done.then(() => true, () => false),
      }
    },
  }
}

/** Build one route URL with encoded query parameters. */
export function route(path: string, params: Record<string, string | string[]>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const item of value) query.append(key, item)
    else query.set(key, value)
  }
  return `${path}?${query}`
}

/** Call one handler and decode its JSON answer. */
export async function callJson(handler: (request: Request) => Promise<Response>, url: string) {
  const response = await handler(new Request(`http://127.0.0.1${url}`))
  return { status: response.status, body: await response.json(), headers: response.headers }
}

/** POST (or send another method to) one JSON route handler and decode its answer. */
export async function postJson(
  handler: (request: Request) => Promise<Response>,
  path: string,
  body: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json' },
  method = 'POST',
) {
  const response = await handler(new Request(`http://127.0.0.1${path}`, {
    method,
    headers,
    body: method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }))
  return { status: response.status, body: await response.json() }
}
