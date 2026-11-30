import test, { after } from 'node:test'
import type { TestContext } from 'node:test'

import assert from 'node:assert/strict'
import { execFileSync, spawn as spawnProcess } from 'node:child_process'
import {
  accessSync,
  constants,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, basename, resolve as resolvePath, sep } from 'node:path'
import { tmpdir } from 'node:os'

import { apply, createHandlers, createTurnTracker, normalizeConfig } from '../index.js'
import { OVERVIEW_GRAPH_MAX } from '../lib/overview.js'
import { createFetchSchedule } from '../lib/fetch-schedule.js'
import { GitBackend } from '../lib/vcs/git.js'
import { parseGitWorktrees } from '../lib/worktrees.js'

// Keep the fixtures independent of the user's global git configuration.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_TERMINAL_PROMPT = '0'

const GIT_ENV = { ...process.env }

/** Whether this host can build and read a Jujutsu fixture. */
const HAS_JJ = (() => {
  try {
    execFileSync('jj', ['--version'], { encoding: 'utf8', env: { ...process.env, JJ_CONFIG: '/dev/null' } })
    return true
  } catch {
    return false
  }
})()

// Keep Jujutsu fixtures and the Host's jj commands independent of the user's
// config, and create a fixed identity so signed-commit settings do not apply.
process.env.JJ_CONFIG = '/dev/null'
process.env.JJ_USER = 'Test User'
process.env.JJ_EMAIL = 'test@example.com'

const JJ_ENV = { ...process.env }

/**
 * Run jj during fixture setup and for read-only assertions.
 * @param {string} cwd - working directory.
 * @param {string[]} args - jj arguments.
 * @returns {string} trimmed stdout.
 */
function jj(cwd, args) {
  return execFileSync('jj', args, { cwd, env: JJ_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/**
 * Run git during fixture setup and for read-only assertions.
 * @param {string} cwd - working directory.
 * @param {string[]} args - git arguments.
 * @returns {string} trimmed stdout.
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

/**
 * Run git and keep raw bytes (needed for `-z` output).
 * @param {string} cwd - working directory.
 * @param {string[]} args - git arguments.
 * @returns {string} raw stdout.
 */
function gitRaw(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' })
}

/**
 * Create one throwaway repository with a fixed identity.
 * @param {string} path - directory to create.
 * @returns {void}
 */
function initRepo(path) {
  mkdirSync(path, { recursive: true })
  git(path, ['init', '-q', '-b', 'main'])
  git(path, ['config', 'user.email', 'test@example.com'])
  git(path, ['config', 'user.name', 'Test User'])
  git(path, ['config', 'commit.gpgsign', 'false'])
}

/**
 * Build the shared fixture: one repository with two commits and a rich working
 * tree, one nested repository, one repository under node_modules, one unborn
 * repository, and one plain directory.
 * @returns {object} the fixture paths and commit ids.
 */
function buildFixture() {
  const scratch = mkdtempSync(join(tmpdir(), 'vcs-panel-'))
  const main = join(scratch, 'main')
  initRepo(main)

  writeFileSync(join(main, '.gitignore'), 'nested/\nnode_modules/\n*.ignored\n')
  writeFileSync(join(main, 'tracked.txt'), 'one\ntwo\n')
  writeFileSync(join(main, 'to-rename.txt'), 'r\n')
  writeFileSync(join(main, 'to-delete.txt'), 'd\n')
  writeFileSync(join(main, 'image.bin'), Buffer.from([0, 1, 2]))
  writeFileSync(join(main, 'untouched.txt'), 'u\n')
  git(main, ['add', '-A'])
  git(main, ['commit', '-qm', 'initial commit'])
  const rootSha = git(main, ['rev-parse', 'HEAD'])

  writeFileSync(join(main, 'tracked.txt'), 'one\ntwo\nthree\n')
  git(main, ['mv', 'to-rename.txt', 'renamed.txt'])
  git(main, ['rm', '-q', 'to-delete.txt'])
  writeFileSync(join(main, 'added.txt'), 'added\n')
  writeFileSync(join(main, 'both.txt'), 'both\n')
  git(main, ['add', '-A'])
  git(main, ['commit', '-qm', 'second commit'])
  const headSha = git(main, ['rev-parse', 'HEAD'])

  const nested = join(main, 'nested')
  initRepo(nested)
  writeFileSync(join(nested, 'nested.txt'), 'nested\n')
  git(nested, ['add', '-A'])
  git(nested, ['commit', '-qm', 'nested commit'])

  const inner = join(main, 'node_modules', 'inner')
  initRepo(inner)
  writeFileSync(join(inner, 'inner.txt'), 'inner\n')
  git(inner, ['add', '-A'])
  git(inner, ['commit', '-qm', 'inner commit'])

  const secret = join(scratch, 'secret')
  mkdirSync(secret)
  writeFileSync(join(secret, 'secret.txt'), 'top secret\n')
  symlinkSync('../secret', join(main, 'leak'))

  writeFileSync(join(main, 'tracked.txt'), 'one\nTWO\nthree\n')
  writeFileSync(join(main, 'both.txt'), 'both\nstaged\n')
  git(main, ['add', 'both.txt'])
  writeFileSync(join(main, 'both.txt'), 'both\nstaged\nworktree\n')
  writeFileSync(join(main, 'staged.txt'), 'staged\n')
  git(main, ['add', 'staged.txt'])
  git(main, ['mv', 'untouched.txt', 'moved.txt'])
  writeFileSync(join(main, 'image.bin'), Buffer.from([9, 9, 0, 9]))

  const untracked = join(main, 'scratch')
  mkdirSync(join(untracked, 'deep'), { recursive: true })
  writeFileSync(join(untracked, 'notes.md'), '# notes\n')
  writeFileSync(join(untracked, 'deep', 'file.txt'), 'deep\n')
  writeFileSync(join(untracked, 'skip.ignored'), 'skip\n')
  writeFileSync(join(untracked, 'blob.bin'), Buffer.from([1, 2, 0]))
  writeFileSync(
    join(untracked, 'large.txt'),
    Array.from({ length: 5001 }, (_, index) => `line ${index}`).join('\n') + '\n',
  )
  writeFileSync(join(untracked, 'huge.txt'), 'a'.repeat(2 * 1024 * 1024 + 1))

  const unborn = join(scratch, 'unborn')
  initRepo(unborn)
  writeFileSync(join(unborn, 'first.txt'), 'first\n')

  const plain = join(scratch, 'plain')
  mkdirSync(plain)

  // A separate repository whose HEAD is a real merge, so commit detail can be
  // checked against the first parent rather than an empty file list.
  const merge = join(scratch, 'merge')
  initRepo(merge)
  writeFileSync(join(merge, 'base.txt'), 'base\n')
  git(merge, ['add', '-A'])
  git(merge, ['commit', '-qm', 'base'])
  git(merge, ['checkout', '-qb', 'side'])
  writeFileSync(join(merge, 'side.txt'), 'side\n')
  git(merge, ['add', '-A'])
  git(merge, ['commit', '-qm', 'side'])
  git(merge, ['checkout', '-q', 'main'])
  writeFileSync(join(merge, 'main.txt'), 'main\n')
  git(merge, ['add', '-A'])
  git(merge, ['commit', '-qm', 'main'])
  git(merge, ['merge', '-q', '--no-ff', 'side', '-m', 'merge side'])
  const mergeSha = git(merge, ['rev-parse', 'HEAD'])
  const mergeFirstParent = git(merge, ['rev-parse', 'HEAD^1'])
  const mergeSecondParent = git(merge, ['rev-parse', 'HEAD^2'])

  // A colocated Jujutsu repository: @ is a working-copy commit with changes,
  // its parent is an ordinary commit with `main`, and @ carries `feature`.
  let jjRepo = null
  let jjParentSha = null
  let jjHeadSha = null
  if (HAS_JJ) {
    jjRepo = join(scratch, 'jj')
    mkdirSync(jjRepo)
    jj(jjRepo, ['git', 'init'])
    writeFileSync(join(jjRepo, 'tracked.txt'), 'one\ntwo\n')
    writeFileSync(join(jjRepo, 'to-rename.txt'), 'r\n')
    writeFileSync(join(jjRepo, 'to-delete.txt'), 'd\n')
    writeFileSync(join(jjRepo, 'image.bin'), Buffer.from([0, 1, 2]))
    jj(jjRepo, ['describe', '-m', 'initial commit'])
    jj(jjRepo, ['bookmark', 'create', 'main', '-r', '@'])
    jjParentSha = jj(jjRepo, ['log', '-r', '@', '--no-graph', '-T', 'commit_id'])

    jj(jjRepo, ['new', '-m', 'second commit'])
    writeFileSync(join(jjRepo, 'tracked.txt'), 'one\ntwo\nthree\n')
    renameSync(join(jjRepo, 'to-rename.txt'), join(jjRepo, 'renamed.txt'))
    rmSync(join(jjRepo, 'to-delete.txt'))
    writeFileSync(join(jjRepo, 'added.txt'), 'added\n')
    writeFileSync(join(jjRepo, 'image.bin'), Buffer.from([9, 9, 0, 9]))
    jj(jjRepo, ['bookmark', 'create', 'feature', '-r', '@'])
    jj(jjRepo, ['status'])
    jjHeadSha = jj(jjRepo, ['log', '-r', '@', '--no-graph', '-T', 'commit_id'])
  }

  return {
    scratch,
    main,
    nested,
    unborn,
    plain,
    merge,
    jj: jjRepo,
    rootSha,
    headSha,
    mergeSha,
    mergeFirstParent,
    mergeSecondParent,
    jjParentSha,
    jjHeadSha,
  }
}

const fixture = buildFixture()
const mainPath = realpathSync(fixture.main)
const nestedPath = realpathSync(fixture.nested)
const unbornPath = realpathSync(fixture.unborn)
const plainPath = realpathSync(fixture.plain)
const mergePath = realpathSync(fixture.merge)
const jjPath = fixture.jj === null ? null : realpathSync(fixture.jj)
const HAS_JJ_WORKSPACE_ROOTS = HAS_JJ && (() => {
  try {
    return jj(jjPath, ['--ignore-working-copy', 'workspace', 'list', '-T', 'if(current_workspace, root)']) === jjPath
  } catch {
    return false
  }
})()

after(() => {
  rmSync(fixture.scratch, { recursive: true, force: true })
})

/** Canonicalize a path the way the local filesystem backend does. */
async function canonicalize(path) {
  const absolute = resolvePath(path)
  let current = absolute
  const tail = []
  for (;;) {
    try {
      const base = await realpath(current)
      return tail.length === 0 ? base : join(base, ...tail)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) return absolute
      tail.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * A filesystem adapter matching the `ctx.fs` contract the handlers use:
 * resolve/processPath/contains/stat/lstat/readBytes/streamText/listDir.
 * @returns {object} the adapter.
 */
function createFakeFs() {
  const target = async path => {
    const canonical = await canonicalize(path)
    return { targetKey: canonical, displayPath: canonical }
  }

  return {
    resolve: path => target(path),
    processPath: resolved => resolved.displayPath,
    contains: (parent, child) =>
      child.targetKey === parent.targetKey
      || child.targetKey.startsWith(parent.targetKey.endsWith(sep) ? parent.targetKey : `${parent.targetKey}${sep}`),
    stat: async resolved => {
      try {
        const info = await stat(resolved.targetKey)
        return {
          version: 'fixture',
          type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
          size: info.size,
        }
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
        throw error
      }
    },
    lstat: async (path, _options, _signal) => {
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
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
        throw error
      }
    },
    readBytes: async (resolved, _signal, maxBytes) => {
      const bytes = await readFile(resolved.targetKey)
      if (bytes.byteLength > maxBytes) {
        const error = new Error('File too large')
        error.code = 'FS_TOO_LARGE'
        throw error
      }
      return new Uint8Array(bytes)
    },
    async *streamText(resolved, signal) {
      const decoder = new TextDecoder('utf8', { fatal: true })
      const stream = createReadStream(resolved.targetKey, { signal })
      try {
        for await (const chunk of stream) yield decoder.decode(chunk, { stream: true })
        yield decoder.decode()
      } catch (error) {
        if (error instanceof TypeError) throw Object.assign(error, { code: 'FS_NOT_TEXT' })
        throw error
      }
    },
    listDir: async resolved => {
      const dirents = await readdir(resolved.targetKey, { withFileTypes: true })
      const entries = []
      for (const dirent of dirents) {
        entries.push({
          name: dirent.name,
          type: dirent.isDirectory() ? 'directory' : 'file',
          target: await target(join(resolved.targetKey, dirent.name)),
        })
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      return entries
    },
  }
}

/** Find an executable on PATH, as the subprocess provider does. */
function resolveOnPath(command) {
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
function createCollector(maxBytes) {
  const chunks = []
  let size = 0
  let lossy = false
  return {
    push(chunk) {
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
    readFrom(offset) {
      const buffer = Buffer.concat(chunks)
      const start = Math.min(Math.max(offset, 0), buffer.length)
      return { text: buffer.subarray(start).toString('utf8'), nextOffset: buffer.length, lossy }
    },
  }
}

/**
 * A subprocess adapter matching the `ctx.subprocess` contract: fixed argv,
 * collected streams, a deadline signal, and a terminating grace period.
 * @returns {object} the adapter.
 */
function createFakeSubprocess() {
  return {
    resolveExecutable: async command => resolveOnPath(command),
    spawn(spec) {
      const [command, ...args] = spec.argv
      const child = spawnProcess(command, args, {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stdout = createCollector(spec.stdio.stdout.maxBytes)
      const stderr = createCollector(spec.stdio.stderr.maxBytes)
      child.stdout.on('data', chunk => stdout.push(chunk))
      child.stderr.on('data', chunk => stderr.push(chunk))
      child.stdin.on('error', () => {})
      if (typeof spec.stdio.stdin === 'object' && spec.stdio.stdin !== null) {
        child.stdin.end(spec.stdio.stdin.data)
      } else {
        child.stdin.end()
      }

      let grace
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
        }, spec.graceMs)
        grace.unref?.()
      }
      if (spec.signal !== undefined) {
        if (spec.signal.aborted) terminate()
        else spec.signal.addEventListener('abort', terminate, { once: true })
      }

      const done = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (exitCode, signal) => {
          if (grace !== undefined) clearTimeout(grace)
          resolve({ exitCode, signal })
        })
      })

      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        collected: { stdout, stderr },
        done,
        terminate,
        waitForExit: () => done.then(() => true, () => false),
      }
    },
  }
}

const fakeFs = createFakeFs()
const fakeSubprocess = createFakeSubprocess()

const sessions = new Map([
  ['s-main', { header: { cwd: fixture.main } }],
  ['s-unborn', { header: { cwd: fixture.unborn } }],
  ['s-plain', { header: { cwd: fixture.plain } }],
  ['s-merge', { header: { cwd: fixture.merge } }],
  ['s-nocwd', { header: {} }],
])
if (fixture.jj !== null) sessions.set('s-jj', { header: { cwd: fixture.jj } })

/** A host context the handlers accept. */
function createHost(overrides = {}) {
  return {
    sessions: { get: id => sessions.get(id), list: () => [...sessions.values()] },
    fs: fakeFs,
    subprocess: fakeSubprocess,
    ...overrides,
  }
}

const handlers = createHandlers(createHost())

/** Build one route URL with encoded query parameters. */
function route(path, params) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const item of value) query.append(key, item)
    else query.set(key, value)
  }
  return `${path}?${query}`
}

/** Call one handler and decode its JSON answer. */
async function call(handler, url) {
  const response = await handler(new Request(`http://127.0.0.1${url}`))
  return { status: response.status, body: await response.json(), headers: response.headers }
}

test('repositories lists the enclosing repository and one-level children only', async () => {
  const { status, body } = await call(
    handlers.repositories,
    route('/api/vcs.repositories', { sessionId: 's-main' }),
  )
  assert.equal(status, 200)
  assert.equal(body.cwd, mainPath)
  assert.equal(body.truncated, false)
  assert.deepEqual(
    body.repositories.map(repo => [basename(repo.path), repo.enclosing]),
    [['main', true], ['nested', false]],
  )
  assert.equal(body.repositories[0].path, mainPath)
  assert.equal(body.repositories[1].path, nestedPath)
  assert.equal(body.repositories[0].vcs, 'git')
  assert.equal(body.repositories[0].capabilities.workingCopy, 'row')
  assert.equal(body.repositories[0].capabilities.branchOps, true)
  assert.equal(body.repositories[0].capabilities.tagOps, true)
  assert.equal(body.repositories[0].capabilities.commitOps, true)
  assert.equal(body.repositories[0].capabilities.stashOps, true)
  assert.deepEqual(body.repositories[0].capabilities.ranges.map(range => range.value), ['all', 'HEAD'])
  assert.equal(body.repositories[0].capabilities.defaultRange, 'all')
})

test('repositories is empty rather than an error when the cwd is not in a repository', async () => {
  const { status, body } = await call(
    handlers.repositories,
    route('/api/vcs.repositories', { sessionId: 's-plain' }),
  )
  assert.equal(status, 200)
  assert.deepEqual(body.repositories, [])
  assert.equal(body.cwd, plainPath)
  assert.equal(body.truncated, false)
})

const REPOSITORY_CONFIG_ROUTE = '/api/vcs.repository-config'
const REPOSITORY_PREVIEW_ROUTE = '/api/vcs.repository-preview'
const WATCH_ROUTE = '/api/vcs.watch'

/** Consume frames from the registered watch route while retaining a pending read across assertions. */
async function watchStream(t, handler, params) {
  const controller = new AbortController()
  t.after(() => controller.abort())
  const response = await handler(new Request(`http://127.0.0.1${route(WATCH_ROUTE, params)}`, { signal: controller.signal }))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^text\/event-stream/u)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending
  async function next(timeout = 4_000) {
    pending ??= reader.read()
    let timer
    try {
      const result = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout) })])
      if (result === null) return null
      pending = undefined
      if (result.done) return { event: 'closed' }
      const [, event, data] = /^event: (\w+)\ndata: (.*)\n\n$/u.exec(decoder.decode(result.value))
      return { event, data: JSON.parse(data) }
    } finally {
      clearTimeout(timer)
    }
  }
  assert.deepEqual(await next(), { event: 'ready', data: {} })
  return {
    next,
    abort: () => controller.abort(),
    cancel: () => reader.cancel(),
    async domain(domain) {
      let frame
      do {
        frame = await next()
        assert.equal(frame?.event, 'invalidate', `expected an invalidation for ${domain}`)
      } while (!frame.data.domains.includes(domain))
      return frame.data
    },
  }
}

function watchingHost(session, overrides) {
  const routes = new Map()
  const listeners = new Map()
  const cleanups = []
  apply(createHost({
    sessions: { get: id => id === session.id ? session : undefined },
    effect(register) { cleanups.push(register()) },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event).delete(listener)
    },
    connection: { fetch: { register(route) { routes.set(route.path, route.fetch); return () => routes.delete(route.path) } } },
    ...overrides,
  }))
  return {
    routes,
    dispose() { for (const off of cleanups.reverse()) off() },
    event(type, data, seq) {
      for (const listener of listeners.get('session/event') ?? []) listener(session, { type, data, seq })
    },
  }
}

function watchFixture(t, vcs = 'git', overrides) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-watch-')))
  const root = join(scratch, 'root')
  mkdirSync(root)
  if (vcs === 'git') {
    initRepo(root)
    writeFileSync(join(root, '.gitignore'), '*.ignored\n')
    mkdirSync(join(root, 'folder'))
    writeFileSync(join(root, 'folder', 'file.txt'), 'original\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-qm', 'initial'])
  } else if (vcs === 'jj') {
    jj(root, ['git', 'init'])
  }
  const sessionId = 'watch-session'
  const host = watchingHost({ id: sessionId, header: { cwd: root } }, overrides)
  t.after(() => {
    host.dispose()
    rmSync(scratch, { recursive: true, force: true })
  })
  return { ...host, scratch, root, params: { sessionId, repo: root }, handler: host.routes.get(WATCH_ROUTE) }
}

test('watch validates targets and streams selected Git worktree and shared metadata changes', { timeout: 16_000 }, async t => {
  const { handler, params, root, scratch } = watchFixture(t)
  const linked = join(scratch, 'linked')
  git(root, ['worktree', 'add', '-qb', 'alternate', linked])
  git(root, ['remote', 'add', 'upstream', scratch])
  git(root, ['config', 'branch.alternate.remote', 'upstream'])
  git(root, ['config', 'branch.alternate.merge', 'refs/heads/alternate'])
  for (const [input, code] of [
    [{ ...params, sessionId: 'other' }, 'no-session'],
    [{ ...params, repo: scratch }, 'not-a-repo'],
    [{ ...params, worktree: [linked, linked] }, 'bad-request'],
    [{ ...params, worktree: scratch }, 'not-a-repo'],
    [{ sessionId: params.sessionId, worktree: [linked] }, 'bad-request'],
  ]) assert.equal((await call(handler, route(WATCH_ROUTE, input))).body.error.code, code)

  const stream = await watchStream(t, handler, { ...params, worktree: [linked] })
  writeFileSync(join(root, 'folder', 'file.txt'), 'unselected\n')
  writeFileSync(join(linked, 'skip.ignored'), 'ignored\n')
  writeFileSync(join(linked, '.watchman-cookie-noise'), '')
  writeFileSync(join(root, '.git', 'refs', 'heads', 'noise.lock'), '')
  writeFileSync(join(root, '.git', 'refs', 'heads', '.watchman-cookie-noise'), '')
  writeFileSync(join(root, '.git', 'index.lock'), '')
  assert.equal(await stream.next(500), null)
  rmSync(join(root, '.git', 'index.lock'))

  writeFileSync(join(linked, 'folder', 'file.txt'), 'linked save\n')
  assert.deepEqual((await stream.domain('working')).domains, ['working'])
  git(linked, ['add', 'folder/file.txt'])
  assert.deepEqual((await stream.domain('working')).domains, ['working'])

  git(root, ['update-ref', 'refs/remotes/upstream/alternate', 'HEAD'])
  const loose = await stream.domain('history')
  assert.ok(loose.domains.includes('working'), 'a loose upstream tracking ref invalidates ahead/behind')
  git(root, ['pack-refs', '--all'])
  const packed = await stream.domain('history')
  assert.ok(packed.domains.includes('working'), 'packed refs also invalidate ahead/behind')

  git(root, ['worktree', 'add', '-qb', 'added-worktree', join(scratch, 'added-worktree')])
  await stream.domain('repositories')
  // A stream must retain its browser Request (Node's abort relay is weak).
  // Exercise the GC case deterministically with node --expose-gc --test.
  globalThis.gc?.()
  stream.abort()
  let frame
  do { frame = await stream.next() } while (frame?.event === 'invalidate')
  assert.equal(frame?.event, 'closed')
})

test('watch refreshes Git status and history when a reftable changes', async t => {
  const { handler, params, root } = watchFixture(t, 'plain')
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', '--ref-format=reftable'], { cwd: root, env: GIT_ENV, stdio: 'pipe' })
  } catch {
    t.skip('Git does not support reftable repositories')
    return
  }
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Test User'])
  git(root, ['commit', '--allow-empty', '-qm', 'initial'])
  git(root, ['remote', 'add', 'origin', root])
  git(root, ['config', 'branch.main.remote', 'origin'])
  git(root, ['config', 'branch.main.merge', 'refs/heads/main'])
  const stream = await watchStream(t, handler, params)
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  const { domains } = await stream.domain('history')
  assert.ok(domains.includes('working'))
})

test('watch holds write notifications behind the route lock and preserves uncovered domains', { timeout: 12_000 }, async t => {
  let release
  let started
  const entered = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { handler, params, root, routes } = watchFixture(t, 'git', {
    subprocess: {
      ...fakeSubprocess,
      spawn(spec) {
        const handle = fakeSubprocess.spawn(spec)
        if (!spec.argv.includes('switch')) return handle
        started()
        return { ...handle, done: Promise.all([handle.done, gate]).then(([outcome]) => outcome) }
      },
    },
  })
  const [owner, other] = await Promise.all([
    watchStream(t, handler, { ...params, client: 'panel-owner' }),
    watchStream(t, handler, { ...params, client: 'panel-other' }),
  ])
  function switchTo(branch) {
    return routes.get('/api/vcs.switch')(new Request('http://127.0.0.1/api/vcs.switch', {
      method: 'POST', body: JSON.stringify({ ...params, branch }),
      headers: { 'content-type': 'application/json', 'X-VCS-Client': 'panel-owner' },
    }))
  }
  assert.equal((await switchTo('main')).status, 200)
  assert.deepEqual(await owner.domain('history'), { domains: ['working', 'history'], origin: 'panel-owner' })
  assert.deepEqual(await other.domain('history'), { domains: ['working', 'history'] })

  git(root, ['branch', 'alternate'])
  await Promise.all([owner.domain('history'), other.domain('history')])
  const write = switchTo('alternate')
  await entered
  writeFileSync(join(root, 'folder', 'file.txt'), 'external save during the panel write\n')
  mkdirSync(join(root, '.dsh')) // An unrelated discovery invalidation must still reach the writer.
  assert.equal(await owner.next(450), null)
  release()
  assert.equal((await write).status, 200)
  for (const stream of [owner, other]) {
    const result = await stream.domain('history')
    assert.ok(result.domains.includes('working'))
    assert.ok(result.domains.includes('repositories'))
    assert.equal(result.origin, undefined)
    assert.equal(await stream.next(250), null)
  }
})

test('Git status shares one subprocess across requests and lets a caller abort independently', { timeout: 8_000 }, async t => {
  let release
  let entered
  let started = 0
  let aborted = 0
  const firstStart = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { params, routes } = watchFixture(t, 'git', {
    subprocess: {
      ...fakeSubprocess,
      spawn(spec) {
        const handle = fakeSubprocess.spawn(spec)
        if (!spec.argv.includes('status')) return handle
        started += 1
        entered()
        spec.signal?.addEventListener('abort', () => { aborted += 1 }, { once: true })
        return { ...handle, done: Promise.all([handle.done, gate]).then(([outcome]) => outcome) }
      },
    },
  })
  const handler = routes.get('/api/vcs.status')
  const status = signal => handler(new Request(`http://127.0.0.1${route('/api/vcs.status', params)}`, { signal }))
  const first = new AbortController()
  const original = status(first.signal)
  await firstStart
  const next = status()
  await new Promise(resolve => setTimeout(resolve, 125))
  assert.equal(started, 1)
  first.abort()
  await assert.rejects(original, { name: 'AbortError' })
  assert.equal(aborted, 0)
  release()
  assert.equal((await next).status, 200)
  assert.equal((await status()).status, 200)
  assert.equal(started, 2)
})

test('a working invalidation queues a fresh Git status behind the older read', { timeout: 8_000 }, async t => {
  let release
  let firstStatus
  let statusReads = 0
  const scanned = new Promise(resolve => { firstStatus = resolve })
  const gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { handler: watch, params, root, routes } = watchFixture(t, 'git', {
    subprocess: {
      ...fakeSubprocess,
      spawn(spec) {
        const handle = fakeSubprocess.spawn(spec)
        if (!spec.argv.includes('status') || ++statusReads > 1) return handle
        return {
          ...handle,
          done: handle.done.then(async outcome => { firstStatus(); await gate; return outcome }),
        }
      },
    },
  })
  const stream = await watchStream(t, watch, params)
  const status = () => call(routes.get('/api/vcs.status'), route('/api/vcs.status', params))
  const original = status()
  await scanned
  writeFileSync(join(root, 'folder', 'file.txt'), 'external save after first scan\n')
  await stream.domain('working')
  const fresh = status()
  await new Promise(resolve => setTimeout(resolve, 125))
  assert.equal(statusReads, 1)
  release()
  assert.equal((await original).body.total, 0)
  assert.equal((await fresh).body.total, 1)
  assert.equal(statusReads, 2)
})

test('watch with no repository streams repository discovery and handles reader cancellation', async t => {
  const { handler, params, root } = watchFixture(t, 'plain')
  const stream = await watchStream(t, handler, { sessionId: params.sessionId })
  initRepo(root)
  assert.deepEqual(await stream.domain('repositories'), { domains: ['repositories'] })
  await stream.cancel()
  assert.equal((await stream.next()).event, 'closed')
})

test('watch invalidates aggregate history once when a changed Agent turn ends', async t => {
  const { handler, params, event } = watchFixture(t)
  const stream = await watchStream(t, handler, params)
  event('tool/call', { turn: 1, name: 'edit', callId: 'other-repo', arguments: '{"path":"../other/file.txt"}' })
  event('tool/result', { turn: 1, message: { source: { callId: 'other-repo' } } })
  assert.equal(await stream.next(250), null, 'the unselected repository does not invalidate the current working tree')
  event('turn/end', { turn: 1 })
  assert.deepEqual(await stream.domain('activity'), { domains: ['activity'] })
  event('turn/end', { turn: 1 })
  event('turn/end', { turn: 2 })
  assert.equal(await stream.next(250), null, 'duplicate or unchanged ends do not announce another refresh')
})

test('watch observes external Jujutsu operation heads and snapshots a hidden changed turn once across streams', { skip: !HAS_JJ, timeout: 12_000 }, async t => {
  let snapshots = 0
  const summaries = new Map()
  const { handler, params, event, root, routes } = watchFixture(t, 'jj', {
    workspaceChanges: { summary: (_sessionId, seq) => summaries.get(seq) },
    subprocess: {
      ...fakeSubprocess,
      spawn(spec) {
        if (spec.argv.some(arg => arg.includes('commit_id')) && !spec.argv.includes('--ignore-working-copy')) snapshots += 1
        return fakeSubprocess.spawn(spec)
      },
    },
  })
  const active = await watchStream(t, handler, params)
  jj(root, ['describe', '-m', 'external description'])
  await active.domain('history')
  assert.equal(snapshots, 0)

  event('tool/call', { turn: 1, name: 'read', callId: 'r' })
  event('tool/result', { turn: 1, message: { source: { callId: 'r' } } })
  event('tool/call', { turn: 1, name: 'edit', callId: 'error' })
  event('tool/result', { turn: 1, message: { isError: true, source: { callId: 'error' } } })
  event('turn/end', { turn: 1 })
  assert.equal(await active.next(400), null)
  await active.cancel()

  const before = recordedJjHead(root)
  writeFileSync(join(root, 'written.txt'), 'changed by a tool\n')
  event('turn/end', { turn: 2 })
  event('workspace/changes', { turn: 2 }, 11)
  summaries.set(11, { cwd: root, total: 1, files: [{ path: 'written.txt' }] })
  assert.equal(recordedJjHead(root), before, 'a hidden stream defers the changed turn')

  const [first, second] = await Promise.all([watchStream(t, handler, params), watchStream(t, handler, params)])
  await Promise.all([first.domain('history'), second.domain('history')])
  const status = await call(routes.get('/api/vcs.status'), route('/api/vcs.status', { ...params, readOnly: 1 }))
  assert.notEqual(status.body.workingCopy.commitId, before)
  event('workspace/changes', { turn: 2 }, 12)
  summaries.set(12, summaries.get(11))
  event('turn/end', { turn: 2 })
  assert.equal(await first.next(400), null)
  assert.equal(snapshots, 1)
})

/** Run the registered Host routes against an isolated multi-repository workspace. */
function repositoryDiscoveryFixture(t, { jujutsu = false } = {}) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-discovery-')))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const workspace = join(scratch, 'workspace')
  const configPath = join(workspace, '.dsh', 'vcs-panel.json')
  const gitRepo = join(workspace, 'plugins', 'one')
  const deeperRepo = join(workspace, 'plugins', 'archive', 'two')
  const outside = join(scratch, 'outside')
  const plain = join(workspace, 'other')
  mkdirSync(plain, { recursive: true })
  if (jujutsu) {
    mkdirSync(workspace, { recursive: true })
    jj(workspace, ['git', 'init'])
    writeFileSync(join(workspace, 'workspace.txt'), 'workspace\n')
    jj(workspace, ['describe', '-m', 'workspace root'])
  } else initRepo(workspace)
  initRepo(gitRepo)
  initRepo(deeperRepo)
  initRepo(outside)
  writeFileSync(join(gitRepo, 'tracked.txt'), 'original\n')
  git(gitRepo, ['add', 'tracked.txt'])
  git(gitRepo, ['commit', '-qm', 'nested repository commit'])

  const routes = new Map()
  const disposers = []
  const directoriesListed = []
  let beforeConfigWrite
  const sessionDirectories = new Map([['root', workspace], ['child', plain]])
  async function statVersion(file) {
    const info = await stat(file, { bigint: true })
    return `${info.ino}:${info.mtimeNs}:${info.size}`
  }
  apply(createHost({
    sessions: {
      get(id) {
        const cwd = sessionDirectories.get(id)
        return cwd === undefined ? undefined : { header: { cwd } }
      },
    },
    fs: {
      ...fakeFs,
      async stat(target) {
        const info = await fakeFs.stat(target)
        if (info === undefined) return undefined
        return { ...info, version: await statVersion(target.displayPath) }
      },
      async writeText(target, text, guard, signal, callerPolicy) {
        signal?.throwIfAborted()
        const cwd = sessionDirectories.get(callerPolicy.sessionId)
        assert.deepEqual(callerPolicy, { mode: 'workspace-write', workspaceRoot: cwd, sessionId: callerPolicy.sessionId })
        assert.equal(target.displayPath, join(cwd, '.dsh', 'vcs-panel.json'))
        assert.ok(fakeFs.contains(await fakeFs.resolve(cwd), await fakeFs.resolve(target.displayPath)))
        beforeConfigWrite?.()
        if (guard.kind === 'createIfAbsent') {
          await mkdir(dirname(target.displayPath), { recursive: true })
          try {
            await writeFile(target.displayPath, text, { flag: 'wx' })
          } catch (error) {
            if (error.code === 'EEXIST') throw Object.assign(error, { code: 'FS_ALREADY_EXISTS' })
            throw error
          }
        } else {
          assert.equal(guard.kind, 'replaceIfVersion')
          if (guard.version !== await statVersion(target.displayPath)) {
            throw Object.assign(new Error('Version mismatch'), { code: 'FS_STALE_VERSION' })
          }
          await writeFile(target.displayPath, text)
        }
      },
      listDir(target, signal) {
        directoriesListed.push(target.displayPath)
        return fakeFs.listDir(target, signal)
      },
    },
    effect(register) {
      disposers.push(register())
    },
    connection: {
      fetch: {
        register(registered) {
          assert.ok(!routes.has(registered.path), `Duplicate exact route: ${registered.path}`)
          routes.set(registered.path, registered)
          return () => {}
        },
      },
    },
  }))
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })

  async function request(method, path, params = {}, headers = {}) {
    const registered = routes.get(path)
    assert.ok(registered?.methods.includes(method), `Host registered ${method} ${path}`)
    const input = { sessionId: 'root', ...params }
    const url = method === 'GET' ? route(path, input) : path
    const response = await registered.fetch(new Request(`http://127.0.0.1${url}`, {
      method,
      headers: method === 'GET' ? headers : { 'content-type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(input),
    }))
    return { status: response.status, body: await response.json() }
  }

  return {
    workspace, configPath, gitRepo, deeperRepo, outside, plain, directoriesListed,
    get: (path, params) => request('GET', path, params),
    post: (path, params, headers) => request('POST', path, params, headers),
    onConfigWrite(callback) { beforeConfigWrite = callback },
    writeConfig(config) {
      mkdirSync(dirname(configPath), { recursive: true })
      writeFileSync(configPath, typeof config === 'string' ? config : JSON.stringify(config))
    },
  }
}

function repositoryPaths(answer) {
  assert.equal(answer.status, 200)
  return answer.body.repositories.map(repo => repo.path).sort()
}

test('registered repository scan respects discovery rules and does not write configuration', async t => {
  const f = repositoryDiscoveryFixture(t)
  const path = '/api/vcs.repository-scan'
  f.writeConfig({ scanDirectories: ['plugins'] })
  const before = await readFile(f.configPath, 'utf8')
  assert.deepEqual(await f.get(path), {
    status: 200,
    body: { roots: [{ path: 'plugins/archive/two', vcs: 'git' }], truncated: false },
  })
  assert.equal(await readFile(f.configPath, 'utf8'), before)
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace, f.gitRepo].sort())

  const listings = f.directoriesListed.length
  for (const [sessionId, status, code] of [['', 400, 'bad-request'], ['missing', 409, 'no-session']]) {
    const result = await f.get(path, { sessionId })
    assert.equal(result.status, status)
    assert.equal(result.body.error.code, code)
  }
  assert.equal(f.directoriesListed.length, listings)
})

test('configured directory discovery is shallow, merges sources, and authorizes real Git operations until removed', async t => {
  const f = repositoryDiscoveryFixture(t)
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace])

  const preview = await f.get(REPOSITORY_PREVIEW_ROUTE, { path: 'plugins', kind: 'directory' })
  assert.deepEqual(repositoryPaths(preview), ['plugins/one'])
  assert.equal(preview.body.truncated, false)
  assert.equal(preview.body.repositories[0].name, 'one')
  assert.equal(preview.body.repositories[0].vcs, 'git')
  assert.deepEqual(repositoryPaths(await f.get(REPOSITORY_PREVIEW_ROUTE, {
    path: 'plugins/archive/two', kind: 'repository',
  })), ['plugins/archive/two'])
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace])
  await assert.rejects(readFile(f.configPath), { code: 'ENOENT' })

  f.writeConfig({ scanDirectories: ['plugins'], repositories: ['plugins/one', 'plugins/archive/two'] })
  const listing = await f.get('/api/vcs.repositories')
  assert.deepEqual(repositoryPaths(listing), [f.workspace, f.gitRepo, f.deeperRepo].sort())
  assert.equal(listing.body.truncated, false)
  const discovered = listing.body.repositories.find(repo => repo.path === f.gitRepo)
  assert.equal(discovered.vcs, 'git')
  assert.ok(discovered.sources.some(source => source.kind === 'directory' && source.path === 'plugins'))
  assert.ok(discovered.sources.some(source => source.kind === 'repository' && source.path === 'plugins/one'))

  const before = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(before.status, 200)
  assert.deepEqual(before.body.scanDirectories, [{ path: 'plugins', available: true }])
  const keepScanning = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: before.body.revision, scanDirectories: ['plugins'], repositories: [],
  })
  assert.equal(keepScanning.status, 200)
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace, f.gitRepo].sort())

  f.directoriesListed.length = 0
  const params = { repo: f.gitRepo }
  const status = await f.get('/api/vcs.status', params)
  assert.equal(status.status, 200)
  assert.equal(status.body.branch.name, 'main')
  const log = await f.get('/api/vcs.log', params)
  assert.equal(log.status, 200)
  assert.equal(log.body.commits[0].sha, git(f.gitRepo, ['rev-parse', 'HEAD']))
  assert.equal(f.directoriesListed.includes(join(f.workspace, 'plugins')), false)

  const removal = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: keepScanning.body.revision, scanDirectories: [], repositories: [],
  })
  assert.equal(removal.status, 200)
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace])

  git(f.gitRepo, ['branch', 'other'])
  for (const response of [
    await f.get('/api/vcs.status', params),
    await f.get('/api/vcs.log', params),
    await f.post('/api/vcs.switch', { ...params, branch: 'other' }),
  ]) {
    assert.equal(response.status, 400)
    assert.equal(response.body.error.code, 'not-a-repo')
  }
  assert.equal(git(f.gitRepo, ['branch', '--show-current']), 'main')
})

test('a session uses its own discovery file and never inherits a parent config', async t => {
  const f = repositoryDiscoveryFixture(t)
  const childRepo = join(f.plain, 'services', 'child')
  initRepo(childRepo)
  f.writeConfig({ scanDirectories: ['other/services'] })
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace, childRepo].sort())
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories', { sessionId: 'child' })), [f.workspace])

  const childConfig = await f.get(REPOSITORY_CONFIG_ROUTE, { sessionId: 'child' })
  assert.equal(childConfig.status, 200)
  assert.deepEqual(childConfig.body.scanDirectories, [])
  const saved = await f.post(REPOSITORY_CONFIG_ROUTE, {
    sessionId: 'child', revision: childConfig.body.revision, scanDirectories: ['services'], repositories: [],
  })
  assert.equal(saved.status, 200)
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories', { sessionId: 'child' })), [f.workspace, childRepo].sort())
  assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')), { scanDirectories: ['other/services'] })
})

test('a real configured Jujutsu workspace remains independently browsable', { skip: !HAS_JJ }, async t => {
  const f = repositoryDiscoveryFixture(t)
  const jjRepo = join(f.workspace, 'projects', 'deep', 'jujutsu')
  mkdirSync(jjRepo, { recursive: true })
  jj(jjRepo, ['git', 'init'])
  writeFileSync(join(jjRepo, 'tracked.txt'), 'hello jujutsu\n')
  jj(jjRepo, ['describe', '-m', 'configured workspace'])
  f.writeConfig({ repositories: ['projects/deep/jujutsu'] })

  const listing = await f.get('/api/vcs.repositories')
  assert.deepEqual(repositoryPaths(listing), [f.workspace, jjRepo].sort())
  assert.equal(listing.body.repositories.find(repo => repo.path === jjRepo).vcs, 'jujutsu')
  const preview = await f.get(REPOSITORY_PREVIEW_ROUTE, { path: 'projects/deep/jujutsu', kind: 'repository' })
  assert.deepEqual(repositoryPaths(preview), ['projects/deep/jujutsu'])
  assert.equal(preview.body.repositories[0].vcs, 'jujutsu')
  const status = await f.get('/api/vcs.status', { repo: jjRepo })
  assert.equal(status.status, 200)
  assert.equal(status.body.vcs, 'jujutsu')
  assert.equal(status.body.workingCopy.subject, 'configured workspace')
  const log = await f.get('/api/vcs.log', { repo: jjRepo })
  assert.equal(log.status, 200)
  assert.equal(log.body.commits[0].sha, jj(jjRepo, ['log', '-r', '@', '--no-graph', '-T', 'commit_id']))
})

test('a session-root preference reads a colocated repository through the chosen backend', { skip: !HAS_JJ }, async t => {
  const f = repositoryDiscoveryFixture(t, { jujutsu: true })
  const listing = await f.get('/api/vcs.repositories')
  const root = listing.body.repositories.find(repo => repo.path === f.workspace)
  assert.equal(root.vcs, 'jujutsu')
  assert.deepEqual(root.availableVcs, ['jujutsu', 'git'])
  assert.equal((await f.get('/api/vcs.status', { repo: f.workspace })).body.vcs, 'jujutsu')

  const before = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.deepEqual(before.body.backends, [])
  const saved = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: before.body.revision, scanDirectories: [], repositories: [], backends: [{ path: '.', vcs: 'git' }],
  })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body.backends, [{ path: '.', vcs: 'git', available: true }])
  assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')), {
    scanDirectories: [], repositories: [], backends: [{ path: '.', vcs: 'git' }],
  })

  const after = await f.get('/api/vcs.repositories')
  assert.equal(after.body.repositories.find(repo => repo.path === f.workspace).vcs, 'git')
  const status = await f.get('/api/vcs.status', { repo: f.workspace })
  assert.equal(status.status, 200)
  assert.equal(status.body.vcs, 'git')
  const log = await f.get('/api/vcs.log', { repo: f.workspace })
  assert.equal(log.status, 200)
  assert.ok(log.body.commits.length > 0)

  const reverted = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: saved.body.revision, scanDirectories: [], repositories: [], backends: [],
  })
  assert.equal(reverted.status, 200)
  assert.deepEqual(reverted.body.backends, [])
  assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')), { scanDirectories: [], repositories: [] })
  assert.equal((await f.get('/api/vcs.status', { repo: f.workspace })).body.vcs, 'jujutsu')
})

test('a configured preference reaches listing, preview, reads, and falls back when its marker vanishes', { skip: !HAS_JJ }, async t => {
  const f = repositoryDiscoveryFixture(t)
  const colocated = join(f.workspace, 'plugins', 'two')
  mkdirSync(colocated, { recursive: true })
  jj(colocated, ['git', 'init'])
  writeFileSync(join(colocated, 'tracked.txt'), 'colocated\n')
  jj(colocated, ['describe', '-m', 'colocated repository'])
  jj(colocated, ['bookmark', 'create', 'main', '-r', '@'])
  f.writeConfig({ repositories: ['plugins/two'], backends: [{ path: 'plugins/two', vcs: 'jujutsu' }] })

  const auto = await f.get('/api/vcs.repositories')
  const entry = auto.body.repositories.find(repo => repo.path === colocated)
  assert.equal(entry.vcs, 'jujutsu')
  assert.deepEqual(entry.availableVcs, ['jujutsu', 'git'])
  const preview = await f.get(REPOSITORY_PREVIEW_ROUTE, { path: 'plugins/two', kind: 'repository' })
  assert.equal(preview.body.repositories[0].vcs, 'jujutsu')
  assert.deepEqual(preview.body.repositories[0].availableVcs, ['jujutsu', 'git'])

  const config = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.deepEqual(config.body.backends, [{ path: 'plugins/two', vcs: 'jujutsu', available: true }])
  const switched = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: config.body.revision, scanDirectories: [], repositories: ['plugins/two'],
    backends: [{ path: 'plugins/two', vcs: 'git' }],
  })
  assert.equal(switched.status, 200)
  assert.deepEqual(switched.body.backends, [{ path: 'plugins/two', vcs: 'git', available: true }])
  const switchedListing = await f.get('/api/vcs.repositories')
  assert.equal(switchedListing.body.repositories.find(repo => repo.path === colocated).vcs, 'git')
  const switchedPreview = await f.get(REPOSITORY_PREVIEW_ROUTE, { path: 'plugins/two', kind: 'repository' })
  assert.equal(switchedPreview.body.repositories[0].vcs, 'git')
  assert.equal((await f.get('/api/vcs.status', { repo: colocated })).body.vcs, 'git')
  const restored = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: switched.body.revision, scanDirectories: [], repositories: ['plugins/two'],
    backends: [{ path: 'plugins/two', vcs: 'jujutsu' }],
  })
  assert.equal(restored.status, 200)
  assert.equal((await f.get('/api/vcs.repositories')).body.repositories.find(repo => repo.path === colocated).vcs, 'jujutsu')

  // The chosen marker disappears: the preference stays configured, the panel
  // falls back to the remaining marker, and an unchanged save preserves it.
  rmSync(join(colocated, '.jj'), { recursive: true, force: true })
  const stale = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.deepEqual(stale.body.backends, [{ path: 'plugins/two', vcs: 'jujutsu', available: false }])
  const fallback = await f.get('/api/vcs.repositories')
  assert.equal(fallback.body.repositories.find(repo => repo.path === colocated).vcs, 'git')
  assert.deepEqual(fallback.body.repositories.find(repo => repo.path === colocated).availableVcs, ['git'])
  const preserved = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: stale.body.revision, scanDirectories: [], repositories: ['plugins/two'],
    backends: [{ path: 'plugins/two', vcs: 'jujutsu' }],
  })
  assert.equal(preserved.status, 200)
  assert.deepEqual(preserved.body.backends, [{ path: 'plugins/two', vcs: 'jujutsu', available: false }])
})

test('repository preferences reject unknown backends, duplicates, traversal, and absent markers', async t => {
  const f = repositoryDiscoveryFixture(t)
  const before = await f.get(REPOSITORY_CONFIG_ROUTE)
  const post = backends => f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: before.body.revision, scanDirectories: [], repositories: [], backends,
  })
  const invalid = [
    'not-a-list',
    [{ path: 'plugins/one', vcs: 'svn' }],
    [{ path: 'plugins/one', vcs: 'git' }, { path: 'plugins/one', vcs: 'jujutsu' }],
    [{ path: '../outside', vcs: 'git' }],
    [{ path: 'plugins/one' }],
    [{ path: 'plugins/one', vcs: 'git', extra: true }],
  ]
  for (const backends of invalid) {
    const response = await post(backends)
    assert.equal(response.status, 400, JSON.stringify(backends))
    assert.equal(response.body.error.code, 'repository-config-invalid', JSON.stringify(backends))
  }
  await assert.rejects(readFile(f.configPath), { code: 'ENOENT' })

  for (const entry of [
    { path: 'plugins/one', vcs: 'jujutsu' },
    { path: 'plugins/absent', vcs: 'git' },
  ]) {
    const response = await post([entry])
    assert.equal(response.status, 400, entry.path)
    assert.equal(response.body.error.code, 'repository-path-unavailable', entry.path)
  }
  await assert.rejects(readFile(f.configPath), { code: 'ENOENT' })

  f.writeConfig({ backends: [{ path: 'plugins/one', vcs: 'jj' }] })
  const malformed = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(malformed.body.error, 'repository-config-invalid')
  assert.deepEqual(malformed.body.backends, [])
})

test('malformed discovery config leaves default repositories available and reports its error', async t => {
  const f = repositoryDiscoveryFixture(t)
  for (const contents of ['{malformed', '{"scanDirectories":"plugins"}']) {
    f.writeConfig(contents)
    const config = await f.get(REPOSITORY_CONFIG_ROUTE)
    assert.equal(config.status, 200)
    assert.equal(config.body.error, 'repository-config-invalid')
    assert.deepEqual(config.body.scanDirectories, [])
    assert.deepEqual(config.body.repositories, [])
    assert.deepEqual(config.body.backends, [])
    const listing = await f.get('/api/vcs.repositories')
    assert.deepEqual(repositoryPaths(listing), [f.workspace])
    assert.equal(listing.body.configError, 'repository-config-invalid')
    assert.equal((await f.get('/api/vcs.status', { repo: f.workspace })).status, 200)
    assert.equal(await readFile(f.configPath, 'utf8'), contents)
  }
})

test('vanished discovery paths stay configured and stop authorizing repository reads', async t => {
  const f = repositoryDiscoveryFixture(t)
  f.writeConfig({
    scanDirectories: ['plugins'],
    repositories: ['plugins/archive/two'],
    backends: [{ path: 'plugins/archive/two', vcs: 'git' }],
  })
  assert.equal((await f.get('/api/vcs.status', { repo: f.deeperRepo })).status, 200)
  renameSync(join(f.workspace, 'plugins'), join(f.workspace, 'moved-plugins'))

  const config = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(config.status, 200)
  assert.deepEqual(config.body.scanDirectories, [{ path: 'plugins', available: false }])
  assert.deepEqual(config.body.repositories, [{ path: 'plugins/archive/two', available: false }])
  assert.deepEqual(config.body.backends, [{ path: 'plugins/archive/two', vcs: 'git', available: false }])
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace])
  const denied = await f.get('/api/vcs.status', { repo: f.deeperRepo })
  assert.equal(denied.status, 400)
  assert.equal(denied.body.error.code, 'not-a-repo')
})

test('repository config and preview refuse traversal and outward repository symlinks', async t => {
  const f = repositoryDiscoveryFixture(t)
  symlinkSync(f.outside, join(f.workspace, 'outside-link'))
  symlinkSync(f.outside, join(f.workspace, 'plugins', 'outside-link'))

  const before = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(before.status, 200)
  for (const path of ['../outside', f.outside, 'outside-link', 'plugins/outside-link']) {
    const preview = await f.get(REPOSITORY_PREVIEW_ROUTE, { path, kind: 'repository' })
    assert.equal(preview.status, 400, path)
    assert.equal(preview.body.error.code, 'repository-path-unavailable', path)
    const save = await f.post(REPOSITORY_CONFIG_ROUTE, {
      revision: before.body.revision, scanDirectories: [], repositories: [path],
    })
    assert.equal(save.status, 400, path)
    assert.equal(save.body.error.code, path === f.outside || path.startsWith('../')
      ? 'repository-config-invalid' : 'repository-path-unavailable', path)
  }
  const outsideDirectory = await f.get(REPOSITORY_PREVIEW_ROUTE, { path: 'outside-link', kind: 'directory' })
  assert.equal(outsideDirectory.status, 400)
  assert.equal(outsideDirectory.body.error.code, 'repository-path-unavailable')
  const saveOutsideDirectory = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: before.body.revision, scanDirectories: ['outside-link'], repositories: [],
  })
  assert.equal(saveOutsideDirectory.status, 400)
  assert.equal(saveOutsideDirectory.body.error.code, 'repository-path-unavailable')
  const plainRepository = await f.get(REPOSITORY_PREVIEW_ROUTE, { path: 'plugins', kind: 'repository' })
  assert.equal(plainRepository.status, 400)
  assert.equal(plainRepository.body.error.code, 'repository-path-unavailable')
  const invalidShape = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: before.body.revision, scanDirectories: 'plugins', repositories: [],
  })
  assert.equal(invalidShape.status, 400)
  assert.equal(invalidShape.body.error.code, 'repository-config-invalid')
  await assert.rejects(readFile(f.configPath), { code: 'ENOENT' })

  f.writeConfig({ scanDirectories: ['plugins', 'outside-link'], repositories: ['plugins/outside-link'] })
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace, f.gitRepo].sort())
  const denied = await f.get('/api/vcs.status', { repo: f.outside })
  assert.equal(denied.status, 400)
  assert.equal(denied.body.error.code, 'not-a-repo')
})

test('an outward configuration symlink cannot contribute rules or change its target', async t => {
  const f = repositoryDiscoveryFixture(t)
  const outsidePath = join(f.outside, 'vcs-panel.json')
  const outsideContents = '{"scanDirectories":["plugins"]}'
  writeFileSync(outsidePath, outsideContents)
  const before = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(before.status, 200)
  mkdirSync(dirname(f.configPath))
  symlinkSync(outsidePath, f.configPath)

  const blocked = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(blocked.status, 200)
  assert.equal(blocked.body.error, 'repository-path-unavailable')
  assert.deepEqual(blocked.body.scanDirectories, [])
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace])
  const denied = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: blocked.body.revision, scanDirectories: ['plugins'], repositories: [],
  })
  assert.equal(denied.status, 400)
  assert.equal(denied.body.error.code, 'repository-path-unavailable')
  assert.equal(await readFile(outsidePath, 'utf8'), outsideContents)
})

test('a dangling settings directory symlink cannot publish configuration outside the session', async t => {
  const f = repositoryDiscoveryFixture(t)
  const destination = join(f.outside, 'absent')
  symlinkSync(destination, dirname(f.configPath), 'dir')
  const config = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(config.body.error, 'repository-path-unavailable')
  const denied = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: config.body.revision, scanDirectories: ['plugins'], repositories: [],
  })
  assert.equal(denied.body.error.code, 'repository-path-unavailable')
  await assert.rejects(stat(destination), { code: 'ENOENT' })
})

test('configuration save rejects cross-site and stale writes without overwriting a newer edit', async t => {
  const f = repositoryDiscoveryFixture(t)
  const before = await f.get(REPOSITORY_CONFIG_ROUTE)
  assert.equal(before.status, 200)
  assert.equal(typeof before.body.revision, 'string')
  assert.deepEqual(before.body.scanDirectories, [])
  assert.deepEqual(before.body.repositories, [])
  const params = { revision: before.body.revision, scanDirectories: ['plugins'], repositories: [] }
  const foreign = await f.post(REPOSITORY_CONFIG_ROUTE, params, { 'sec-fetch-site': 'cross-site' })
  assert.equal(foreign.status, 403)
  await assert.rejects(readFile(f.configPath), { code: 'ENOENT' })

  const saved = await f.post(REPOSITORY_CONFIG_ROUTE, params)
  assert.equal(saved.status, 200)
  assert.notEqual(saved.body.revision, before.body.revision)
  assert.deepEqual(saved.body.scanDirectories, [{ path: 'plugins', available: true }])
  assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')), { scanDirectories: ['plugins'], repositories: [] })
  const externalEdit = '{"repositories":["plugins/archive/two"]}'
  f.writeConfig(externalEdit)
  const stale = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: saved.body.revision, scanDirectories: [], repositories: [],
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'repository-config-conflict')
  assert.equal(await readFile(f.configPath, 'utf8'), externalEdit)
  assert.deepEqual(repositoryPaths(await f.get('/api/vcs.repositories')), [f.workspace, f.deeperRepo].sort())

  const latest = await f.get(REPOSITORY_CONFIG_ROUTE)
  const interveningEdit = '{"scanDirectories":["plugins"],"repositories":["plugins/archive/two"]}'
  f.onConfigWrite(() => f.writeConfig(interveningEdit))
  const racing = await f.post(REPOSITORY_CONFIG_ROUTE, {
    revision: latest.body.revision, scanDirectories: [], repositories: [],
  })
  assert.equal(racing.status, 409)
  assert.equal(racing.body.error.code, 'repository-config-conflict')
  assert.equal(await readFile(f.configPath, 'utf8'), interveningEdit)
})

test('repositories distinguishes unknown sessions from sessions without a cwd', async () => {
  const missing = await call(
    handlers.repositories,
    route('/api/vcs.repositories', { sessionId: 's-missing' }),
  )
  assert.equal(missing.status, 409)
  assert.equal(missing.body.error.code, 'no-session')

  const noCwd = await call(
    handlers.repositories,
    route('/api/vcs.repositories', { sessionId: 's-nocwd' }),
  )
  assert.equal(noCwd.status, 409)
  assert.equal(noCwd.body.error.code, 'no-cwd')

  const noSessionId = await call(handlers.repositories, '/api/vcs.repositories')
  assert.equal(noSessionId.status, 400)
  assert.equal(noSessionId.body.error.code, 'bad-request')
})

function linkedWorktreeFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-worktrees-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const source = join(root, 'source')
  const linked = join(root, 'branch checkout')
  initRepo(source)
  writeFileSync(join(source, 'tracked.txt'), 'base\n')
  git(source, ['add', '-A'])
  git(source, ['commit', '-qm', 'base'])
  git(source, ['worktree', 'add', '-qb', 'topic/preview', linked])
  const worktreeSessions = new Map([
    ['source', { header: { cwd: source } }],
    ['linked', { header: { cwd: linked } }],
  ])
  const host = createHost({ sessions: { get: id => worktreeSessions.get(id), list: () => [...worktreeSessions.values()] } })
  return { root, source, linked, repo: { sessionId: 'source', repo: source }, handlers: createHandlers(host) }
}

function lifecycleRequest(handlers, scope, body, headers = {}) {
  return handlers.worktreeOp(new Request('http://127.0.0.1/api/vcs.worktree', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ...scope, ...body }),
  })).then(async response => ({ status: response.status, ...await response.json() }))
}

function lifecycleFixture(t, kind) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-lifecycle-')))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const source = join(scratch, 'source')
  const active = new Map([['source', { header: { cwd: source } }]])
  let effective
  const ctx = createHost({
    sessions: { get: id => active.get(id), list: () => [...active.values()] },
    workingDirectory: { get: session => session === active.get('source') ? effective : undefined },
  })
  if (kind === 'git') initRepo(source)
  else jj(scratch, ['git', 'init', kind === 'colocated' ? '--colocate' : '--no-colocate', source])
  return { scratch, source, active, setEffective: path => { effective = path }, ctx }
}

test('Git lifecycle uses explicit bases and only checks out free local branches', async t => {
  const { scratch, source, ctx } = lifecycleFixture(t, 'git')
  writeFileSync(join(source, '.gitignore'), '*.ignored\n')
  writeFileSync(join(source, 'one'), 'initial\n')
  git(source, ['add', '-A'])
  git(source, ['commit', '-qm', 'first'])
  const base = git(source, ['rev-parse', 'HEAD'])
  git(source, ['branch', 'available'])
  writeFileSync(join(source, 'two'), 'second\n')
  git(source, ['add', '-A'])
  git(source, ['commit', '-qm', 'second'])
  const tip = git(source, ['rev-parse', 'HEAD'])
  const handlers = createHandlers(ctx)
  const scope = { sessionId: 'source', repo: source }
  const run = (body, headers) => lifecycleRequest(handlers, scope, body, headers)
  const left = join(scratch, 'with space')
  assert.deepEqual(await run({ action: 'create', path: '../with space', name: 'topic/one', revision: base }), { status: 200, path: left })
  assert.equal(git(left, ['symbolic-ref', 'HEAD']), 'refs/heads/topic/one')
  assert.equal(git(left, ['rev-parse', 'HEAD']), base)
  assert.equal(git(source, ['rev-parse', 'HEAD']), tip)
  const detached = join(scratch, 'detached')
  assert.deepEqual(await run({ action: 'create', path: detached, mode: 'detach' }), { status: 200, path: detached })
  assert.equal(git(detached, ['rev-parse', 'HEAD']), tip)
  const existing = join(source, 'existing')
  assert.deepEqual(await run({ action: 'create', path: 'existing', mode: 'existing', name: 'available' }), { status: 200, path: existing })
  assert.equal(git(existing, ['symbolic-ref', 'HEAD']), 'refs/heads/available')
  assert.equal(git(existing, ['rev-parse', 'HEAD']), base)
  const branches = await call(handlers.branches, route('/api/vcs.branches', scope))
  assert.equal(branches.body.branches.find(branch => branch.name === 'available').occupied, true)
  for (const [body, code] of [
    [{ action: 'create', path: '../busy', mode: 'existing', name: 'available' }, 'branch-in-use'],
    [{ action: 'create', path: '../missing-branch', mode: 'existing', name: 'missing' }, 'branch-invalid'],
    [{ action: 'create', path: '../bad-base', revision: 'missing-revision' }, 'worktree-revision-invalid'],
    [{ action: 'create', path: '../injected', revision: '--output' }, 'worktree-revision-invalid'],
    [{ action: 'create', path: '../../outside' }, 'worktree-path-invalid'],
    [{ action: 'create', path: '.git/checkout' }, 'worktree-path-invalid'],
    [{ action: 'create', path: existing, name: 'untouched' }, 'worktree-exists'],
  ]) assert.equal((await run(body)).error?.code, code)
  symlinkSync(scratch, join(source, 'alias'))
  assert.equal((await run({ action: 'create', path: 'alias/escape' })).error?.code, 'worktree-path-invalid')
  assert.equal((await run({ action: 'create', path: '../denied' }, { 'sec-fetch-site': 'cross-site' })).error?.code, 'forbidden')
  assert.deepEqual(await run({ action: 'remove', worktree: detached, expectedBranch: null, expectedHead: tip }), { status: 200, path: detached })
  assert.deepEqual(await run({ action: 'remove', worktree: existing, expectedBranch: 'available' }), { status: 200, path: existing })
  assert.equal(git(source, ['rev-parse', 'refs/heads/available']), base)
})

test('Git lifecycle serializes writes through different checkouts of the same store', async t => {
  const { source, scratch, active, ctx } = lifecycleFixture(t, 'git')
  git(source, ['commit', '-qm', 'base', '--allow-empty'])
  const sibling = join(scratch, 'sibling')
  git(source, ['worktree', 'add', '-qb', 'sibling', sibling])
  active.set('sibling', { header: { cwd: sibling } })
  const independent = join(scratch, 'independent')
  initRepo(independent)
  git(independent, ['commit', '-qm', 'base', '--allow-empty'])
  active.set('independent', { header: { cwd: independent } })
  const { createBackends } = await import('../lib/vcs/index.js')
  const backends = createBackends(ctx)
  const backend = backends.get('git')
  const originalCreate = backend.createWorktree.bind(backend)
  let reportStarted
  let release
  const started = new Promise(resolve => { reportStarted = resolve })
  const hold = new Promise(resolve => { release = resolve })
  backend.createWorktree = async (...args) => {
    if (args[0] === source) {
      reportStarted()
      await hold
    }
    return originalCreate(...args)
  }
  const handlers = createHandlers(ctx, { backends })
  const created = lifecycleRequest(handlers, { sessionId: 'source', repo: source }, { action: 'create', path: '../first' })
  try {
    await Promise.race([started, created.then(answer => assert.fail(JSON.stringify(answer)))])
    const busy = await lifecycleRequest(handlers, { sessionId: 'sibling', repo: sibling }, { action: 'create', path: '../second' })
    assert.equal(busy.error?.code, 'busy')
    const other = { sessionId: 'independent', repo: independent }
    const reserved = await lifecycleRequest(handlers, other, { action: 'create', path: '../first' })
    assert.equal(reserved.error?.code, 'busy')
    const unrelated = await lifecycleRequest(handlers, other, { action: 'create', path: '../third' })
    assert.equal(unrelated.status, 200)
  } finally {
    release()
  }
  assert.equal((await created).status, 200)
  assert.throws(() => accessSync(join(scratch, 'second')), { code: 'ENOENT' })
})

test('Git lifecycle reports a retained checkout after a post-checkout hook fails', async t => {
  const { source, scratch, ctx } = lifecycleFixture(t, 'git')
  git(source, ['commit', '-qm', 'base', '--allow-empty'])
  writeFileSync(join(source, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const path = join(scratch, 'partial')
  const handlers = createHandlers(ctx)
  const scope = { sessionId: 'source', repo: source }
  const failed = await lifecycleRequest(handlers, scope, { action: 'create', path, name: 'partial' })
  assert.equal(failed.error?.code, 'worktree-partial')
  const catalog = await call(handlers.repositories, route('/api/vcs.repositories', scope))
  assert.ok(catalog.body.repositories[0].worktrees.some(tree => tree.path === path && tree.branch === 'partial'))
})

test('Git lifecycle protects the primary tree, sessions, and work that would be lost', async t => {
  const { source, active, setEffective, scratch, ctx } = lifecycleFixture(t, 'git')
  writeFileSync(join(source, '.gitignore'), '*.ignored\n')
  writeFileSync(join(source, 'tracked'), 'original\n')
  git(source, ['add', '-A'])
  git(source, ['commit', '-qm', 'base'])
  const checkout = join(scratch, 'target')
  git(source, ['worktree', 'add', '-qb', 'target', checkout])
  const handlers = createHandlers(ctx)
  const scope = { sessionId: 'source', repo: source }
  const remove = (worktree = checkout, extra = {}) => lifecycleRequest(handlers, scope, { action: 'remove', worktree, ...extra })
  assert.equal((await remove(source)).error?.code, 'worktree-protected')
  assert.equal((await remove(checkout, { expectedBranch: 'previous' })).error?.code, 'worktree-stale')
  git(source, ['worktree', 'lock', checkout])
  assert.equal((await remove()).error?.code, 'worktree-locked')
  git(source, ['worktree', 'unlock', checkout])
  mkdirSync(join(checkout, 'nested'))
  active.set('other', { header: { cwd: join(checkout, 'nested') } })
  assert.equal((await remove()).error?.code, 'worktree-in-use')
  active.delete('other')
  setEffective(join(checkout, 'nested'))
  assert.equal((await remove()).error?.code, 'worktree-in-use')
  setEffective(undefined)
  mkdirSync(join(checkout, 'nested', '.jj'))
  assert.equal((await remove()).error?.code, 'worktree-protected')
  rmSync(join(checkout, 'nested'), { recursive: true })
  writeFileSync(join(checkout, 'extra.ignored'), 'keep\n')
  assert.equal((await remove()).error?.code, 'worktree-dirty')
  assert.equal(await readFile(join(checkout, 'extra.ignored'), 'utf8'), 'keep\n')
  rmSync(join(checkout, 'extra.ignored'))
  git(checkout, ['update-index', '--assume-unchanged', 'tracked'])
  writeFileSync(join(checkout, 'tracked'), 'hidden\n')
  assert.equal((await remove()).error?.code, 'worktree-dirty')
  git(checkout, ['update-index', '--no-assume-unchanged', 'tracked'])
  git(checkout, ['restore', 'tracked'])
  git(checkout, ['switch', '--detach'])
  git(checkout, ['commit', '-qm', 'detached commit', '--allow-empty'])
  const detached = git(checkout, ['rev-parse', 'HEAD'])
  assert.equal((await remove()).error?.code, 'worktree-unreferenced')
  git(source, ['tag', 'retained', detached])
  assert.deepEqual(await remove(), { status: 200, path: checkout })
  assert.equal(git(source, ['rev-parse', 'refs/tags/retained']), detached)
})

const HAS_JJ_WORKSPACE_REMOVE = HAS_JJ && (() => {
  try { jj(tmpdir(), ['workspace', 'remove', '-h']); return true } catch { return false }
})()

for (const kind of ['jujutsu', 'colocated']) {
  test(`Jujutsu ${kind} lifecycle creates, forgets, and safely removes workspaces`, { skip: !HAS_JJ_WORKSPACE_REMOVE }, async t => {
    const { source, scratch, ctx } = lifecycleFixture(t, kind)
    writeFileSync(join(source, '.gitignore'), '*.ignored\n')
    writeFileSync(join(source, 'tracked'), 'base\n')
    jj(source, ['commit', '-m', 'base'])
    const head = jj(source, ['--ignore-working-copy', 'log', '--no-graph', '-r', '@-', '-T', 'commit_id'])
    const handlers = createHandlers(ctx)
    const scope = { sessionId: 'source', repo: source }
    const run = body => lifecycleRequest(handlers, scope, body)
    const forgotten = join(source, 'forgotten')
    const removed = join(scratch, 'removed')
    assert.deepEqual(await run({ action: 'create', path: 'forgotten', name: 'review', revision: head }), { status: 200, path: forgotten })
    assert.equal(jj(forgotten, ['--ignore-working-copy', 'log', '--no-graph', '-r', '@-', '-T', 'commit_id']), head)
    assert.deepEqual(await run({ action: 'create', path: '../removed' }), { status: 200, path: removed })
    assert.equal(jj(removed, ['--ignore-working-copy', 'log', '--no-graph', '-r', '@-', '-T', 'commit_id']), head)
    const listing = await call(handlers.repositories, route('/api/vcs.repositories', scope))
    const repository = listing.body.repositories[0]
    assert.equal(repository.capabilities.worktreeRemove, true)
    assert.equal(repository.worktrees.find(tree => tree.path === forgotten).canForget, true)
    assert.equal((await run({ action: 'forget', worktree: source })).error?.code, 'worktree-protected')
    assert.equal((await run({ action: 'forget', worktree: forgotten, expectedName: 'old' })).error?.code, 'worktree-stale')
    writeFileSync(join(forgotten, 'keep.ignored'), 'keep\n')
    assert.deepEqual(await run({ action: 'forget', worktree: forgotten, expectedName: 'review' }), { status: 200, path: forgotten })
    assert.equal(await readFile(join(forgotten, 'keep.ignored'), 'utf8'), 'keep\n')
    assert.doesNotMatch(jj(source, ['--ignore-working-copy', 'workspace', 'list']), /review/u)
    const refreshed = await call(handlers.repositories, route('/api/vcs.repositories', scope))
    assert.ok(!refreshed.body.repositories.some(repo => repo.path === forgotten || repo.worktrees.some(tree => tree.path === forgotten)))
    writeFileSync(join(removed, 'keep.ignored'), 'ignore\n')
    writeFileSync(join(removed, 'unseen'), 'new\n')
    const op = jj(source, ['--ignore-working-copy', 'op', 'log', '--no-graph', '-n1', '-T', 'id'])
    assert.equal((await run({ action: 'remove', worktree: removed })).error?.code, 'worktree-dirty')
    assert.equal(jj(source, ['--ignore-working-copy', 'op', 'log', '--no-graph', '-n1', '-T', 'id']), op)
    rmSync(join(removed, 'keep.ignored'))
    assert.equal((await run({ action: 'remove', worktree: removed })).error?.code, 'worktree-dirty')
    rmSync(join(removed, 'unseen'))
    writeFileSync(join(removed, 'tracked'), 'base\nkeep this edit\n')
    assert.deepEqual(await run({ action: 'remove', worktree: removed, expectedName: 'removed' }), { status: 200, path: removed })
    assert.throws(() => accessSync(removed), { code: 'ENOENT' })
    assert.match(jj(source, ['--ignore-working-copy', 'log', '--no-graph', '-r', 'all()', '-T', 'description']), /SNAPSHOT OF REMOVED WORKSPACE/u)
  })
}

test('Git worktree porcelain keeps spaces and newlines, with detached, locked, and skipped records', () => {
  const branchPath = join(tmpdir(), 'repo with spaces')
  const detachedPath = join(tmpdir(), 'repo\nwith newline')
  const head = 'b'.repeat(40)
  const records = [
    [`worktree ${branchPath}`, `HEAD ${head}`, 'branch refs/heads/topic/slash', 'locked reason with prunable in it'],
    [`worktree ${detachedPath}`, `HEAD ${head}`, 'detached'],
    [`worktree ${join(tmpdir(), 'unborn')}`, `HEAD ${'0'.repeat(40)}`, 'branch refs/heads/unborn'],
    [`worktree ${join(tmpdir(), 'gone')}`, 'prunable gitdir file points to non-existent location'],
    [`worktree ${join(tmpdir(), 'bare')}`, 'bare'],
    ['worktree relative', 'branch refs/heads/main'],
  ]
  const stdout = `${records.map(record => record.join('\0')).join('\0\0')}\0\0`
  assert.deepEqual([...parseGitWorktrees(stdout)], [
    { path: branchPath, branch: 'topic/slash', head, primary: true, locked: true, prunable: false },
    { path: detachedPath, branch: null, head, primary: false, locked: false, prunable: false },
    { path: join(tmpdir(), 'unborn'), branch: 'unborn', head: null, primary: false, locked: false, prunable: false },
    { path: join(tmpdir(), 'gone'), branch: null, head: null, primary: false, locked: false, prunable: true },
  ])
})

test('registered Git worktrees outside the session show their own read-only status and diffs', async t => {
  const { root, source, linked, repo, handlers } = linkedWorktreeFixture(t)
  const detached = join(root, 'detached')
  git(source, ['worktree', 'add', '-q', '--detach', detached])
  git(source, ['worktree', 'lock', detached])
  const directlyDiscovered = join(source, 'direct')
  git(source, ['worktree', 'add', '-qb', 'direct', directlyDiscovered])

  writeFileSync(join(linked, 'linked.txt'), 'linked commit\n')
  git(linked, ['add', 'linked.txt'])
  git(linked, ['commit', '-qm', 'linked head'])
  const linkedHead = git(linked, ['rev-parse', 'HEAD'])
  writeFileSync(join(linked, 'tracked.txt'), 'base\npreview index\n')
  git(linked, ['add', 'tracked.txt'])
  writeFileSync(join(linked, 'tracked.txt'), 'base\npreview index\npreview worktree\n')
  mkdirSync(join(linked, 'drafts'))
  writeFileSync(join(linked, 'drafts', 'note.txt'), 'preview note\n')
  writeFileSync(join(source, 'tracked.txt'), 'base\nsource only\n')

  const snapshot = cwd => [
    gitRaw(cwd, ['status', '--porcelain=v2', '-z', '--branch']),
    git(cwd, ['ls-files', '-s']),
    git(cwd, ['rev-parse', 'HEAD']),
  ]
  const before = [snapshot(source), snapshot(linked)]
  const listing = await call(handlers.repositories, route('/api/vcs.repositories', { sessionId: 'source' }))
  assert.equal(listing.status, 200)
  assert.equal(listing.body.cwd, source)
  assert.deepEqual(listing.body.repositories.map(entry => entry.path), [source], 'one option for checkouts sharing a common directory')
  assert.equal(listing.body.worktreesTruncated, false)
  const offered = listing.body.repositories[0].worktrees
  assert.deepEqual(new Set(offered.map(tree => tree.path)), new Set([source, directlyDiscovered, linked, detached]))
  assert.equal(offered[0].path, source, 'the session checkout is first')
  assert.deepEqual(offered.find(entry => entry.path === linked), { path: linked, name: 'branch checkout', branch: 'topic/preview',
    head: linkedHead, primary: false, locked: false, inUse: true, canRemove: false, canForget: false })
  assert.equal(offered.find(entry => entry.path === detached)?.branch, null)

  const reverse = await call(handlers.repositories, route('/api/vcs.repositories', { sessionId: 'linked' }))
  const reverseWorktrees = reverse.body.repositories[0].worktrees
  assert.equal(reverseWorktrees[0].path, linked, 'a session may start on a linked checkout')
  assert.equal(reverseWorktrees.find(entry => entry.path === source)?.branch, 'main')
  const base = await call(handlers.status, route('/api/vcs.status', repo))
  assert.equal(base.body.branch.name, 'main')
  assert.deepEqual(base.body.groups.staged, [])
  const clean = await call(handlers.status, route('/api/vcs.status', { ...repo, worktree: detached }))
  assert.equal(clean.status, 200)
  assert.equal(clean.body.branch.detached, true)
  assert.equal(clean.body.defaultNode, 'worktree', 'a clean preview still opens its working changes')

  const target = { ...repo, worktree: linked }
  const status = await call(handlers.status, route('/api/vcs.status', target))
  assert.equal(status.status, 200)
  assert.deepEqual(status.body.repo, { path: linked, name: 'branch checkout' })
  assert.equal(status.body.branch.name, 'topic/preview')
  for (const capability of ['sync', 'branchSwitch', 'branchOps', 'tagOps', 'commitOps']) {
    assert.equal(status.body.capabilities[capability], false, capability)
    assert.equal(listing.body.repositories[0].capabilities[capability], true, capability)
  }
  assert.equal(status.body.capabilities.untracked, true)
  assert.deepEqual(Object.fromEntries(Object.entries(status.body.groups).map(([group, files]) => [group, files.map(file => file.path)])), {
    staged: ['tracked.txt'], unstaged: ['tracked.txt'], untracked: ['drafts/'],
  })
  const drafts = await call(handlers.untracked, route('/api/vcs.untracked', { ...target, path: 'drafts/' }))
  assert.deepEqual(drafts.body.entries, [{ name: 'note.txt', path: 'drafts/note.txt', type: 'file' }])
  for (const [scope, path, line] of [
    ['staged', 'tracked.txt', '+preview index'],
    ['unstaged', 'tracked.txt', '+preview worktree'],
    ['untracked', 'drafts/note.txt', '+preview note'],
  ]) {
    const diff = await call(handlers.diff, route('/api/vcs.diff', { ...target, scope, path }))
    assert.equal(diff.status, 200)
    assert.equal(diff.body.path, path)
    assert.deepEqual(diff.body.hunks.flatMap(hunk => hunk.lines.filter(line => line.startsWith('+'))), [line])
  }
  const { body: log } = await call(handlers.log, route('/api/vcs.log', target))
  assert.equal(log.commits[0].sha, linkedHead, 'HEAD is the sibling tree’s HEAD')
  const { body: commit } = await call(handlers.commit, route('/api/vcs.commit', { ...target, sha: linkedHead }))
  assert.equal(commit.commit.subject, 'linked head')
  assert.deepEqual([snapshot(source), snapshot(linked)], before)
})

test('worktree selection refuses stale and foreign roots, escapes, and every write route', async t => {
  const { root, source, linked, repo, handlers } = linkedWorktreeFixture(t)
  const unrelated = join(root, 'unrelated')
  const missing = join(root, 'missing')
  const replaced = join(root, 'replaced')
  initRepo(unrelated)
  git(source, ['worktree', 'add', '-qb', 'missing', missing])
  rmSync(missing, { recursive: true })
  git(source, ['worktree', 'add', '-qb', 'replaced', replaced])
  renameSync(replaced, join(root, 'moved'))
  initRepo(replaced)
  writeFileSync(join(unrelated, 'outside.txt'), 'outside\n')
  symlinkSync(join(unrelated, 'outside.txt'), join(linked, 'escape.txt'))

  const listed = await call(handlers.repositories, route('/api/vcs.repositories', { sessionId: 'source' }))
  assert.deepEqual(listed.body.repositories[0].worktrees.map(entry => entry.path), [source, linked])
  for (const query of [
    { ...repo, worktree: unrelated }, { ...repo, worktree: missing }, { ...repo, worktree: replaced },
    { ...repo, worktree: source }, { ...repo, worktree: 'relative' }, { ...repo, worktree: '' },
    { ...repo, repo: unrelated, worktree: linked }, { ...repo, repo: linked },
  ]) {
    const denied = await call(handlers.status, route('/api/vcs.status', query))
    assert.equal(denied.status, 400, JSON.stringify(query))
    assert.equal(denied.body.error.code, 'not-a-repo')
  }
  const escaped = await call(handlers.diff, route('/api/vcs.diff', { ...repo, worktree: linked, scope: 'untracked', path: 'escape.txt' }))
  assert.equal(escaped.status, 400)
  assert.equal(escaped.body.error.code, 'bad-request')

  const before = [git(source, ['symbolic-ref', 'HEAD']), git(linked, ['symbolic-ref', 'HEAD'])]
  for (const [handler, path, body] of [
    [handlers.fetch, '/api/vcs.fetch', { mode: 'manual' }],
    [handlers.sync, '/api/vcs.sync', {}],
    [handlers.switchBranch, '/api/vcs.switch', { branch: 'topic/preview' }],
    [handlers.branchOp, '/api/vcs.branch', { action: 'rename', branch: 'main', name: 'renamed' }],
    [handlers.tagOp, '/api/vcs.tag', { action: 'delete', tag: 'v1' }],
    [handlers.commitOp, '/api/vcs.commit-op', { action: 'checkout', sha: git(source, ['rev-parse', 'HEAD']) }],
  ]) {
    for (const [url, target, expected] of [
      [path, { ...repo, worktree: linked }, 'forbidden'],
      [route(path, { worktree: linked }), repo, 'forbidden'],
      [path, { ...repo, repo: linked }, 'not-a-repo'],
    ]) {
      const answer = await handler(new Request(`http://127.0.0.1${url}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...target, ...body }),
      }))
      assert.equal(answer.status, expected === 'forbidden' ? 403 : 400, path)
      assert.equal((await answer.json()).error.code, expected, path)
    }
  }
  assert.deepEqual([git(source, ['symbolic-ref', 'HEAD']), git(linked, ['symbolic-ref', 'HEAD'])], before)
  assert.equal(git(source, ['branch', '--list', 'renamed']), '')
})

test('selected history walks divergent HEADs once and all history includes unselected refs', async t => {
  const { root, source, linked, repo, handlers } = linkedWorktreeFixture(t)
  const common = git(source, ['rev-parse', 'HEAD'])
  const commit = (cwd, name) => {
    git(cwd, ['commit', '--allow-empty', '-qm', name])
    return git(cwd, ['rev-parse', 'HEAD'])
  }
  const mainHead = commit(source, 'main-only')
  const linkedHead = commit(linked, 'linked-only')
  const duplicate = join(root, 'same linked HEAD')
  const detached = join(root, 'unselected')
  const unrelated = join(root, 'foreign')
  git(source, ['worktree', 'add', '-q', '--detach', duplicate, linkedHead])
  git(source, ['worktree', 'add', '-q', '--detach', detached, common])
  const unselectedHead = commit(detached, 'unselected-only')
  initRepo(unrelated)
  const read = (params = {}) => call(handlers.log, route('/api/vcs.log', { ...repo, ...params }))
  const selection = { ref: 'HEAD', worktree: [source, linked, duplicate] }
  const selected = await read(selection)
  assert.equal(selected.status, 200)
  assert.equal(selected.body.commits.length, 3)
  assert.deepEqual(new Set(selected.body.commits.map(entry => entry.sha)), new Set([mainHead, linkedHead, common]))
  assert.deepEqual(Object.fromEntries(selected.body.worktreeHeads.map(tree => [tree.path, tree.head])), {
    [source]: mainHead, [linked]: linkedHead, [duplicate]: linkedHead,
  })
  assert.equal(selected.body.commits.at(-1).sha, common)
  const page = await read({ ...selection, limit: 2, skip: 1 })
  assert.deepEqual(page.body.commits.map(entry => entry.sha), selected.body.commits.slice(1).map(entry => entry.sha))
  const single = await read({ ref: 'HEAD', worktree: [linked] })
  assert.deepEqual(single.body.commits.map(entry => entry.sha), [linkedHead, common])
  const all = await read()
  assert.deepEqual(new Set(all.body.commits.map(entry => entry.sha)), new Set([mainHead, linkedHead, common, unselectedHead]))

  const denied = await read({ worktree: [source, unrelated] })
  assert.equal(denied.status, 400)
  assert.equal(denied.body.error.code, 'not-a-repo')
  for (const paths of [[source, `${source}/`], [source, '--all'], Array(52).fill(source)]) {
    const invalid = await read({ worktree: paths })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'bad-request')
  }
  const multipleStatus = await call(handlers.status, route('/api/vcs.status', { ...repo, ...selection }))
  assert.equal(multipleStatus.body.error.code, 'bad-request')
  assert.deepEqual([git(source, ['rev-parse', 'HEAD']), git(linked, ['rev-parse', 'HEAD'])], [mainHead, linkedHead])
})

test('status reports branch facts and all three groups with counts', async () => {
  const { status, body } = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-main', repo: mainPath }),
  )
  assert.equal(status, 200)
  assert.deepEqual(body.repo, { path: mainPath, name: 'main' })
  assert.deepEqual(body.branch, {
    name: 'main',
    oid: fixture.headSha,
    detached: false,
    unborn: false,
    upstream: null,
    ahead: 0,
    behind: 0,
  })
  assert.deepEqual(body.groups.staged, [
    { path: 'both.txt', status: 'M', added: 1, deleted: 0, partiallyStaged: true },
    { path: 'moved.txt', status: 'R', origPath: 'untouched.txt', added: 0, deleted: 0 },
    { path: 'staged.txt', status: 'A', added: 1, deleted: 0 },
  ])
  assert.deepEqual(body.groups.unstaged, [
    { path: 'both.txt', status: 'M', added: 1, deleted: 0, partiallyStaged: true },
    { path: 'image.bin', status: 'M', added: 0, deleted: 0, binary: true },
    { path: 'tracked.txt', status: 'M', added: 1, deleted: 1 },
  ])
  assert.deepEqual(body.groups.untracked, [
    { path: 'leak', status: 'U', untracked: true, added: 0, deleted: 0 },
    { path: 'scratch/', status: 'U', untracked: true, added: 0, deleted: 0, directory: true },
  ])
  assert.equal(body.truncated, false)
  assert.equal(body.total, 7)
  assert.equal(body.untrackedTotal, 2)
  // Two small text files, 5,001 lines beyond the diff line cap, and one streamed line.
  assert.equal(body.untrackedAdded, 5004)
})

test('untracked additions come from new-file diffs before staging, including a folded folder', async t => {
  const { linked, repo, handlers } = linkedWorktreeFixture(t)
  const target = { ...repo, worktree: linked }
  const readStatus = () => call(handlers.status, route('/api/vcs.status', target))
  const paths = ['draft.txt', 'notes/a.txt', 'notes/b.txt']
  writeFileSync(join(linked, 'tracked.txt'), 'base\ntracked addition\n')
  mkdirSync(join(linked, 'notes'))
  writeFileSync(join(linked, paths[0]), 'one\r\ntwo\r\nthree')
  writeFileSync(join(linked, paths[1]), 'one\ntwo\n')
  writeFileSync(join(linked, paths[2]), '\nlast')
  writeFileSync(join(linked, 'notes/empty.txt'), '')
  const before = gitRaw(linked, ['ls-files', '--stage', '-z'])

  const initial = await readStatus()
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.body.groups.untracked.map(entry => entry.path), ['draft.txt', 'notes/'])
  assert.equal(initial.body.untrackedAdded, 7)
  assert.equal(initial.body.groups.unstaged[0].added, 1)

  const lines = await Promise.all(paths.map(async path => {
    const diff = await call(handlers.diff, route('/api/vcs.diff', { ...target, scope: 'untracked', path }))
    assert.equal(diff.body.kind, 'text')
    return diff.body.hunks[0].newLines
  }))
  assert.deepEqual(lines, [3, 2, 2])
  assert.equal(gitRaw(linked, ['ls-files', '--stage', '-z']), before)

  git(linked, ['add', '--', paths[0]])
  const after = await readStatus()
  assert.equal(after.body.untrackedTotal, 1)
  assert.equal(after.body.untrackedAdded, 4)
  assert.deepEqual(after.body.groups.staged.map(entry => [entry.path, entry.added]), [['draft.txt', 3]])
  assert.equal(after.body.groups.unstaged[0].added, 1)
})

test('status reports an unavailable untracked line count without losing file entries', async () => {
  const denied = createHandlers(createHost({ fs: {
    ...fakeFs,
    readBytes: async () => { throw Object.assign(new Error('Unreadable file'), { code: 'FS_PERMISSION_DENIED' }) },
  } }))
  const { status, body } = await call(denied.status, route('/api/vcs.status', { sessionId: 's-unborn', repo: unbornPath }))
  assert.equal(status, 200)
  assert.equal(body.untrackedAdded, null)
  assert.equal(body.untrackedTotal, 1)
  assert.deepEqual(body.groups.untracked.map(entry => entry.path), ['first.txt'])
})

test('status reports an unborn branch and stays an empty history', async () => {
  const { status, body } = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-unborn', repo: unbornPath }),
  )
  assert.equal(status, 200)
  assert.deepEqual(body.branch, {
    name: 'main',
    oid: null,
    detached: false,
    unborn: true,
    upstream: null,
    ahead: 0,
    behind: 0,
  })
  assert.deepEqual(body.groups.staged, [])
  assert.deepEqual(body.groups.unstaged, [])
  assert.deepEqual(body.groups.untracked, [
    { path: 'first.txt', status: 'U', untracked: true, added: 0, deleted: 0 },
  ])
  assert.equal(body.total, 1)
})

test('status accepts a trailing-slash repository path echoed by the client', async () => {
  const { status } = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-main', repo: `${mainPath}/` }),
  )
  assert.equal(status, 200)
})

test('status refuses a repo query discovery did not offer', async () => {
  const fromPlain = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-plain', repo: mainPath }),
  )
  assert.equal(fromPlain.status, 400)
  assert.equal(fromPlain.body.error.code, 'not-a-repo')

  const arbitrary = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-main', repo: '/etc' }),
  )
  assert.equal(arbitrary.status, 400)
  assert.equal(arbitrary.body.error.code, 'not-a-repo')

  const missing = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-main' }),
  )
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'bad-request')
})

test('status refuses an unknown session', async () => {
  const { status, body } = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-missing', repo: mainPath }),
  )
  assert.equal(status, 409)
  assert.equal(body.error.code, 'no-session')
})

test('untracked lists direct children, filters ignored paths, and sorts', async () => {
  const { status, body } = await call(
    handlers.untracked,
    route('/api/vcs.untracked', { sessionId: 's-main', repo: mainPath, path: 'scratch/' }),
  )
  assert.equal(status, 200)
  assert.equal(body.path, 'scratch/')
  assert.equal(body.truncated, false)
  assert.deepEqual(body.entries, [
    { name: 'blob.bin', path: 'scratch/blob.bin', type: 'file' },
    { name: 'deep', path: 'scratch/deep', type: 'directory' },
    { name: 'huge.txt', path: 'scratch/huge.txt', type: 'file' },
    { name: 'large.txt', path: 'scratch/large.txt', type: 'file' },
    { name: 'notes.md', path: 'scratch/notes.md', type: 'file' },
  ])
})

test('untracked refuses paths that are not contained directories', async () => {
  const cases = [
    { path: 'scratch' },
    { path: '../outside/' },
    { path: '/etc/' },
    { path: 'leak/' },
    { path: 'scratch/notes.md/' },
    { path: 'scratch//' },
  ]
  for (const params of cases) {
    const { status, body } = await call(
      handlers.untracked,
      route('/api/vcs.untracked', { sessionId: 's-main', repo: mainPath, ...params }),
    )
    assert.ok(status === 400 || status === 404, `expected refusal for ${params.path}, got ${status}`)
    assert.equal(typeof body.error.code, 'string')
  }

  const missing = await call(
    handlers.untracked,
    route('/api/vcs.untracked', {
      sessionId: 's-main',
      repo: mainPath,
      path: 'nope/',
    }),
  )
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'not-found')
})

test('diff reports an unstaged text change', async () => {
  const { status, body } = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'unstaged',
      path: 'tracked.txt',
    }),
  )
  assert.equal(status, 200)
  const { fingerprint, indexOid, ...comparison } = body
  assert.match(indexOid, /^[\da-f]{40}$/u)
  assert.match(fingerprint, /^[\da-f]{64}$/u)
  assert.deepEqual(comparison, {
    kind: 'text',
    lineStaging: true,
    path: 'tracked.txt',
    before: true,
    after: true,
    hunks: [{
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 3,
      lines: [' one', '-two', '+TWO', ' three'],
    }],
  })
})

test('diff with oldPath keeps a staged rename instead of reading it as a new file', async () => {
  const renamed = await call(handlers.diff, route('/api/vcs.diff', {
    sessionId: 's-main',
    repo: mainPath,
    scope: 'staged',
    path: 'renamed.txt',
    oldPath: 'to-rename.txt',
  }))
  assert.equal(renamed.status, 200)
  assert.equal(renamed.body.kind, 'text')
  assert.equal(renamed.body.path, 'renamed.txt')
  assert.equal(renamed.body.before, true)
  assert.equal(renamed.body.after, true)
  assert.equal(renamed.body.hunks.length, 0)

  const escaped = await call(handlers.diff, route('/api/vcs.diff', {
    sessionId: 's-main',
    repo: mainPath,
    scope: 'staged',
    path: 'renamed.txt',
    oldPath: '../secret/secret.txt',
  }))
  assert.equal(escaped.status, 400)
})

test('diff reports a staged new file', async () => {
  const { status, body } = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'staged',
      path: 'staged.txt',
    }),
  )
  assert.equal(status, 200)
  const { fingerprint, indexOid, ...comparison } = body
  assert.match(indexOid, /^[\da-f]{40}$/u)
  assert.match(fingerprint, /^[\da-f]{64}$/u)
  assert.deepEqual(comparison, {
    kind: 'text',
    lineStaging: true,
    path: 'staged.txt',
    before: false,
    after: true,
    hunks: [{
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      lines: ['+staged'],
    }],
  })
})

test('diff shows both sides of the same file without mixing them', async () => {
  const staged = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'staged',
      path: 'both.txt',
    }),
  )
  assert.equal(staged.status, 200)
  assert.equal(staged.body.before, true)
  assert.equal(staged.body.after, true)
  assert.deepEqual(staged.body.hunks, [{
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 2,
    lines: [' both', '+staged'],
  }])

  const unstaged = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'unstaged',
      path: 'both.txt',
    }),
  )
  assert.equal(unstaged.status, 200)
  assert.match(staged.body.indexOid, /^[\da-f]{40}$/u)
  assert.equal(unstaged.body.indexOid, staged.body.indexOid)
  assert.deepEqual(unstaged.body.hunks, [{
    oldStart: 1,
    oldLines: 2,
    newStart: 1,
    newLines: 3,
    lines: [' both', ' staged', '+worktree'],
  }])
})

test('staged diff preserves a deletion when the worktree replaces the file with a directory', async t => {
  const { source, repo, handlers } = linkedWorktreeFixture(t)
  git(source, ['rm', '-q', '--', 'tracked.txt'])
  mkdirSync(join(source, 'tracked.txt'))
  writeFileSync(join(source, 'tracked.txt', 'new'), 'replacement\n')
  const { status, body } = await call(handlers.diff, route('/api/vcs.diff', { ...repo, scope: 'staged', path: 'tracked.txt' }))
  assert.equal(status, 200)
  assert.equal(body.before, true)
  assert.equal(body.after, false)
  assert.equal(body.indexOid, '0'.repeat(40))
  assert.deepEqual(body.hunks[0].lines, ['-base'])
})

test('diff reports an untracked text file as one all-additions hunk', async () => {
  const { status, body } = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'untracked',
      path: 'scratch/notes.md',
    }),
  )
  assert.equal(status, 200)
  const { fingerprint, ...comparison } = body
  assert.match(fingerprint, /^[\da-f]{64}$/u)
  assert.deepEqual(comparison, {
    kind: 'text',
    lineStaging: true,
    path: 'scratch/notes.md',
    before: false,
    after: true,
    hunks: [{
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      lines: ['+# notes'],
    }],
  })
})

test('diff reports binaries and oversized files instead of text', async () => {
  const binary = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'untracked',
      path: 'scratch/blob.bin',
    }),
  )
  assert.equal(binary.status, 200)
  assert.deepEqual(binary.body, { kind: 'binary', path: 'scratch/blob.bin' })

  const unstagedBinary = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'unstaged',
      path: 'image.bin',
    }),
  )
  assert.deepEqual(unstagedBinary.body, { kind: 'binary', path: 'image.bin' })

  const lineCapped = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'untracked',
      path: 'scratch/large.txt',
    }),
  )
  assert.deepEqual(lineCapped.body, { kind: 'oversized', path: 'scratch/large.txt' })

  const byteCapped = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'untracked',
      path: 'scratch/huge.txt',
    }),
  )
  assert.deepEqual(byteCapped.body, { kind: 'oversized', path: 'scratch/huge.txt' })
})

test('diff compares a commit with its first parent and a root commit with the empty tree', async () => {
  const normal = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'commit',
      path: 'tracked.txt',
      rev: fixture.headSha,
    }),
  )
  assert.equal(normal.status, 200)
  assert.equal(normal.body.before, true)
  assert.equal(normal.body.after, true)
  assert.deepEqual(normal.body.hunks[0].lines, [' one', ' two', '+three'])

  const root = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'commit',
      path: 'tracked.txt',
      rev: fixture.rootSha,
    }),
  )
  assert.equal(root.body.before, false)
  assert.equal(root.body.after, true)
  assert.deepEqual(root.body.hunks[0].lines, ['+one', '+two'])

  const deleted = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'commit',
      path: 'to-delete.txt',
      rev: fixture.headSha,
    }),
  )
  assert.equal(deleted.body.before, true)
  assert.equal(deleted.body.after, false)
  assert.deepEqual(deleted.body.hunks[0].lines, ['-d'])

  const binary = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'commit',
      path: 'image.bin',
      rev: fixture.rootSha,
    }),
  )
  assert.deepEqual(binary.body, { kind: 'binary', path: 'image.bin' })
})

test('diff rejects escapes, invalid scopes, bad revisions, and missing files', async () => {
  const base = { sessionId: 's-main', repo: mainPath }
  const cases = [
    [{ ...base, scope: 'worktree', path: 'tracked.txt' }, 400],
    [{ ...base, scope: 'unstaged', path: '../secret/secret.txt' }, 400],
    [{ ...base, scope: 'unstaged', path: '/etc/passwd' }, 400],
    [{ ...base, scope: 'unstaged', path: '-rf.txt' }, 400],
    [{ ...base, scope: 'unstaged', path: 'leak/secret.txt' }, 400],
    [{ ...base, scope: 'unstaged', path: 'scratch' }, 400],
    [{ ...base, scope: 'untracked', path: 'scratch/deep' }, 400],
    [{ ...base, scope: 'unstaged', path: 'nope.txt' }, 404],
    [{ ...base, scope: 'staged', path: 'nope.txt' }, 404],
    [{ ...base, scope: 'commit', path: 'tracked.txt' }, 400],
    [{ ...base, scope: 'commit', path: 'tracked.txt', rev: 'zzzzzzz' }, 400],
    [{ ...base, scope: 'commit', path: 'tracked.txt', rev: 'f'.repeat(40) }, 404],
    [{ ...base, scope: 'commit', path: 'nope.txt', rev: fixture.headSha }, 404],
  ]
  for (const [params, expected] of cases) {
    const { status } = await call(handlers.diff, route('/api/vcs.diff', params))
    assert.equal(status, expected, `expected ${expected} for ${JSON.stringify(params)}`)
  }

  // A path that looks like pathspec magic must not widen the comparison; the
  // literal pathspec makes it a nonexistent file instead of a repository-wide diff.
  const magic = await call(
    handlers.diff,
    route('/api/vcs.diff', { ...base, scope: 'unstaged', path: ':(glob)*' }),
  )
  assert.equal(magic.status, 404)
})

test('log pages HEAD and all history with parsed refs and times', async () => {
  const head = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-main', repo: mainPath, ref: 'HEAD', limit: 1 }),
  )
  assert.equal(head.status, 200)
  assert.equal(head.body.commits.length, 1)
  assert.equal(head.body.commits[0].sha, fixture.headSha)
  assert.deepEqual(head.body.commits[0].parents, [fixture.rootSha])
  assert.deepEqual(head.body.commits[0].refs, [
    { name: 'main', kind: 'branch', current: true },
  ])
  assert.equal(head.body.commits[0].author, 'Test User')
  assert.equal(typeof head.body.commits[0].authorTime, 'number')
  assert.equal(head.body.commits[0].subject, 'second commit')
  assert.equal(head.body.truncated, false)
  assert.equal(head.body.nextSkip, 1)

  const all = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-main', repo: mainPath, ref: 'all', limit: 10 }),
  )
  assert.equal(all.body.commits.length, 2)
  assert.equal(all.body.nextSkip, 2)

  const secondPage = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-main', repo: mainPath, skip: 1, limit: 10 }),
  )
  assert.equal(secondPage.body.commits.length, 1)
  assert.equal(secondPage.body.commits[0].sha, fixture.rootSha)

  const clamped = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-main', repo: mainPath, limit: 0 }),
  )
  assert.equal(clamped.body.commits.length, 1)
})

test('log answers an unborn branch with an empty page', async () => {
  const empty = { commits: [], truncated: false, nextSkip: null, stashes: [], stashesTruncated: false }
  const { status, body } = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-unborn', repo: unbornPath }),
  )
  assert.equal(status, 200)
  assert.deepEqual(body, empty)

  const head = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-unborn', repo: unbornPath, ref: 'HEAD' }),
  )
  assert.equal(head.status, 200)
  assert.deepEqual(head.body, empty)

  const all = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-unborn', repo: unbornPath, ref: 'all' }),
  )
  assert.deepEqual(all.body, empty)
})

test('log rejects unknown refs and malformed paging values', async () => {
  const base = { sessionId: 's-main', repo: mainPath }
  for (const params of [
    { ...base, ref: 'main' },
    { ...base, limit: 'seven' },
    { ...base, skip: 'later' },
  ]) {
    const { status, body } = await call(handlers.log, route('/api/vcs.log', params))
    assert.equal(status, 400)
    assert.equal(body.error.code, 'bad-request')
  }
})

test('commit returns metadata, refs, and a stat-ed file list', async () => {
  const { status, body } = await call(
    handlers.commit,
    route('/api/vcs.commit', { sessionId: 's-main', repo: mainPath, sha: fixture.headSha }),
  )
  assert.equal(status, 200)
  assert.equal(body.truncated, false)
  assert.equal(body.commit.sha, fixture.headSha)
  assert.deepEqual(body.commit.parents, [fixture.rootSha])
  assert.deepEqual(body.commit.refs, [{ name: 'main', kind: 'branch', current: true }])
  assert.equal(body.commit.author, 'Test User')
  assert.equal(typeof body.commit.authorTime, 'number')
  assert.equal(body.commit.committer, 'Test User')
  assert.equal(typeof body.commit.committerTime, 'number')
  assert.equal(body.commit.subject, 'second commit')
  assert.equal(body.commit.message, 'second commit')

  const files = new Map(body.commit.files.map(file => [file.path, file]))
  assert.deepEqual(files.get('added.txt'), { path: 'added.txt', status: 'A', added: 1, deleted: 0, binary: false })
  assert.deepEqual(files.get('both.txt'), { path: 'both.txt', status: 'A', added: 1, deleted: 0, binary: false })
  assert.deepEqual(files.get('renamed.txt'), {
    path: 'renamed.txt',
    status: 'R',
    origPath: 'to-rename.txt',
    added: 0,
    deleted: 0,
    binary: false,
  })
  assert.deepEqual(files.get('to-delete.txt'), {
    path: 'to-delete.txt',
    status: 'D',
    added: 0,
    deleted: 1,
    binary: false,
  })
  assert.deepEqual(files.get('tracked.txt'), {
    path: 'tracked.txt',
    status: 'M',
    added: 1,
    deleted: 0,
    binary: false,
  })
  assert.equal(body.commit.files.length, 5)

  const shortSha = await call(
    handlers.commit,
    route('/api/vcs.commit', {
      sessionId: 's-main',
      repo: mainPath,
      sha: fixture.headSha.slice(0, 7),
    }),
  )
  assert.equal(shortSha.body.commit.sha, fixture.headSha)
})

test('commit reads a root commit and its binary file', async () => {
  const { body } = await call(
    handlers.commit,
    route('/api/vcs.commit', { sessionId: 's-main', repo: mainPath, sha: fixture.rootSha }),
  )
  assert.deepEqual(body.commit.parents, [])
  const files = new Map(body.commit.files.map(file => [file.path, file]))
  assert.equal(files.get('.gitignore').status, 'A')
  assert.deepEqual(files.get('image.bin'), {
    path: 'image.bin',
    status: 'A',
    added: 0,
    deleted: 0,
    binary: true,
  })
})

test('commit compares a merge commit against its first parent', async () => {
  const { status, body } = await call(
    handlers.commit,
    route('/api/vcs.commit', { sessionId: 's-merge', repo: mergePath, sha: fixture.mergeSha }),
  )
  assert.equal(status, 200)
  assert.deepEqual(body.commit.parents, [fixture.mergeFirstParent, fixture.mergeSecondParent])
  assert.equal(body.commit.subject, 'merge side')
  assert.deepEqual(body.commit.refs, [{ name: 'main', kind: 'branch', current: true }])
  // Without an explicit two-tree diff, `git diff-tree <merge>` prints nothing;
  // the first-parent comparison is what makes the changed file appear.
  assert.deepEqual(body.commit.files, [
    { path: 'side.txt', status: 'A', added: 1, deleted: 0, binary: false },
  ])
  assert.equal(body.truncated, false)

  const single = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      sessionId: 's-merge',
      repo: mergePath,
      scope: 'commit',
      path: 'side.txt',
      rev: fixture.mergeSha,
    }),
  )
  assert.equal(single.status, 200)
  assert.equal(single.body.before, false)
  assert.equal(single.body.after, true)
  assert.deepEqual(single.body.hunks[0].lines, ['+side'])
})

test('diff and commit detail run git comparisons with --no-ext-diff', async () => {
  const argvSeen = []
  const recording = createHandlers(createHost({
    subprocess: {
      resolveExecutable: command => fakeSubprocess.resolveExecutable(command),
      spawn(spec) {
        argvSeen.push(spec.argv)
        return fakeSubprocess.spawn(spec)
      },
    },
  }))

  await call(
    recording.commit,
    route('/api/vcs.commit', { sessionId: 's-main', repo: mainPath, sha: fixture.headSha }),
  )
  const diffTree = argvSeen.filter(argv => argv.includes('diff-tree'))
  assert.equal(diffTree.length, 2)
  for (const argv of diffTree) {
    assert.ok(argv.includes('--no-ext-diff'), `diff-tree without --no-ext-diff: ${argv.join(' ')}`)
  }

  argvSeen.length = 0
  await call(
    recording.diff,
    route('/api/vcs.diff', {
      sessionId: 's-main',
      repo: mainPath,
      scope: 'unstaged',
      path: 'tracked.txt',
    }),
  )
  const diff = argvSeen.find(argv => argv.includes('diff'))
  assert.notEqual(diff, undefined)
  assert.ok(diff.includes('--no-ext-diff'), `diff without --no-ext-diff: ${diff.join(' ')}`)
})

test('commit rejects malformed and unknown ids', async () => {
  const base = { sessionId: 's-main', repo: mainPath }
  const malformed = await call(
    handlers.commit,
    route('/api/vcs.commit', { ...base, sha: 'not-a-sha' }),
  )
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.error.code, 'bad-request')

  const unknown = await call(
    handlers.commit,
    route('/api/vcs.commit', { ...base, sha: 'f'.repeat(40) }),
  )
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.error.code, 'not-found')
})

test('a host without git still lists the repository and answers vcs-missing', async () => {
  const missing = createHandlers(createHost({
    subprocess: {
      resolveExecutable: async () => {
        throw new Error('git is not installed')
      },
    },
  }))
  const repositories = await call(
    missing.repositories,
    route('/api/vcs.repositories', { sessionId: 's-main' }),
  )
  assert.equal(repositories.status, 200)
  assert.equal(repositories.body.repositories[0].vcs, 'git')

  const status = await call(
    missing.status,
    route('/api/vcs.status', { sessionId: 's-main', repo: mainPath }),
  )
  assert.equal(status.status, 503)
  assert.equal(status.body.error.code, 'vcs-missing')

  const log = await call(
    missing.log,
    route('/api/vcs.log', { sessionId: 's-main', repo: mainPath }),
  )
  assert.equal(log.status, 503)
  assert.equal(log.body.error.code, 'vcs-missing')
})

test('a capped git stdout becomes output-too-large', async () => {
  const lossyHandle = {
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    collected: {
      stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: true }) },
      stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
    },
    done: Promise.resolve({ exitCode: 0, signal: null }),
    terminate() {},
    waitForExit: async () => true,
  }
  const capped = createHandlers(createHost({
    subprocess: {
      resolveExecutable: command => fakeSubprocess.resolveExecutable(command),
      spawn(spec) {
        if (spec.argv.includes('status')) return lossyHandle
        return fakeSubprocess.spawn(spec)
      },
    },
  }))
  const { status, body } = await call(
    capped.status,
    route('/api/vcs.status', { sessionId: 's-main', repo: mainPath }),
  )
  assert.equal(status, 413)
  assert.equal(body.error.code, 'output-too-large')
})


test('repositories identifies a Jujutsu workspace and exposes its capabilities', { skip: !HAS_JJ }, async () => {
  const { status, body } = await call(
    handlers.repositories,
    route('/api/vcs.repositories', { sessionId: 's-jj' }),
  )
  assert.equal(status, 200)
  const repo = body.repositories.find(candidate => candidate.path === jjPath)
  assert.ok(repo)
  assert.equal(repo.vcs, 'jujutsu')
  assert.equal(repo.capabilities.workingCopy, 'commit')
  assert.equal(repo.capabilities.branchSwitch, false)
  assert.equal(repo.capabilities.branchOps, false)
  assert.equal(repo.capabilities.tagOps, false)
  assert.equal(repo.capabilities.commitOps, false)
  assert.deepEqual(repo.capabilities.ranges.map(range => range.value), ['all', '@'])
  assert.equal(repo.capabilities.defaultRange, 'all')
})

test('Jujutsu status reports the working-copy commit and its summary', { skip: !HAS_JJ }, async () => {
  const { status, body } = await call(
    handlers.status,
    route('/api/vcs.status', { sessionId: 's-jj', repo: jjPath }),
  )
  assert.equal(status, 200)
  assert.equal(body.vcs, 'jujutsu')
  assert.equal(body.capabilities.workingCopy, 'commit')
  assert.equal(body.branch, null)
  assert.equal(body.defaultNode, '@')
  assert.deepEqual(body.groups, {})
  assert.equal(body.workingCopy.node, '@')
  assert.equal(body.workingCopy.commitId, fixture.jjHeadSha)
  assert.ok(body.workingCopy.changeId.length > 0)
  assert.equal(body.workingCopy.subject, 'second commit')
  assert.deepEqual(body.workingCopy.parents, [fixture.jjParentSha])
  assert.ok(body.workingCopy.refs.some(reference => reference.kind === 'bookmark' && reference.name === 'feature'))
  assert.equal(body.workingCopy.summary.changed, 5)
  assert.ok(body.workingCopy.summary.added > 0)
  assert.ok(body.workingCopy.summary.deleted > 0)
})

test('Jujutsu log pages the working copy and all visible history', { skip: !HAS_JJ }, async () => {
  const first = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-jj', repo: jjPath }),
  )
  assert.equal(first.status, 200)
  assert.equal(first.body.commits.length, 2)
  assert.equal(first.body.commits[0].sha, fixture.jjHeadSha)
  assert.equal(first.body.commits[0].workingCopy, true)
  assert.equal(first.body.commits[0].subject, 'second commit')
  assert.ok(first.body.commits[0].changeId.length > 0)
  assert.ok(first.body.commits[0].refs.some(reference => reference.kind === 'bookmark' && reference.name === 'feature'))
  assert.equal(first.body.commits[1].sha, fixture.jjParentSha)
  assert.equal(first.body.commits[1].workingCopy, false)
  assert.ok(first.body.commits[1].refs.some(reference => reference.kind === 'bookmark' && reference.name === 'main'))
  assert.deepEqual(first.body.commits[1].parents, [])
  assert.equal(first.body.nextSkip, 2)

  const secondPage = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-jj', repo: jjPath, skip: 1, limit: 1 }),
  )
  assert.equal(secondPage.body.commits.length, 1)
  assert.equal(secondPage.body.commits[0].sha, fixture.jjParentSha)

  const all = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-jj', repo: jjPath, ref: 'all' }),
  )
  assert.equal(all.body.commits.length, 2)

  const wrongRange = await call(
    handlers.log,
    route('/api/vcs.log', { sessionId: 's-jj', repo: jjPath, ref: 'HEAD' }),
  )
  assert.equal(wrongRange.status, 400)
  assert.equal(wrongRange.body.error.code, 'bad-request')
})

function jjWorkspaceFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-jj-workspaces-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const source = join(root, 'source')
  const linked = join(root, 'preview dir')
  mkdirSync(source)
  jj(source, ['--config', 'git.colocate=false', 'git', 'init'])
  writeFileSync(join(source, 'tracked.txt'), 'base\n')
  jj(source, ['describe', '-m', 'parent'])
  jj(source, ['new', '-m', 'source work'])
  const add = (path, name) => jj(source, ['workspace', 'add', '--name', name, '-m', name, path])
  add(linked, 'review preview')
  const worktreeSessions = new Map([
    ['source', { header: { cwd: source } }],
    ['linked', { header: { cwd: linked } }],
  ])
  const host = createHost({ sessions: { get: id => worktreeSessions.get(id), list: () => [...worktreeSessions.values()] } })
  return { root, source, linked, add, repo: { sessionId: 'source', repo: source }, handlers: createHandlers(host) }
}

const recordedJjHead = cwd => jj(cwd, ['--ignore-working-copy', 'log', '-r', '@', '--no-graph', '-T', 'commit_id'])

test('registered Jujutsu workspaces share one history and keep their own snapshots and diffs', { skip: !HAS_JJ_WORKSPACE_ROOTS }, async t => {
  const { source, linked, add, repo, handlers } = jjWorkspaceFixture(t)
  const direct = join(source, 'nested')
  add(direct, 'nested')
  const oldSource = recordedJjHead(source)
  const oldLinked = recordedJjHead(linked)
  const nested = recordedJjHead(direct)
  writeFileSync(join(source, 'tracked.txt'), 'base\nsource only\n')
  writeFileSync(join(linked, 'tracked.txt'), 'base\npreview only\n')

  const list = sessionId => call(handlers.repositories, route('/api/vcs.repositories', { sessionId }))
  const listing = await list('source')
  assert.equal(listing.status, 200)
  assert.deepEqual(listing.body.repositories.map(entry => entry.path), [source], 'same store collapses the directly discovered workspace')
  const worktrees = listing.body.repositories[0].worktrees
  assert.equal(worktrees[0].path, source)
  assert.deepEqual(worktrees.find(tree => tree.path === linked), { path: linked, name: 'review preview', head: oldLinked,
    primary: false, inUse: true, canRemove: false, canForget: false })
  assert.ok(worktrees.some(tree => tree.path === direct && tree.head === nested))
  const reverse = await list('linked')
  assert.equal(reverse.body.repositories[0].path, linked)
  assert.equal(reverse.body.repositories[0].worktrees[0].path, linked)
  assert.ok(reverse.body.repositories[0].worktrees.some(tree => tree.path === source))
  assert.deepEqual([recordedJjHead(source), recordedJjHead(linked)], [oldSource, oldLinked], 'discovery never snapshots')

  const status = options => call(handlers.status, route('/api/vcs.status', { ...repo, ...options }))
  const log = options => call(handlers.log, route('/api/vcs.log', { ...repo, ...options }))
  const preview = await status({ worktree: linked })
  assert.equal(preview.status, 200)
  assert.deepEqual(preview.body.repo, { name: 'review preview', path: linked })
  assert.equal(preview.body.defaultNode, '@')
  assert.equal(preview.body.workingCopy.summary.changed, 1)
  const linkedHead = preview.body.workingCopy.commitId
  assert.notEqual(linkedHead, oldLinked)
  const siblingOnly = await log({ ref: '@', worktree: [linked] })
  assert.equal(siblingOnly.status, 200)
  assert.deepEqual(siblingOnly.body.worktreeHeads, [{ path: linked, head: linkedHead }])
  assert.deepEqual(siblingOnly.body.commits.map(commit => commit.subject), ['review preview', 'parent'])
  const allWhilePreviewing = await log({ worktree: [linked] })
  assert.equal(allWhilePreviewing.status, 200)
  assert.ok(allWhilePreviewing.body.commits.some(commit => commit.sha === nested))
  const detail = await call(handlers.commit, route('/api/vcs.commit', { ...repo, sha: linkedHead }))
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body.commit.files.map(file => file.path), ['tracked.txt'])
  const compare = (rev, options = {}) => call(handlers.diff, route('/api/vcs.diff', {
    ...repo, scope: 'commit', rev, path: 'tracked.txt', ...options,
  }))
  const previewDiff = await compare(linkedHead)
  assert.equal(previewDiff.status, 200)
  assert.deepEqual(previewDiff.body.hunks.flatMap(hunk => hunk.lines), [' base', '+preview only'])
  assert.equal(recordedJjHead(source), oldSource, 'selected history and SHA-based reads do not snapshot an unchecked anchor')

  const base = await status()
  assert.equal(base.status, 200)
  const sourceHead = base.body.workingCopy.commitId
  const selection = { ref: '@', worktree: [source, linked] }
  const both = await log(selection)
  assert.equal(both.status, 200)
  assert.equal(both.body.commits.length, 3, 'the shared parent is not duplicated')
  assert.deepEqual(new Set(both.body.commits.map(commit => commit.subject)), new Set(['source work', 'review preview', 'parent']))
  assert.deepEqual(Object.fromEntries(both.body.worktreeHeads.map(tree => [tree.path, tree.head])), {
    [source]: sourceHead, [linked]: linkedHead,
  })
  const page = await log({ ...selection, limit: 2, skip: 1 })
  assert.deepEqual(page.body.commits, both.body.commits.slice(1))
  assert.deepEqual(page.body.worktreeHeads, both.body.worktreeHeads)
  assert.deepEqual((await compare(sourceHead)).body.hunks.flatMap(hunk => hunk.lines), [' base', '+source only'])
  assert.deepEqual((await compare('@', { worktree: linked })).body.hunks, previewDiff.body.hunks)
})

test('Jujutsu previews refuse missing and unrelated workspace roots, and stay read-only', { skip: !HAS_JJ_WORKSPACE_ROOTS }, async t => {
  const { root, source, linked, add, repo, handlers } = jjWorkspaceFixture(t)
  const missing = join(root, 'missing')
  const replaced = join(root, 'replaced')
  const wrongWorkspace = join(root, 'wrong-workspace')
  const moved = join(root, 'moved')
  add(missing, 'missing')
  add(replaced, 'replaced')
  add(wrongWorkspace, 'stay-registered')
  add(moved, 'move-me')
  rmSync(missing, { recursive: true })
  rmSync(replaced, { recursive: true })
  mkdirSync(replaced)
  jj(replaced, ['--config', 'git.colocate=false', 'git', 'init'])
  rmSync(wrongWorkspace, { recursive: true })
  // The replacement even shares the store, but it names a different workspace.
  renameSync(moved, wrongWorkspace)

  const listing = await call(handlers.repositories, route('/api/vcs.repositories', { sessionId: repo.sessionId }))
  assert.deepEqual(listing.body.repositories[0].worktrees.map(tree => tree.path), [source, linked])
  for (const path of [missing, replaced, wrongWorkspace, moved, source, 'relative']) {
    const denied = await call(handlers.status, route('/api/vcs.status', { ...repo, worktree: path }))
    assert.equal(denied.status, 400)
    assert.equal(denied.body.error.code, 'not-a-repo')
  }
  const invalid = await call(handlers.log, route('/api/vcs.log', { ...repo, worktree: [source, replaced] }))
  assert.equal(invalid.body.error.code, 'not-a-repo')
  const duplicate = await call(handlers.log, route('/api/vcs.log', { ...repo, worktree: [linked, `${linked}/`] }))
  assert.equal(duplicate.body.error.code, 'bad-request')
  const deniedWrite = await handlers.sync(new Request('http://127.0.0.1/api/vcs.sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...repo, worktree: linked }),
  }))
  assert.equal(deniedWrite.status, 403)
  assert.equal((await deniedWrite.json()).error.code, 'forbidden')
})

test('without the Jujutsu workspace template, the session still sees independently discovered roots', { skip: !HAS_JJ_WORKSPACE_ROOTS }, async t => {
  const { source, add, repo } = jjWorkspaceFixture(t)
  const direct = join(source, 'nested')
  add(direct, 'nested')
  const older = createHandlers(createHost({
    sessions: { get: id => id === repo.sessionId ? { header: { cwd: source } } : undefined },
    subprocess: {
      ...fakeSubprocess,
      spawn(spec) {
        if (spec.argv.includes('workspace') && spec.argv.includes('list')) {
          return { done: Promise.resolve({ exitCode: 1 }), collected: {} }
        }
        return fakeSubprocess.spawn(spec)
      },
    },
  }))
  const listing = await call(older.repositories, route('/api/vcs.repositories', { sessionId: repo.sessionId }))
  assert.equal(listing.status, 200)
  assert.deepEqual(listing.body.repositories.map(entry => [entry.path, entry.worktrees.map(tree => tree.path)]), [
    [source, [source]], [direct, [direct]],
  ])
  const history = await call(older.log, route('/api/vcs.log', repo))
  assert.equal(history.status, 200)
  assert.ok(history.body.commits.some(commit => commit.subject === 'source work' && commit.workingCopy === true))
  const selected = await call(older.log, route('/api/vcs.log', { ...repo, ref: '@' }))
  assert.equal(selected.status, 200)
  assert.equal(selected.body.commits[0].subject, 'source work')
  assert.equal(selected.body.commits[0].workingCopy, true)
})

test('Jujutsu commit detail carries change id, refs, and file stats', { skip: !HAS_JJ }, async () => {
  const workingCopy = await call(
    handlers.commit,
    route('/api/vcs.commit', { sessionId: 's-jj', repo: jjPath, sha: '@' }),
  )
  assert.equal(workingCopy.status, 200)
  assert.equal(workingCopy.body.commit.sha, fixture.jjHeadSha)
  assert.equal(workingCopy.body.commit.workingCopy, true)
  assert.ok(workingCopy.body.commit.changeId.length > 0)
  assert.equal(workingCopy.body.commit.subject, 'second commit')
  assert.equal(workingCopy.body.commit.message, 'second commit')
  assert.deepEqual(workingCopy.body.commit.parents, [fixture.jjParentSha])

  const files = new Map(workingCopy.body.commit.files.map(file => [file.path, file]))
  assert.deepEqual(files.get('tracked.txt'), {
    path: 'tracked.txt', status: 'M', added: 1, deleted: 0, binary: false,
  })
  assert.deepEqual(files.get('renamed.txt'), {
    path: 'renamed.txt', status: 'R', origPath: 'to-rename.txt', added: 0, deleted: 0, binary: false,
  })
  assert.deepEqual(files.get('to-delete.txt'), {
    path: 'to-delete.txt', status: 'D', added: 0, deleted: 1, binary: false,
  })
  assert.deepEqual(files.get('added.txt'), {
    path: 'added.txt', status: 'A', added: 1, deleted: 0, binary: false,
  })
  assert.equal(files.get('image.bin').status, 'M')

  const parent = await call(
    handlers.commit,
    route('/api/vcs.commit', { sessionId: 's-jj', repo: jjPath, sha: fixture.jjParentSha }),
  )
  assert.equal(parent.body.commit.workingCopy, false)
  assert.equal(parent.body.commit.subject, 'initial commit')
  assert.ok(parent.body.commit.refs.some(reference => reference.kind === 'bookmark' && reference.name === 'main'))
  assert.ok(parent.body.commit.files.some(file => file.path === 'tracked.txt' && file.status === 'A'))
})

test('Jujutsu diff reads text, renames, binaries, and missing files', { skip: !HAS_JJ }, async () => {
  const base = { sessionId: 's-jj', repo: jjPath, scope: 'commit', rev: '@' }
  const text = await call(
    handlers.diff,
    route('/api/vcs.diff', { ...base, path: 'tracked.txt' }),
  )
  assert.equal(text.status, 200)
  assert.equal(text.body.kind, 'text')
  assert.deepEqual(text.body.hunks[0].lines, [' one', ' two', '+three'])

  const renamed = await call(
    handlers.diff,
    route('/api/vcs.diff', {
      ...base, path: 'renamed.txt', oldPath: 'to-rename.txt',
    }),
  )
  assert.equal(renamed.status, 200)
  assert.equal(renamed.body.kind, 'text')
  assert.deepEqual(renamed.body.hunks, [])

  const binary = await call(
    handlers.diff,
    route('/api/vcs.diff', { ...base, path: 'image.bin' }),
  )
  assert.equal(binary.status, 200)
  assert.deepEqual(binary.body, { kind: 'binary', path: 'image.bin' })

  const missing = await call(
    handlers.diff,
    route('/api/vcs.diff', { ...base, path: 'not-here.txt' }),
  )
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'not-found')

  const wrongScope = await call(
    handlers.diff,
    route('/api/vcs.diff', { ...base, scope: 'unstaged', path: 'tracked.txt' }),
  )
  assert.equal(wrongScope.status, 400)

  const wrongRev = await call(
    handlers.diff,
    route('/api/vcs.diff', { ...base, rev: 'main', path: 'tracked.txt' }),
  )
  assert.equal(wrongRev.status, 400)

  const escaped = await call(
    handlers.diff,
    route('/api/vcs.diff', { ...base, path: '../secret/secret.txt' }),
  )
  assert.equal(escaped.status, 400)

  const untracked = await call(
    handlers.untracked,
    route('/api/vcs.untracked', { sessionId: 's-jj', repo: jjPath, path: 'dir/' }),
  )
  assert.equal(untracked.status, 400)
  assert.equal(untracked.body.error.code, 'bad-request')
})

test('a host without jj answers vcs-missing only when reading', { skip: !HAS_JJ }, async () => {
  const missing = createHandlers(createHost({
    subprocess: {
      resolveExecutable: async (command, _options, _signal) => {
        if (command === 'jj') throw new Error('jj is not installed')
        return fakeSubprocess.resolveExecutable(command)
      },
    },
  }))
  const repositories = await call(
    missing.repositories,
    route('/api/vcs.repositories', { sessionId: 's-jj' }),
  )
  assert.equal(repositories.status, 200)
  assert.ok(repositories.body.repositories.some(repository => repository.vcs === 'jujutsu'))

  const status = await call(
    missing.status,
    route('/api/vcs.status', { sessionId: 's-jj', repo: jjPath }),
  )
  assert.equal(status.status, 503)
  assert.equal(status.body.error.code, 'vcs-missing')
})

test('Jujutsu reads keep the working-copy commit unchanged', { skip: !HAS_JJ }, async () => {
  jj(jjPath, ['status'])
  const before = jj(jjPath, ['log', '-r', '@', '--no-graph', '-T', 'commit_id'])
  const beforeFile = (await readFile(join(jjPath, 'tracked.txt'), 'utf8'))
  const repository = { sessionId: 's-jj', repo: jjPath }
  await call(handlers.status, route('/api/vcs.status', repository))
  await call(handlers.log, route('/api/vcs.log', repository))
  await call(handlers.commit, route('/api/vcs.commit', { ...repository, sha: '@' }))
  await call(handlers.diff, route('/api/vcs.diff', { ...repository, scope: 'commit', rev: '@', path: 'tracked.txt' }))
  const after = jj(jjPath, ['log', '-r', '@', '--no-graph', '-T', 'commit_id'])
  const afterFile = (await readFile(join(jjPath, 'tracked.txt'), 'utf8'))
  assert.equal(after, before)
  assert.equal(afterFile, beforeFile)
})

test('Jujutsu status snapshots on manual refresh and leaves operation heads untouched on a readonly refresh', { skip: !HAS_JJ }, async () => {
  const before = recordedJjHead(jjPath)
  const recordedOperation = () => jj(jjPath, ['--ignore-working-copy', 'op', 'log', '--no-graph', '-n', '1', '-T', 'id'])
  const operation = recordedOperation()
  writeFileSync(join(jjPath, 'late.txt'), 'late\n')
  try {
    const readonly = await call(
      handlers.status,
      route('/api/vcs.status', { sessionId: 's-jj', repo: jjPath, readOnly: 1 }),
    )
    assert.equal(readonly.status, 200)
    assert.equal(readonly.body.workingCopy.commitId, before)
    assert.equal(recordedOperation(), operation)

    const { status, body } = await call(
      handlers.status,
      route('/api/vcs.status', { sessionId: 's-jj', repo: jjPath }),
    )
    assert.equal(status, 200)
    assert.equal(body.workingCopy.summary.changed, 6)
    const first = body.workingCopy.commitId
    const again = await call(
      handlers.status,
      route('/api/vcs.status', { sessionId: 's-jj', repo: jjPath }),
    )
    assert.equal(again.body.workingCopy.summary.changed, 6)
    assert.equal(again.body.workingCopy.commitId, first)
  } finally {
    rmSync(join(jjPath, 'late.txt'), { force: true })
    jj(jjPath, ['status'])
  }
})

test('Jujutsu shared snapshot survives one caller aborting and cancels when all callers abort', { skip: !HAS_JJ }, async () => {
  let snapshots = 0
  let snapshotAborted = 0
  let releaseSnapshot = null
  const delayedHandlers = createHandlers(createHost({
    subprocess: {
      resolveExecutable: fakeSubprocess.resolveExecutable,
      spawn(spec) {
        const isSnapshot = spec.argv.includes('commit_id') && !spec.argv.includes('--ignore-working-copy')
        const handle = fakeSubprocess.spawn(spec)
        if (!isSnapshot) return handle
        snapshots += 1
        spec.signal?.addEventListener('abort', () => { snapshotAborted += 1 }, { once: true })
        const gate = new Promise(resolve => { releaseSnapshot = resolve })
        return {
          ...handle,
          done: Promise.all([handle.done, gate]).then(([outcome]) => outcome),
        }
      },
    },
  }))

  // Caller 1 (e.g. TurnTail status) starts snapshotting; Caller 2 (VcsView log)
  // joins while the snapshot is still running; Caller 1 aborts on view switch.
  const firstAbort = new AbortController()
  const secondAbort = new AbortController()
  const firstPromise = delayedHandlers.status(new Request(
    `http://127.0.0.1${route('/api/vcs.status', { sessionId: 's-jj', repo: jjPath })}`,
    { signal: firstAbort.signal },
  ))
  while (releaseSnapshot === null) await new Promise(resolve => { setTimeout(resolve, 5) })
  const secondPromise = delayedHandlers.log(new Request(
    `http://127.0.0.1${route('/api/vcs.log', { sessionId: 's-jj', repo: jjPath })}`,
    { signal: secondAbort.signal },
  ))
  await new Promise(resolve => { setTimeout(resolve, 15) })

  firstAbort.abort()
  await assert.rejects(firstPromise, error => error?.name === 'AbortError')
  assert.equal(snapshotAborted, 0, 'the shared snapshot continues for the remaining caller')

  releaseSnapshot()
  const secondResponse = await secondPromise
  assert.equal(secondResponse.status, 200)
  const secondBody = await secondResponse.json()
  assert.equal(Array.isArray(secondBody.commits), true)
  assert.equal(snapshots, 1)

  // When the only waiting caller aborts, the snapshot subprocess is aborted and evicted.
  releaseSnapshot = null
  const loneAbort = new AbortController()
  const lonePromise = delayedHandlers.status(new Request(
    `http://127.0.0.1${route('/api/vcs.status', { sessionId: 's-jj', repo: jjPath })}`,
    { signal: loneAbort.signal },
  ))
  while (releaseSnapshot === null) await new Promise(resolve => { setTimeout(resolve, 5) })
  loneAbort.abort()
  releaseSnapshot()
  await assert.rejects(lonePromise, error => error?.name === 'AbortError')
  assert.equal(snapshotAborted, 1)
})

test('apply registers every GET and POST route inside the fence and honors enabled: false', async () => {
  const routes = []
  const ctx = {
    sessions: { get: id => sessions.get(id) },
    fs: fakeFs,
    subprocess: fakeSubprocess,
    effect(fn) {
      const dispose = fn()
      assert.equal(typeof dispose, 'function')
      return dispose
    },
    connection: {
      fetch: {
        register(r) {
          assert.ok(!routes.some(route => route.path === r.path), `Duplicate exact route: ${r.path}`)
          routes.push(r)
          return async () => {}
        },
      },
    },
  }

  apply(ctx, undefined)
  assert.deepEqual(routes.filter(r => r.path !== REPOSITORY_CONFIG_ROUTE && r.path !== REPOSITORY_PREVIEW_ROUTE).map(r => r.path), [
    '/api/vcs.repositories',
    '/api/vcs.repository-scan',
    '/api/vcs.overview',
    '/api/vcs.activity',
    '/api/vcs.watch',
    '/api/vcs.status',
    '/api/vcs.branches',
    '/api/vcs.remotes',
    '/api/vcs.untracked',
    '/api/vcs.diff',
    '/api/vcs.log',
    '/api/vcs.commit',
    '/api/vcs.stash',
    '/api/vcs.stash-check',
    '/api/vcs.turn',
    '/api/vcs.fetch',
    '/api/vcs.sync',
    '/api/vcs.switch',
    '/api/vcs.branch',
    '/api/vcs.tag',
    '/api/vcs.commit-op',
    '/api/vcs.worktree',
    '/api/vcs.stage',
    '/api/vcs.stage-history',
  ])
  assert.deepEqual(
    routes.filter(r => r.path === REPOSITORY_CONFIG_ROUTE || r.path === REPOSITORY_PREVIEW_ROUTE)
      .flatMap(r => r.methods.map(method => `${method} ${r.path}`)).sort(),
    [`GET ${REPOSITORY_CONFIG_ROUTE}`, `GET ${REPOSITORY_PREVIEW_ROUTE}`, `POST ${REPOSITORY_CONFIG_ROUTE}`],
  )
  const writePaths = new Set(['/api/vcs.fetch', '/api/vcs.sync', '/api/vcs.switch', '/api/vcs.branch', '/api/vcs.tag', '/api/vcs.commit-op', '/api/vcs.worktree', '/api/vcs.stage', '/api/vcs.stage-history'])
  for (const registered of routes) {
    if (registered.path === '/api/vcs.stash') {
      assert.deepEqual(registered.methods, ['GET', 'POST'])
    } else if (registered.path !== REPOSITORY_CONFIG_ROUTE && registered.path !== REPOSITORY_PREVIEW_ROUTE) {
      assert.deepEqual(registered.methods, writePaths.has(registered.path) ? ['POST'] : ['GET'])
    }
    assert.equal(registered.requestBody, 'buffered')
  }

  const statusRoute = routes.find(r => r.path === '/api/vcs.status')
  const response = await statusRoute.fetch(new Request(
    `http://127.0.0.1${route('/api/vcs.status', { sessionId: 's-main', repo: mainPath })}`,
  ))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')

  // A read stops with the browser; the write keeps going once it has started.
  const left = new AbortController()
  left.abort()
  await assert.rejects(
    statusRoute.fetch(new Request(
      `http://127.0.0.1${route('/api/vcs.status', { sessionId: 's-main', repo: mainPath })}`,
      { signal: left.signal },
    )),
    error => error.name === 'AbortError',
  )
  const fetchRoute = routes.find(r => r.path === '/api/vcs.fetch')
  const fetchRequest = mode => new Request('http://127.0.0.1/api/vcs.fetch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's-main', repo: mainPath, mode }),
    signal: left.signal,
  })
  await assert.rejects(fetchRoute.fetch(fetchRequest('auto')), { name: 'AbortError' })
  const manualFetch = await fetchRoute.fetch(fetchRequest('manual'))
  assert.equal(manualFetch.status, 409)
  const manualFetchBody = await manualFetch.json()
  assert.equal(manualFetchBody.error.code, 'no-remote')
  assert.match(manualFetchBody.error.message, /configured remote/u)

  const syncRoute = routes.find(r => r.path === '/api/vcs.sync')
  const syncResponse = await syncRoute.fetch(new Request('http://127.0.0.1/api/vcs.sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's-main', repo: mainPath }),
    signal: left.signal,
  }))
  assert.equal(syncResponse.status, 409)
  assert.equal((await syncResponse.json()).error.code, 'no-upstream')

  // A switch to the checked-out branch is a no-op, and the write ignores the
  // browser's abort like sync does.
  const switchRoute = routes.find(r => r.path === '/api/vcs.switch')
  const switchResponse = await switchRoute.fetch(new Request('http://127.0.0.1/api/vcs.switch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's-main', repo: mainPath, branch: 'main' }),
    signal: left.signal,
  }))
  assert.equal(switchResponse.status, 200)
  assert.deepEqual(await switchResponse.json(), { branch: 'main' })

  const disabled = []
  apply({
    ...ctx,
    connection: { fetch: { register: r => { disabled.push(r); return async () => {} } } },
  }, { enabled: false })
  assert.deepEqual(disabled, [])
})

test('normalizeConfig turns the feature off only for a literal enabled: false', () => {
  assert.deepEqual(normalizeConfig(undefined), { enabled: true })
  assert.deepEqual(normalizeConfig(null), { enabled: true })
  assert.deepEqual(normalizeConfig({}), { enabled: true })
  assert.deepEqual(normalizeConfig({ enabled: true }), { enabled: true })
  assert.deepEqual(normalizeConfig({ enabled: 'false' }), { enabled: true })
  assert.deepEqual(normalizeConfig({ enabled: 0 }), { enabled: true })
  assert.deepEqual(normalizeConfig({ enabled: false }), { enabled: false })
})

test('vcs.turn records each turn\'s active branch across switches, validates inputs, and cleans up', async () => {
  const repoDir = join(fixture.scratch, 'turn-branches')
  initRepo(repoDir)
  writeFileSync(join(repoDir, 'file.txt'), 'v1\n')
  git(repoDir, ['add', '-A'])
  git(repoDir, ['commit', '-qm', 'base'])

  const listeners = new Map()
  const turnSessions = new Map([
    ['s-turns', { id: 's-turns', header: { cwd: repoDir } }],
    ['s-unborn', { id: 's-unborn', header: { cwd: fixture.unborn } }],
    ['s-plain', { id: 's-plain', header: { cwd: fixture.plain } }],
    ['s-nocwd', { id: 's-nocwd', header: {} }],
  ])
  const summaries = new Map([
    ['s-turns:11', { turn: 1, cwd: repoDir, files: [{ path: 'file.txt', display: 'file.txt', added: 4, deleted: 1 }], total: 1, added: 4, deleted: 1, snapshot: { before: 'a', after: 'b' } }],
    ['s-turns:22', { turn: 2, cwd: repoDir, files: [], total: 3, added: 18, deleted: 5 }],
    ['s-turns:33', { turn: 3, cwd: repoDir, files: [], total: 2, added: 9, deleted: 0 }],
    ['s-plain:44', { turn: 1, cwd: fixture.plain, files: [], total: 1, added: 7, deleted: 0 }],
  ])

  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }
  const emitStopping = async (session, turn) => {
    for (const fn of listeners.get('agent/turn-stopping') ?? []) {
      const bail = await fn({ agent: { session }, turn })
      assert.equal(bail, undefined, 'agent/turn-stopping listener must not return a Cordis bail value')
    }
  }

  const host = {
    sessions: { get: id => turnSessions.get(id) },
    fs: fakeFs,
    subprocess: fakeSubprocess,
    on(name, fn) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(fn)
        if (index >= 0) list.splice(index, 1)
      }
    },
    // Cordis exposes optional services via ctx.get() while direct property read throws without inject.
    get(name) {
      if (name === 'workspaceChanges') {
        return {
          summary: (sessionId, seq) => summaries.get(`${sessionId}:${seq}`),
        }
      }
      return undefined
    },
    get workspaceChanges() {
      throw new Error('handlers must resolve workspaceChanges via ctx.get when present')
    },
  }

  const tracker = createTurnTracker(host)
  const detach = tracker.attach()
  const turnHandlers = createHandlers(host, { turnTracker: tracker })
  const session = turnSessions.get('s-turns')

  try {
    // Turn 1 runs on `main`.
    emit('session/event', session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    emit('session/event', session, { type: 'tool/result', seq: 10, data: { turn: 1, message: { isError: false } } })
    await emitStopping(session, 1)
    emit('session/event', session, { type: 'turn/end', seq: 12, data: { turn: 1 } })

    // Turn 2 checks out `feat/round-2` before stopping.
    git(repoDir, ['checkout', '-qb', 'feat/round-2'])
    emit('session/event', session, { type: 'turn/start', seq: 13, data: { turn: 2 } })
    emit('session/event', session, { type: 'tool/result', seq: 21, data: { turn: 2, message: { isError: false } } })
    await emitStopping(session, 2)
    emit('session/event', session, { type: 'turn/end', seq: 23, data: { turn: 2 } })

    // Turn 3 detaches HEAD and ends abruptly without `agent/turn-stopping`.
    git(repoDir, ['checkout', '-q', '--detach', 'HEAD'])
    emit('session/event', session, { type: 'turn/start', seq: 24, data: { turn: 3 } })
    emit('session/event', session, { type: 'tool/result', seq: 32, data: { turn: 3, message: { isError: false } } })
    emit('session/event', session, { type: 'turn/end', seq: 34, data: { turn: 3 } })

    // Turn 4 has a recorded head (`detached`) without a workspaceChanges summary.
    emit('session/event', session, { type: 'turn/start', seq: 35, data: { turn: 4 } })
    emit('session/event', session, { type: 'tool/result', seq: 36, data: { turn: 4, message: { isError: false } } })
    await emitStopping(session, 4)
    emit('session/event', session, { type: 'turn/end', seq: 37, data: { turn: 4 } })

    // Each turn keeps the branch on which that turn ran, and never leaks cwd/snapshot/files.
    const t1 = await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 1, seq: 11 }))
    assert.equal(t1.status, 200)
    assert.deepEqual(t1.body, {
      turn: 1,
      head: { kind: 'branch', name: 'main' },
      changed: 1,
      added: 4,
      deleted: 1,
      graphs: [{ path: realpathSync(repoDir), name: 'turn-branches', files: 1 }],
    })

    const t2 = await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 2, seq: 22 }))
    assert.equal(t2.status, 200)
    assert.deepEqual(t2.body, {
      turn: 2,
      head: { kind: 'branch', name: 'feat/round-2' },
      changed: 3,
      added: 18,
      deleted: 5,
    })

    const t3 = await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 3, seq: 33 }))
    assert.equal(t3.status, 200)
    assert.deepEqual(t3.body, {
      turn: 3,
      head: { kind: 'detached' },
      changed: 2,
      added: 9,
      deleted: 0,
    })

    const t4 = await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 4 }))
    assert.equal(t4.status, 200)
    assert.deepEqual(t4.body, {
      turn: 4,
      head: { kind: 'detached' },
      changed: null,
      added: null,
      deleted: null,
    })

    // Unborn repository records `unborn`; plain directory records `head: null`.
    const unbornSession = turnSessions.get('s-unborn')
    emit('session/event', unbornSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    emit('session/event', unbornSession, { type: 'tool/result', seq: 2, data: { turn: 1, message: { isError: false } } })
    await emitStopping(unbornSession, 1)
    const unborn = await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-unborn', turn: 1 }))
    assert.equal(unborn.status, 200)
    assert.deepEqual(unborn.body.head, { kind: 'unborn' })

    const plainSession = turnSessions.get('s-plain')
    emit('session/event', plainSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    emit('session/event', plainSession, { type: 'tool/result', seq: 2, data: { turn: 1, message: { isError: false } } })
    await emitStopping(plainSession, 1)
    const plain = await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-plain', turn: 1, seq: 44 }))
    assert.equal(plain.status, 200)
    assert.deepEqual(plain.body, { turn: 1, head: null, changed: 1, added: 7, deleted: 0 })

    // Validation & missing-turn refusals.
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { turn: 1 }))).status, 400)
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 'missing', turn: 1 }))).status, 409)
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-nocwd', turn: 1 }))).status, 409)
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 0 }))).status, 400)
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 1, seq: -1 }))).status, 400)
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 2, seq: 11 }))).status, 400)
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 99, seq: 999 }))).status, 404)

    // Session disposal clears recorded heads.
    summaries.clear()
    emit('session/disposed', session)
    assert.equal((await call(turnHandlers.turn, route('/api/vcs.turn', { sessionId: 's-turns', turn: 1 }))).status, 404)
  } finally {
    detach()
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('vcs.turn ranks recorded files by openable graphs and groups verified worktrees', async t => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-turn-graphs-')))
  t.after(() => { rmSync(scratch, { recursive: true, force: true }) })
  const cwd = join(scratch, 'workspace')
  const alpha = join(cwd, 'alpha')
  const nested = join(alpha, 'nested')
  const unlisted = join(alpha, 'unlisted')
  const beta = join(cwd, 'beta')
  const betaTree = join(scratch, 'beta-tree')
  const foreign = join(scratch, 'foreign')
  for (const path of [cwd, alpha, nested, unlisted, beta, foreign]) initRepo(path)
  git(beta, ['commit', '--allow-empty', '-qm', 'base'])
  git(beta, ['worktree', 'add', '-qb', 'sibling', betaTree])
  mkdirSync(join(cwd, '.dsh'))
  writeFileSync(join(cwd, '.dsh', 'vcs-panel.json'), JSON.stringify({ repositories: ['alpha/nested'] }))
  writeFileSync(join(cwd, 'unrelated-dirty.txt'), 'already dirty')
  const entries = ['beta/a', join(betaTree, 'deleted/folder/file'), 'alpha/nested/a', 'alpha/nested/b',
    'alpha/nested/a', 'alpha/own', 'alpha/unlisted/other', join(foreign, 'file'), '../foreign/file']
  const summary = { turn: 2, cwd, files: entries.map(path => ({ path })), total: 12, added: 6, deleted: 5 }
  const host = {
    fs: fakeFs, subprocess: fakeSubprocess,
    sessions: { get: id => ({ id, header: { cwd: id === 'right' ? cwd : foreign } }) },
    get: key => key === 'workspaceChanges' ? { summary: id => id === 'right' ? summary : undefined } : undefined,
  }
  const handlers = createHandlers(host, { turnTracker: { read: async () => ({ root: cwd, head: { kind: 'branch', name: 'main' } }) } })
  const request = (sessionId, turn = 2) => call(handlers.turn, route('/api/vcs.turn', { sessionId, turn, seq: 7 }))
  const answer = await request('right')
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.graphs, [
    { path: nested, name: 'nested', files: 2 },
    { path: beta, name: 'beta', files: 2 },
    { path: alpha, name: 'alpha', files: 1 },
  ])
  assert.equal(answer.body.head, null, 'the enclosing branch does not describe the suggested graphs')
  assert.equal(answer.body.changed, 12, 'truncation and files without an openable graph do not change the summary')
  assert.doesNotMatch(JSON.stringify(answer.body), /unrelated-dirty|beta-tree|foreign|unlisted/)
  assert.equal((await request('wrong')).body.graphs, undefined)
  assert.equal((await request('right', 1)).status, 400)
})

test('vcs.turn records Jujutsu working-copy change ids without snapshotting', { skip: !HAS_JJ }, async () => {
  const opBefore = jj(fixture.jj, ['op', 'log', '--no-graph', '--ignore-working-copy', '-n', '1', '-T', 'id.short(12)'])
  const expectedChangeId = jj(fixture.jj, ['log', '--no-graph', '--ignore-working-copy', '-r', '@', '-T', 'change_id'])
  const listeners = new Map()
  const jjSession = { id: 's-jj', header: { cwd: fixture.jj } }
  const host = createHost({
    on(name, fn) {
      listeners.set(name, fn)
      return () => { listeners.delete(name) }
    },
    workspaceChanges: {
      summary: (_id, seq) => (seq === 7 ? { turn: 1, cwd: fixture.jj, files: [], total: 2, added: 11, deleted: 3 } : undefined),
    },
  })
  const tracker = createTurnTracker(host)
  const detach = tracker.attach()
  const jjHandlers = createHandlers(host, { turnTracker: tracker })
  try {
    listeners.get('session/event')(jjSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    listeners.get('session/event')(jjSession, { type: 'tool/result', seq: 6, data: { turn: 1, message: { isError: false } } })
    await listeners.get('agent/turn-stopping')({ agent: { session: jjSession }, turn: 1 })
    const answer = await call(jjHandlers.turn, route('/api/vcs.turn', { sessionId: 's-jj', turn: 1, seq: 7 }))
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body, {
      turn: 1,
      head: { kind: 'workingCopy', changeId: expectedChangeId },
      changed: 2,
      added: 11,
      deleted: 3,
    })
    const opAfter = jj(fixture.jj, ['op', 'log', '--no-graph', '--ignore-working-copy', '-n', '1', '-T', 'id.short(12)'])
    assert.equal(opAfter, opBefore, 'turn head capture must not write a jj working-copy snapshot')
  } finally {
    detach()
  }
})

test('every route is read-only: repository state is identical after all requests', async () => {
  const before = gitRaw(fixture.main, ['status', '--porcelain=v2', '-z', '--branch'])
  const headBefore = git(fixture.main, ['rev-parse', 'HEAD'])
  const indexBefore = git(fixture.main, ['ls-files', '-s'])

  const repo = { sessionId: 's-main', repo: mainPath }
  for (const [handler, url] of [
    [handlers.repositories, route('/api/vcs.repositories', { sessionId: 's-main' })],
    [handlers.status, route('/api/vcs.status', repo)],
    [handlers.branches, route('/api/vcs.branches', repo)],
    [handlers.remotes, route('/api/vcs.remotes', repo)],
    [handlers.untracked, route('/api/vcs.untracked', { ...repo, path: 'scratch/' })],
    [handlers.diff, route('/api/vcs.diff', { ...repo, scope: 'unstaged', path: 'tracked.txt' })],
    [handlers.diff, route('/api/vcs.diff', { ...repo, scope: 'staged', path: 'staged.txt' })],
    [handlers.diff, route('/api/vcs.diff', { ...repo, scope: 'untracked', path: 'scratch/notes.md' })],
    [handlers.diff, route('/api/vcs.diff', { ...repo, scope: 'commit', path: 'tracked.txt', rev: fixture.headSha })],
    [handlers.log, route('/api/vcs.log', repo)],
    [handlers.commit, route('/api/vcs.commit', { ...repo, sha: fixture.headSha })],
  ]) {
    const { status } = await call(handler, url)
    assert.equal(status, 200)
  }

  const after = gitRaw(fixture.main, ['status', '--porcelain=v2', '-z', '--branch'])
  assert.equal(after, before)
  assert.equal(git(fixture.main, ['rev-parse', 'HEAD']), headBefore)
  assert.equal(git(fixture.main, ['ls-files', '-s']), indexBefore)
  assert.equal(
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: fixture.main,
      env: GIT_ENV,
      encoding: 'utf8',
    }).trim(),
    headBefore,
  )

  // No lock is left behind by a read.
  let lockExists = true
  try {
    await stat(join(fixture.main, '.git', 'index.lock'))
  } catch (error) {
    if (error.code === 'ENOENT') lockExists = false
    else throw error
  }
  assert.equal(lockExists, false)
})

// Branch switching ----------------------------------------------------------

/**
 * Build one repository with two local branches that change the same file, so
 * switching between them can be refused by local changes.
 * @param {string} name - scratch subdirectory.
 * @returns {object} the fixture paths, the session, and its handlers.
 */
function buildSwitchFixture(name) {
  const base = join(fixture.scratch, name)
  const repo = join(base, 'repo')
  mkdirSync(base, { recursive: true })
  initRepo(repo)
  writeFileSync(join(repo, 'shared.txt'), 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'base'])

  git(repo, ['checkout', '-qb', 'topic'])
  writeFileSync(join(repo, 'shared.txt'), 'topic\n')
  writeFileSync(join(repo, 'topic.txt'), 'topic only\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'topic change'])
  const topicSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['checkout', '-q', 'main'])
  writeFileSync(join(repo, 'shared.txt'), 'main\n')
  writeFileSync(join(repo, 'main.txt'), 'main only\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'main change'])

  const sessionId = `s-switch-${name}`
  const switchSessions = new Map([[sessionId, { header: { cwd: repo } }]])
  const switchHandlers = createHandlers(createHost({ sessions: { get: id => switchSessions.get(id) } }))
  return { repo, sessionId, handlers: switchHandlers, topicSha }
}

/**
 * POST one switch request.
 * @param {Function} handler - the switch handler.
 * @param {unknown} body - JSON body, or a raw string.
 * @param {Record<string, string>} [headers] - request headers.
 * @param {string} [method] - HTTP method.
 * @returns {Promise<{ status: number, body: object }>} the decoded answer.
 */
async function postSwitch(handler, body, headers = { 'content-type': 'application/json' }, method = 'POST') {
  const response = await handler(new Request('http://127.0.0.1/api/vcs.switch', {
    method,
    headers,
    body: method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }))
  return { status: response.status, body: await response.json() }
}

test('branches lists local branches with the checked-out one marked', async () => {
  const fixtureSwitch = buildSwitchFixture('branches')
  const body = { sessionId: fixtureSwitch.sessionId, repo: realpathSync(fixtureSwitch.repo) }

  const listed = await call(fixtureSwitch.handlers.branches, route('/api/vcs.branches', body))
  assert.equal(listed.status, 200)
  assert.equal(listed.body.truncated, false)
  assert.deepEqual(
    listed.body.branches.map(entry => [entry.name, entry.current]),
    [['main', true], ['topic', false]],
  )

  // A remote-tracking ref is not a local branch and cannot be checked out.
  git(fixtureSwitch.repo, ['update-ref', 'refs/remotes/origin/topic', fixtureSwitch.topicSha])
  const localOnly = await call(fixtureSwitch.handlers.branches, route('/api/vcs.branches', body))
  assert.deepEqual(
    localOnly.body.branches.map(entry => entry.name),
    ['main', 'topic'],
  )
})

test('switch checks out a local branch and leaves a clean tree in place', async () => {
  const fixtureSwitch = buildSwitchFixture('switch-flow')
  const body = { sessionId: fixtureSwitch.sessionId, repo: realpathSync(fixtureSwitch.repo) }

  const switched = await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' })
  assert.equal(switched.status, 200)
  assert.deepEqual(switched.body, { branch: 'topic' })
  assert.equal(git(fixtureSwitch.repo, ['symbolic-ref', '--short', 'HEAD']), 'topic')
  assert.equal(await readFile(join(fixtureSwitch.repo, 'shared.txt'), 'utf8'), 'topic\n')
  assert.equal(await readFile(join(fixtureSwitch.repo, 'topic.txt'), 'utf8'), 'topic only\n')

  const status = await call(fixtureSwitch.handlers.status, route('/api/vcs.status', body))
  assert.equal(status.body.branch.name, 'topic')

  const back = await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'main' })
  assert.equal(back.status, 200)
  assert.deepEqual(back.body, { branch: 'main' })
  assert.equal(await readFile(join(fixtureSwitch.repo, 'shared.txt'), 'utf8'), 'main\n')
  assert.equal(await readFile(join(fixtureSwitch.repo, 'main.txt'), 'utf8'), 'main only\n')

  // Switching to the checked-out branch is an answer, not a command.
  const again = await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'main' })
  assert.equal(again.status, 200)
  assert.deepEqual(again.body, { branch: 'main' })
})

test('switch refuses a dirty tree and an untracked collision without changing anything', async () => {
  const fixtureSwitch = buildSwitchFixture('switch-dirty')
  const body = { sessionId: fixtureSwitch.sessionId, repo: realpathSync(fixtureSwitch.repo) }

  // A tracked edit that the target branch would overwrite.
  writeFileSync(join(fixtureSwitch.repo, 'shared.txt'), 'mine\n')
  const blocked = await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error.code, 'switch-blocked')
  assert.equal(git(fixtureSwitch.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(await readFile(join(fixtureSwitch.repo, 'shared.txt'), 'utf8'), 'mine\n')

  // An untracked file that the target branch would overwrite.
  git(fixtureSwitch.repo, ['checkout', '-q', '--', 'shared.txt'])
  writeFileSync(join(fixtureSwitch.repo, 'topic.txt'), 'local untracked\n')
  const untracked = await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' })
  assert.equal(untracked.status, 409)
  assert.equal(untracked.body.error.code, 'switch-blocked')
  assert.equal(git(fixtureSwitch.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(await readFile(join(fixtureSwitch.repo, 'topic.txt'), 'utf8'), 'local untracked\n')

  // With the path clear, the same switch succeeds.
  rmSync(join(fixtureSwitch.repo, 'topic.txt'))
  const switched = await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' })
  assert.equal(switched.status, 200)
  assert.equal(git(fixtureSwitch.repo, ['symbolic-ref', '--short', 'HEAD']), 'topic')
})

test('switch accepts only an existing local branch and nothing that reads as an option', async () => {
  const fixtureSwitch = buildSwitchFixture('switch-target')
  const body = { sessionId: fixtureSwitch.sessionId, repo: realpathSync(fixtureSwitch.repo) }
  const head = git(fixtureSwitch.repo, ['rev-parse', 'HEAD'])

  for (const branch of [undefined, null, '', 42, 'topic\n', 'two words', '-f', '--force', '@{upstream}', 'origin/topic', 'nope']) {
    const answer = await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch })
    assert.equal(answer.status, 400, String(branch))
    assert.equal(answer.body.error.code, 'bad-request', String(branch))
  }
  assert.equal(git(fixtureSwitch.repo, ['rev-parse', 'HEAD']), head)
  assert.equal(git(fixtureSwitch.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(git(fixtureSwitch.repo, ['for-each-ref', '--format=%(refname)', 'refs/heads']), 'refs/heads/main\nrefs/heads/topic')
})

test('switch accepts only same-origin JSON POSTs for a switchable repository', async () => {
  const fixtureSwitch = buildSwitchFixture('switch-request')
  const body = { sessionId: fixtureSwitch.sessionId, repo: realpathSync(fixtureSwitch.repo) }
  const head = git(fixtureSwitch.repo, ['rev-parse', 'HEAD'])

  const cases = [
    [await postSwitch(fixtureSwitch.handlers.switchBranch, body, { 'content-type': 'application/json' }, 'GET'), 400, 'bad-request'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' }, { 'content-type': 'text/plain' }), 400, 'bad-request'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' }, { 'content-type': 'application/x-www-form-urlencoded' }), 400, 'bad-request'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' }, { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }), 403, 'forbidden'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic' }, { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }), 403, 'forbidden'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, '{not json'), 400, 'bad-request'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, [body]), 400, 'bad-request'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, { sessionId: fixtureSwitch.sessionId, branch: 'topic' }), 400, 'bad-request'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic', sessionId: 's-missing' }), 409, 'no-session'],
    [await postSwitch(fixtureSwitch.handlers.switchBranch, { ...body, branch: 'topic', repo: plainPath }), 400, 'not-a-repo'],
  ]
  for (const [answer, status, code] of cases) {
    assert.equal(answer.status, status, code)
    assert.equal(answer.body.error.code, code)
  }
  assert.equal(git(fixtureSwitch.repo, ['rev-parse', 'HEAD']), head)
  assert.equal(git(fixtureSwitch.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
})

test('switch is refused for Jujutsu, which has no branch to check out', { skip: !HAS_JJ }, async () => {
  const before = jj(fixture.jj, ['op', 'log', '--no-graph', '-T', 'id', '--limit', '1'])
  const branches = await call(handlers.branches, route('/api/vcs.branches', { sessionId: 's-jj', repo: jjPath }))
  assert.equal(branches.status, 400)
  assert.equal(branches.body.error.code, 'bad-request')
  const answer = await postSwitch(handlers.switchBranch, { sessionId: 's-jj', repo: jjPath, branch: 'main' })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.error.code, 'bad-request')
  const op = await postBranchOp(handlers.branchOp, { sessionId: 's-jj', repo: jjPath, action: 'push', branch: 'main' })
  assert.equal(op.status, 400)
  assert.equal(op.body.error.code, 'bad-request')
  const remotes = await call(handlers.remotes, route('/api/vcs.remotes', { sessionId: 's-jj', repo: jjPath }))
  assert.equal(remotes.status, 400)
  assert.equal(remotes.body.error.code, 'bad-request')
  const tag = await postTagOp(handlers.tagOp, { sessionId: 's-jj', repo: jjPath, action: 'delete', tag: 'v1' })
  assert.equal(tag.status, 400)
  assert.equal(tag.body.error.code, 'bad-request')
  const commit = await postCommitOp(handlers.commitOp, { sessionId: 's-jj', repo: jjPath, action: 'tag', sha: fixture.jjHeadSha, name: 'v1' })
  assert.equal(commit.status, 400)
  assert.equal(commit.body.error.code, 'bad-request')
  assert.equal(jj(fixture.jj, ['op', 'log', '--no-graph', '-T', 'id', '--limit', '1']), before)
})

test('a write in flight blocks both a second switch and a sync', async () => {
  const { createBackends } = await import('../lib/vcs/index.js')
  const fixtureSwitch = buildSwitchFixture('switch-lock')
  const host = createHost({
    sessions: {
      get: id => (id === fixtureSwitch.sessionId ? { header: { cwd: fixtureSwitch.repo } } : undefined),
    },
  })
  const real = createBackends(host)
  let release
  let started = 0
  const gate = new Promise(resolve => { release = resolve })
  const gated = Object.create(real.get('git'))
  gated.switchBranch = async () => {
    started += 1
    await gate
    return { branch: 'topic' }
  }
  const gatedHandlers = createHandlers(host, {
    backends: { get: id => (id === 'git' ? gated : real.get(id)), list: () => real.list() },
  })
  const body = { sessionId: fixtureSwitch.sessionId, repo: realpathSync(fixtureSwitch.repo) }

  const first = postSwitch(gatedHandlers.switchBranch, { ...body, branch: 'topic' })
  const deadline = Date.now() + 5_000
  while (started === 0 && Date.now() < deadline) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.equal(started, 1, 'the first switch reached the backend')
  const second = await postSwitch(gatedHandlers.switchBranch, { ...body, branch: 'main' })
  assert.equal(second.status, 409)
  assert.equal(second.body.error.code, 'busy')
  const sync = await postSync(gatedHandlers.sync, body)
  assert.equal(sync.status, 409)
  assert.equal(sync.body.error.code, 'busy')
  const branch = await postBranchOp(gatedHandlers.branchOp, { ...body, action: 'rename', branch: 'topic', name: 'renamed' })
  assert.equal(branch.status, 409)
  assert.equal(branch.body.error.code, 'busy')
  release()
  assert.equal((await first).status, 200)

  // The lock is released with the answer, so the next write can run.
  const next = await postSwitch(gatedHandlers.switchBranch, { ...body, branch: 'main' })
  assert.equal(next.status, 200)
  assert.equal(started, 2)
})

// Branch actions -------------------------------------------------------------

/**
 * Build one repository with the branches the actions menu can address: a
 * checked-out `main`, a merged branch, an unmerged branch, a conflicting
 * branch, and a branch tracking a bare remote.
 * @param {string} name - scratch subdirectory.
 * @returns {object} the fixture paths, commits, repository, session, and handlers.
 */
function buildActionFixture(name) {
  const base = join(fixture.scratch, name)
  const repo = join(base, 'repo')
  const bare = join(base, 'remote.git')
  mkdirSync(base, { recursive: true })
  initRepo(repo)
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'base'])
  const baseSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['branch', 'merged'])

  git(repo, ['checkout', '-qb', 'unmerged'])
  writeFileSync(join(repo, 'unmerged.txt'), 'unmerged\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'unmerged work'])
  const unmergedSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['checkout', '-qb', 'topic', baseSha])
  writeFileSync(join(repo, 'topic.txt'), 'topic\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'topic work'])
  const topicSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['checkout', '-q', 'main'])
  writeFileSync(join(repo, 'base.txt'), 'main\n')
  writeFileSync(join(repo, 'main.txt'), 'main\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'main work'])
  const mainSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['checkout', '-qb', 'conflict', baseSha])
  writeFileSync(join(repo, 'base.txt'), 'conflict\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'conflicting work'])
  git(repo, ['checkout', '-q', 'main'])

  git(base, ['init', '-q', '--bare', '-b', 'main', bare])
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['push', '-q', 'origin', 'main'])
  git(repo, ['config', 'branch.main.remote', 'origin'])
  git(repo, ['config', 'branch.main.merge', 'refs/heads/main'])

  git(repo, ['branch', 'tracking', 'main'])
  git(repo, ['config', 'branch.tracking.remote', 'origin'])
  git(repo, ['config', 'branch.tracking.merge', 'refs/heads/tracking'])
  git(repo, ['push', '-q', 'origin', 'tracking'])
  git(repo, ['checkout', '-q', 'tracking'])
  writeFileSync(join(repo, 'tracking.txt'), 'tracking\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'tracking work'])
  const trackingSha = git(repo, ['rev-parse', 'HEAD'])
  git(repo, ['checkout', '-q', 'main'])

  git(repo, ['branch', 'plain', 'main'])

  // Remote-only branches for the remote-branch actions: a fast-forwardable
  // source, a conflicting source, and the remote's symbolic HEAD.
  git(repo, ['push', '-q', 'origin', 'topic:remote-topic', 'conflict:remote-conflict', 'tracking:remote-tracking'])
  git(repo, ['fetch', '-q', 'origin'])
  git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

  // A lightweight tag on the base commit and an annotated tag on main, so
  // delete and push cover both tag object shapes.
  git(repo, ['tag', 'v1', baseSha])
  git(repo, ['tag', '-a', 'v2', '-m', 'release 2', mainSha])

  const sessionId = `s-branch-${name}`
  const branchSessions = new Map([[sessionId, { header: { cwd: repo } }]])
  return {
    repo,
    bare,
    baseSha,
    unmergedSha,
    topicSha,
    mainSha,
    trackingSha,
    sessionId,
    handlers: createHandlers(createHost({ sessions: { get: id => branchSessions.get(id) } })),
  }
}

/**
 * POST one branch action.
 * @param {Function} handler - the branchOp handler.
 * @param {object} body - JSON body.
 * @param {Record<string, string>} [headers] - request headers.
 * @param {string} [method] - HTTP method.
 * @returns {Promise<{ status: number, body: object }>} the decoded answer.
 */
async function postBranchOp(handler, body, headers = { 'content-type': 'application/json' }, method = 'POST') {
  const response = await handler(new Request('http://127.0.0.1/api/vcs.branch', {
    method,
    headers,
    body: method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }))
  return { status: response.status, body: await response.json() }
}

/**
 * POST one tag action.
 * @param {Function} handler - the tagOp handler.
 * @param {object} body - JSON body.
 * @param {Record<string, string>} [headers] - request headers.
 * @param {string} [method] - HTTP method.
 * @returns {Promise<{ status: number, body: object }>} the decoded answer.
 */
async function postTagOp(handler, body, headers = { 'content-type': 'application/json' }, method = 'POST') {
  const response = await handler(new Request('http://127.0.0.1/api/vcs.tag', {
    method,
    headers,
    body: method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }))
  return { status: response.status, body: await response.json() }
}

/**
 * POST one commit action.
 * @param {Function} handler - the commitOp handler.
 * @param {object} body - JSON body.
 * @param {Record<string, string>} [headers] - request headers.
 * @param {string} [method] - HTTP method.
 * @returns {Promise<{ status: number, body: object }>} the decoded answer.
 */
async function postCommitOp(handler, body, headers = { 'content-type': 'application/json' }, method = 'POST') {
  const response = await handler(new Request('http://127.0.0.1/api/vcs.commit-op', {
    method,
    headers,
    body: method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }))
  return { status: response.status, body: await response.json() }
}

test('branch actions rename a branch and refuse invalid or existing names', async () => {
  const action = buildActionFixture('branch-rename')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const renamed = await postBranchOp(action.handlers.branchOp, { ...body, action: 'rename', branch: 'topic', name: 'renamed' })
  assert.equal(renamed.status, 200)
  assert.deepEqual(renamed.body, { from: 'topic', branch: 'renamed' })
  assert.equal(
    git(action.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
    ['main', 'merged', 'renamed', 'plain', 'conflict', 'tracking', 'unmerged'].sort().join('\n'),
  )

  const exists = await postBranchOp(action.handlers.branchOp, { ...body, action: 'rename', branch: 'renamed', name: 'main' })
  assert.equal(exists.status, 409)
  assert.equal(exists.body.error.code, 'branch-exists')

  const invalid = await postBranchOp(action.handlers.branchOp, { ...body, action: 'rename', branch: 'renamed', name: 'bad..name' })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'branch-invalid')

  const missing = await postBranchOp(action.handlers.branchOp, { ...body, action: 'rename', branch: 'nope', name: 'other' })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'bad-request')

  // Renaming the checked-out branch moves HEAD with it.
  const current = await postBranchOp(action.handlers.branchOp, { ...body, action: 'rename', branch: 'main', name: 'trunk' })
  assert.equal(current.status, 200)
  assert.deepEqual(current.body, { from: 'main', branch: 'trunk' })
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'trunk')
  assert.equal(git(action.repo, ['config', '--get', 'branch.trunk.remote']), 'origin')
  assert.equal(git(action.repo, ['config', '--get', 'branch.trunk.merge']), 'refs/heads/main')
  let oldRemote = null
  try {
    oldRemote = git(action.repo, ['config', '--get', 'branch.main.remote'])
  } catch {
    // The old section is gone, which is the point.
  }
  assert.equal(oldRemote, null)
  const status = await call(action.handlers.status, route('/api/vcs.status', body))
  assert.equal(status.body.branch.name, 'trunk')
})

test('branch actions delete merged branches, force unmerged ones, and protect the checked-out branch', async () => {
  const action = buildActionFixture('branch-delete')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const merged = await postBranchOp(action.handlers.branchOp, { ...body, action: 'delete', branch: 'merged' })
  assert.equal(merged.status, 200)
  assert.deepEqual(merged.body, { branch: 'merged' })
  assert.equal(git(action.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/merged']), '')

  const unmerged = await postBranchOp(action.handlers.branchOp, { ...body, action: 'delete', branch: 'unmerged' })
  assert.equal(unmerged.status, 409)
  assert.equal(unmerged.body.error.code, 'branch-unmerged')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/unmerged']), action.unmergedSha)

  const forced = await postBranchOp(action.handlers.branchOp, { ...body, action: 'delete', branch: 'unmerged', force: true })
  assert.equal(forced.status, 200)
  assert.equal(git(action.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/unmerged']), '')

  const current = await postBranchOp(action.handlers.branchOp, { ...body, action: 'delete', branch: 'main' })
  assert.equal(current.status, 409)
  assert.equal(current.body.error.code, 'branch-in-use')
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
})

test('branch actions merge into the current branch and abort a conflict', async () => {
  const action = buildActionFixture('branch-merge')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  git(action.repo, ['checkout', '-qb', 'ff', 'main'])
  writeFileSync(join(action.repo, 'ff.txt'), 'ff\n')
  git(action.repo, ['add', '-A'])
  git(action.repo, ['commit', '-qm', 'ff work'])
  const ffSha = git(action.repo, ['rev-parse', 'HEAD'])
  git(action.repo, ['checkout', '-q', 'main'])

  const fastForward = await postBranchOp(action.handlers.branchOp, { ...body, action: 'merge', branch: 'ff' })
  assert.equal(fastForward.status, 200)
  assert.deepEqual(fastForward.body, { branch: 'ff', current: 'main', result: 'fast-forward' })
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), ffSha)
  assert.equal(await readFile(join(action.repo, 'ff.txt'), 'utf8'), 'ff\n')

  git(action.repo, ['checkout', '-qb', 'side', 'main'])
  writeFileSync(join(action.repo, 'side.txt'), 'side\n')
  git(action.repo, ['add', '-A'])
  git(action.repo, ['commit', '-qm', 'side work'])
  git(action.repo, ['checkout', '-q', 'main'])
  writeFileSync(join(action.repo, 'main-side.txt'), 'main\n')
  git(action.repo, ['add', '-A'])
  git(action.repo, ['commit', '-qm', 'main moves on'])

  const merged = await postBranchOp(action.handlers.branchOp, { ...body, action: 'merge', branch: 'side' })
  assert.equal(merged.status, 200)
  assert.deepEqual(merged.body, { branch: 'side', current: 'main', result: 'merged' })
  assert.equal(
    git(action.repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length,
    3,
    'the merge has two parents',
  )

  const level = await postBranchOp(action.handlers.branchOp, { ...body, action: 'merge', branch: 'side' })
  assert.equal(level.status, 200)
  assert.equal(level.body.result, 'up-to-date')

  const headBefore = git(action.repo, ['rev-parse', 'HEAD'])
  const reached = await postBranchOp(action.handlers.branchOp, { ...body, action: 'merge', branch: 'conflict' })
  assert.equal(reached.status, 409)
  assert.equal(reached.body.error.code, 'merge-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), headBefore)
  let mergeHead = ''
  try {
    mergeHead = git(action.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
  } catch {
    // No merge in progress: the abort restored the pre-merge state.
  }
  assert.equal(mergeHead, '')
  assert.equal(git(action.repo, ['status', '--porcelain']), '')
  assert.equal(await readFile(join(action.repo, 'base.txt'), 'utf8'), 'main\n')
})

test('branch actions rebase onto another branch and abort a conflict', async () => {
  const action = buildActionFixture('branch-rebase')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  const topicBefore = git(action.repo, ['rev-parse', 'refs/heads/topic'])

  const rebased = await postBranchOp(action.handlers.branchOp, { ...body, action: 'rebase', branch: 'topic' })
  assert.equal(rebased.status, 200)
  assert.deepEqual(rebased.body, { branch: 'topic', current: 'main' })
  assert.equal(git(action.repo, ['rev-parse', 'HEAD^']), topicBefore)
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/topic']), topicBefore)

  const conflicted = buildActionFixture('branch-rebase-conflict')
  const conflictBody = { sessionId: conflicted.sessionId, repo: realpathSync(conflicted.repo) }
  const mainBefore = git(conflicted.repo, ['rev-parse', 'HEAD'])
  const conflict = await postBranchOp(conflicted.handlers.branchOp, { ...conflictBody, action: 'rebase', branch: 'conflict' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'rebase-blocked')
  assert.equal(git(conflicted.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(git(conflicted.repo, ['rev-parse', 'HEAD']), mainBefore)
  assert.equal(git(conflicted.repo, ['status', '--porcelain']), '')
})

test('branch actions push to the configured upstream and report a refusal', async () => {
  const action = buildActionFixture('branch-push')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const pushed = await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'tracking' })
  assert.equal(pushed.status, 200)
  assert.deepEqual(pushed.body, { branch: 'tracking', upstream: 'origin/tracking', pushed: true })
  assert.equal(git(action.bare, ['rev-parse', 'refs/heads/tracking']), action.trackingSha)

  const level = await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'tracking' })
  assert.equal(level.status, 200)
  assert.deepEqual(level.body, { branch: 'tracking', upstream: 'origin/tracking', pushed: false })

  const plain = await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'plain' })
  assert.equal(plain.status, 409)
  assert.equal(plain.body.error.code, 'no-upstream')

  // Move the remote to a commit the local branch does not contain: the push is
  // refused and the local ref stays where it was.
  git(action.repo, ['checkout', '-qb', 'remote-ahead', action.baseSha])
  writeFileSync(join(action.repo, 'remote.txt'), 'remote\n')
  git(action.repo, ['add', '-A'])
  git(action.repo, ['commit', '-qm', 'remote work'])
  git(action.repo, ['checkout', '-q', 'main'])
  git(action.bare, ['fetch', '--force', '-q', action.repo, 'remote-ahead:refs/heads/tracking'])
  const rejected = await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'tracking' })
  assert.equal(rejected.status, 502)
  assert.equal(rejected.body.error.code, 'remote-failed')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/tracking']), action.trackingSha)
})

test('branch actions accept only valid actions and trusted same-origin JSON POSTs', async () => {
  const action = buildActionFixture('branch-request')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  const headsBefore = git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])
  const remotesBefore = git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes'])

  const cases = [
    [await postBranchOp(action.handlers.branchOp, body, { 'content-type': 'application/json' }, 'GET'), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'tracking' }, { 'content-type': 'text/plain' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'tracking' }, { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }), 403, 'forbidden'],
    [await postBranchOp(action.handlers.branchOp, '{not json'), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, [body]), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'checkout', branch: 'topic' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'rename', branch: 'topic' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'rename', branch: 'topic', name: '-bad' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'delete', branch: 'merged', force: 'yes' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: null }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { sessionId: action.sessionId, action: 'push', branch: 'tracking' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'tracking', sessionId: 's-missing' }), 409, 'no-session'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'push', branch: 'tracking', repo: plainPath }), 400, 'not-a-repo'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'checkout-remote', branch: 'origin/remote-topic' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'checkout-remote', branch: 'origin/remote-topic', local: '-bad' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'checkout-remote', branch: 'origin/remote-topic', local: 'bad..name' }), 400, 'branch-invalid'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'checkout-remote', branch: 'origin/remote-topic', local: 'topic', fastForward: 'yes' }), 400, 'bad-request'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'delete-remote', branch: 'main' }), 409, 'remote-branch-missing'],
    [await postBranchOp(action.handlers.branchOp, { ...body, action: 'pull-remote', branch: 'origin/HEAD' }), 409, 'remote-branch-missing'],
  ]
  for (const [answer, status, code] of cases) {
    assert.equal(answer.status, status, code)
    assert.equal(answer.body.error.code, code)
  }
  assert.equal(git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']), headsBefore)
  assert.equal(git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes']), remotesBefore)
})

test('branch actions leave an in-progress merge or rebase untouched', async () => {
  const action = buildActionFixture('branch-in-progress')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  // A user's conflicted merge is already in progress. Our merge must refuse
  // without aborting it.
  try {
    git(action.repo, ['merge', 'conflict'])
  } catch {
    // The conflict is the setup.
  }
  const mergeHead = git(action.repo, ['rev-parse', 'MERGE_HEAD'])
  const headBefore = git(action.repo, ['rev-parse', 'HEAD'])
  const inProgress = await postBranchOp(action.handlers.branchOp, { ...body, action: 'merge', branch: 'topic' })
  assert.equal(inProgress.status, 409)
  assert.equal(inProgress.body.error.code, 'merge-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'MERGE_HEAD']), mergeHead)
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), headBefore)
  assert.match(git(action.repo, ['status', '--porcelain']), /^UU /mu)

  git(action.repo, ['merge', '--abort'])

  // The same for a rebase left by the user.
  try {
    git(action.repo, ['rebase', 'conflict'])
  } catch {
    // The conflict is the setup.
  }
  const rebaseHead = git(action.repo, ['rev-parse', 'REBASE_HEAD'])
  const rebasing = await postBranchOp(action.handlers.branchOp, { ...body, action: 'rebase', branch: 'topic' })
  assert.equal(rebasing.status, 409)
  assert.equal(rebasing.body.error.code, 'rebase-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'REBASE_HEAD']), rebaseHead)
  assert.match(git(action.repo, ['status', '--porcelain']), /^UU /mu)
})

// Commit actions --------------------------------------------------------------

/**
 * Build one repository with a base commit, a side commit off it, a main commit
 * on top of it, a chain of two commits for dropping, and a conflicting side
 * commit for pick/merge/rebase refusals.
 * @param {string} name - scratch subdirectory.
 * @returns {object} the fixture paths, commits, repository, session, and handlers.
 */
function buildCommitFixture(name) {
  const base = join(fixture.scratch, name)
  const repo = join(base, 'repo')
  mkdirSync(base, { recursive: true })
  initRepo(repo)
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'base'])
  const baseSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['branch', 'side'])
  git(repo, ['checkout', '-q', 'side'])
  writeFileSync(join(repo, 'side.txt'), 'side\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'side work'])
  const sideSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['checkout', '-q', 'main'])
  writeFileSync(join(repo, 'base.txt'), 'main\n')
  writeFileSync(join(repo, 'main.txt'), 'main\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'main work'])
  const mainSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['branch', 'chain', 'main'])
  git(repo, ['checkout', '-q', 'chain'])
  writeFileSync(join(repo, 'chain-a.txt'), 'a\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'chain a'])
  const chainASha = git(repo, ['rev-parse', 'HEAD'])
  writeFileSync(join(repo, 'chain-b.txt'), 'b\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'chain b'])
  const chainBSha = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['checkout', '-qb', 'conflict', baseSha])
  writeFileSync(join(repo, 'base.txt'), 'conflict\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'conflict work'])
  const conflictSha = git(repo, ['rev-parse', 'HEAD'])
  git(repo, ['checkout', '-q', 'main'])

  const sessionId = `s-commit-${name}`
  const commitSessions = new Map([[sessionId, { header: { cwd: repo } }]])
  return {
    repo,
    baseSha,
    sideSha,
    mainSha,
    chainASha,
    chainBSha,
    conflictSha,
    sessionId,
    handlers: createHandlers(createHost({ sessions: { get: id => commitSessions.get(id) } })),
  }
}

// Remote branch actions ------------------------------------------------------

test('remote branch checkout creates a tracking branch and refuses bad targets', async () => {
  const action = buildActionFixture('remote-checkout')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const checked = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-topic',
    local: 'remote-topic-local',
  })
  assert.equal(checked.status, 200)
  assert.deepEqual(checked.body, { branch: 'origin/remote-topic', local: 'remote-topic-local' })
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'remote-topic-local')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.topicSha)
  assert.equal(git(action.repo, ['config', '--get', 'branch.remote-topic-local.remote']), 'origin')
  assert.equal(git(action.repo, ['config', '--get', 'branch.remote-topic-local.merge']), 'refs/heads/remote-topic')

  const existing = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-topic',
    local: 'main',
  })
  assert.equal(existing.status, 409)
  assert.equal(existing.body.error.code, 'branch-exists')

  const invalid = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-topic',
    local: 'bad..name',
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'branch-invalid')

  const missing = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/nope',
    local: 'nope-local',
  })
  assert.equal(missing.status, 409)
  assert.equal(missing.body.error.code, 'remote-branch-missing')

  const remoteHead = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/HEAD',
    local: 'head-local',
  })
  assert.equal(remoteHead.status, 409)
  assert.equal(remoteHead.body.error.code, 'remote-branch-missing')
})

test('remote branch checkout fast-forwards an existing local branch and refuses non-FF, dirty, or occupied targets', async () => {
  const action = buildActionFixture('remote-checkout-ff')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  // A sibling or child-prefixed branch must not confuse exact local branch inspection.
  git(action.repo, ['branch', 'plain-extra', action.unmergedSha])
  git(action.repo, ['branch', 'team/sub', action.baseSha])
  git(action.repo, ['config', 'branch.plain.remote', 'origin'])
  git(action.repo, ['config', 'branch.plain.merge', 'refs/heads/plain'])

  const prefixOnly = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'team',
    fastForward: true,
  })
  assert.equal(prefixOnly.status, 409)
  assert.equal(prefixOnly.body.error.code, 'switch-failed')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/team/sub']), action.baseSha)

  // 1. Fast-forward a non-current local branch behind the remote, preserving its upstream config.
  const ffSwitched = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'plain',
    fastForward: true,
  })
  assert.equal(ffSwitched.status, 200)
  assert.deepEqual(ffSwitched.body, {
    branch: 'origin/remote-tracking',
    local: 'plain',
    result: 'fast-forward',
    switched: true,
  })
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'plain')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/plain']), action.trackingSha)
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/plain-extra']), action.unmergedSha)
  assert.equal(git(action.repo, ['config', '--get', 'branch.plain.remote']), 'origin')
  assert.equal(git(action.repo, ['config', '--get', 'branch.plain.merge']), 'refs/heads/plain')

  // 2. Up-to-date non-current branch switches cleanly without changing its commit.
  git(action.repo, ['switch', '-q', 'main'])
  const upToDateSwitched = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'plain',
    fastForward: true,
  })
  assert.equal(upToDateSwitched.status, 200)
  assert.deepEqual(upToDateSwitched.body, {
    branch: 'origin/remote-tracking',
    local: 'plain',
    result: 'up-to-date',
    switched: true,
  })
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'plain')

  // 3. Up-to-date current branch reports switched: false.
  const upToDateCurrent = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'plain',
    fastForward: true,
  })
  assert.equal(upToDateCurrent.status, 200)
  assert.deepEqual(upToDateCurrent.body, {
    branch: 'origin/remote-tracking',
    local: 'plain',
    result: 'up-to-date',
    switched: false,
  })

  // 4. Fast-forward the currently checked-out branch in place, preserving upstream config.
  git(action.repo, ['switch', '-q', 'main'])
  const ffCurrent = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'main',
    fastForward: true,
  })
  assert.equal(ffCurrent.status, 200)
  assert.deepEqual(ffCurrent.body, {
    branch: 'origin/remote-tracking',
    local: 'main',
    result: 'fast-forward',
    switched: false,
  })
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/main']), action.trackingSha)
  assert.equal(git(action.repo, ['config', '--get', 'branch.main.remote']), 'origin')
  assert.equal(git(action.repo, ['config', '--get', 'branch.main.merge']), 'refs/heads/main')

  // 5. fastForward: true on a brand-new local name still creates a tracking branch cleanly.
  const brandNew = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-topic',
    local: 'brand-new',
    fastForward: true,
  })
  assert.equal(brandNew.status, 200)
  assert.deepEqual(brandNew.body, { branch: 'origin/remote-topic', local: 'brand-new' })
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'brand-new')
  assert.equal(git(action.repo, ['config', '--get', 'branch.brand-new.remote']), 'origin')
  assert.equal(git(action.repo, ['config', '--get', 'branch.brand-new.merge']), 'refs/heads/remote-topic')

  // 6. Ahead local branch is refused with branch-not-fast-forward and leaves refs untouched.
  const ahead = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/main',
    local: 'tracking',
    fastForward: true,
  })
  assert.equal(ahead.status, 409)
  assert.equal(ahead.body.error.code, 'branch-not-fast-forward')
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'brand-new')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/tracking']), action.trackingSha)

  // 7. Diverged local branch is refused with branch-not-fast-forward and leaves refs untouched.
  const diverged = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-topic',
    local: 'unmerged',
    fastForward: true,
  })
  assert.equal(diverged.status, 409)
  assert.equal(diverged.body.error.code, 'branch-not-fast-forward')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/unmerged']), action.unmergedSha)

  // 8. Dirty working tree conflicting with target commit blocks non-current fast-forward atomically.
  git(action.repo, ['branch', 'plain2', action.baseSha])
  git(action.repo, ['switch', '-q', 'merged'])
  writeFileSync(join(action.repo, 'base.txt'), 'dirty\n')
  const dirtyNonCurrent = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'plain2',
    fastForward: true,
  })
  assert.equal(dirtyNonCurrent.status, 409)
  assert.equal(dirtyNonCurrent.body.error.code, 'switch-blocked')
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'merged')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/plain2']), action.baseSha)
  assert.equal(await readFile(join(action.repo, 'base.txt'), 'utf8'), 'dirty\n')

  // 9. Dirty working tree conflicting on the current branch blocks fast-forward in place.
  git(action.repo, ['checkout', '--', 'base.txt'])
  git(action.repo, ['switch', '-q', 'plain2'])
  writeFileSync(join(action.repo, 'base.txt'), 'dirty-current\n')
  const dirtyCurrent = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'plain2',
    fastForward: true,
  })
  assert.equal(dirtyCurrent.status, 409)
  assert.equal(dirtyCurrent.body.error.code, 'switch-blocked')
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'plain2')
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/plain2']), action.baseSha)
  assert.equal(await readFile(join(action.repo, 'base.txt'), 'utf8'), 'dirty-current\n')

  // 10. Branch checked out in a linked worktree is refused with branch-in-use.
  git(action.repo, ['checkout', '--', 'base.txt'])
  git(action.repo, ['switch', '-q', 'main'])
  const wtDir = join(dirname(action.repo), 'wt-plain2')
  git(action.repo, ['worktree', 'add', '-q', wtDir, 'plain2'])
  try {
    const occupied = await postBranchOp(action.handlers.branchOp, {
      ...body,
      action: 'checkout-remote',
      branch: 'origin/remote-tracking',
      local: 'plain2',
      fastForward: true,
    })
    assert.equal(occupied.status, 409)
    assert.equal(occupied.body.error.code, 'branch-in-use')
    assert.equal(git(action.repo, ['rev-parse', 'refs/heads/plain2']), action.baseSha)
  } finally {
    git(action.repo, ['worktree', 'remove', '--force', wtDir])
  }

  // 11. Active in-progress merge blocks fast-forward without disturbing MERGE_HEAD.
  git(action.repo, ['branch', 'plain3', action.baseSha])
  try {
    git(action.repo, ['merge', 'conflict'])
  } catch {
    // Conflict sets up MERGE_HEAD.
  }
  const mergeHead = git(action.repo, ['rev-parse', 'MERGE_HEAD'])
  const duringMerge = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'checkout-remote',
    branch: 'origin/remote-tracking',
    local: 'plain3',
    fastForward: true,
  })
  assert.equal(duringMerge.status, 409)
  assert.equal(duringMerge.body.error.code, 'switch-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'MERGE_HEAD']), mergeHead)
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/plain3']), action.baseSha)
})

test('the log attaches remote and branch names to remote-tracking refs', async () => {
  const action = buildActionFixture('remote-log')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const page = await call(action.handlers.log, route('/api/vcs.log', { ...body, ref: 'all' }))
  assert.equal(page.status, 200)
  const topic = page.body.commits.find(commit => commit.sha === action.topicSha)
  assert.notEqual(topic, undefined)
  const remote = topic.refs.find(ref => ref.name === 'origin/remote-topic')
  assert.deepEqual(remote, {
    name: 'origin/remote-topic',
    kind: 'remote',
    remote: 'origin',
    branch: 'remote-topic',
  })
  const branch = topic.refs.find(ref => ref.name === 'topic')
  assert.equal(branch.remote, undefined)

  const commitDetail = await call(action.handlers.commit, route('/api/vcs.commit', { ...body, sha: action.topicSha }))
  assert.equal(commitDetail.status, 200)
  assert.deepEqual(
    commitDetail.body.commit.refs.find(ref => ref.name === 'origin/remote-topic'),
    { name: 'origin/remote-topic', kind: 'remote', remote: 'origin', branch: 'remote-topic' },
  )
  const mainDetail = await call(action.handlers.commit, route('/api/vcs.commit', { ...body, sha: action.mainSha }))
  assert.equal(mainDetail.status, 200)
  assert.deepEqual(
    mainDetail.body.commit.refs.find(ref => ref.name === 'main'),
    { name: 'main', kind: 'branch', current: true },
  )
})

test('remote branch merge fast-forwards or stops without touching the branch', async () => {
  const action = buildActionFixture('remote-merge')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const fastForward = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'merge-remote',
    branch: 'origin/remote-tracking',
  })
  assert.equal(fastForward.status, 200)
  assert.deepEqual(fastForward.body, {
    branch: 'origin/remote-tracking',
    current: 'main',
    result: 'fast-forward',
  })
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.trackingSha)

  const headBefore = git(action.repo, ['rev-parse', 'HEAD'])
  const conflict = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'merge-remote',
    branch: 'origin/remote-conflict',
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'merge-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), headBefore)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')
  let mergeHead = ''
  try {
    mergeHead = git(action.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
  } catch {
    // The conflict was aborted.
  }
  assert.equal(mergeHead, '')
})

test('remote branch pull fetches the tracking ref and merges it', async () => {
  const action = buildActionFixture('remote-pull')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  // Make the tracking ref stale relative to the remote, then pull.
  git(action.repo, ['update-ref', 'refs/remotes/origin/remote-tracking', action.mainSha])
  const pulled = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'pull-remote',
    branch: 'origin/remote-tracking',
  })
  assert.equal(pulled.status, 200)
  assert.deepEqual(pulled.body, {
    branch: 'origin/remote-tracking',
    current: 'main',
    result: 'fast-forward',
  })
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.trackingSha)
  assert.equal(git(action.repo, ['rev-parse', 'refs/remotes/origin/remote-tracking']), action.trackingSha)

  const headBefore = git(action.repo, ['rev-parse', 'HEAD'])
  const conflict = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'pull-remote',
    branch: 'origin/remote-conflict',
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'merge-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), headBefore)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')
})

test('remote branch delete removes the remote branch and its tracking ref', async () => {
  const action = buildActionFixture('remote-delete')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const deleted = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'delete-remote',
    branch: 'origin/remote-topic',
  })
  assert.equal(deleted.status, 200)
  assert.deepEqual(deleted.body, { branch: 'origin/remote-topic' })
  assert.equal(
    git(action.bare, ['for-each-ref', '--format=%(refname)', 'refs/heads/remote-topic']),
    '',
  )
  assert.equal(
    git(action.repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/remote-topic']),
    '',
  )
  // The local branch of the same name is untouched.
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/topic']), action.topicSha)

  const missing = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'delete-remote',
    branch: 'origin/nope',
  })
  assert.equal(missing.status, 409)
  assert.equal(missing.body.error.code, 'remote-branch-missing')

  const remoteHead = await postBranchOp(action.handlers.branchOp, {
    ...body,
    action: 'delete-remote',
    branch: 'origin/HEAD',
  })
  assert.equal(remoteHead.status, 409)
  assert.equal(remoteHead.body.error.code, 'remote-branch-missing')
})

// Tag actions ----------------------------------------------------------------

test('remotes lists the destinations tag push can use', async () => {
  const action = buildActionFixture('tag-remotes')
  const listed = await call(
    action.handlers.remotes,
    route('/api/vcs.remotes', { sessionId: action.sessionId, repo: realpathSync(action.repo) }),
  )
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body, { remotes: ['origin'], truncated: false })

  // A repository with no remote still answers; the push dialog reports it.
  const empty = await call(
    handlers.remotes,
    route('/api/vcs.remotes', { sessionId: 's-main', repo: mainPath }),
  )
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body, { remotes: [], truncated: false })
})

test('tag actions delete a local tag without touching the branch of the same name', async () => {
  const action = buildActionFixture('tag-delete')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  // A tag may share a branch's short name; the delete must remove only the tag.
  git(action.repo, ['tag', 'merged', action.baseSha])

  const deleted = await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'v1' })
  assert.equal(deleted.status, 200)
  assert.deepEqual(deleted.body, { tag: 'v1' })
  assert.equal(git(action.repo, ['tag', '--list']), ['merged', 'v2'].join('\n'))

  // The tag shares its name with a branch; only the tag is gone.
  const sameName = await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'merged' })
  assert.equal(sameName.status, 200)
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/merged']), action.baseSha)
  assert.equal(git(action.repo, ['tag', '--list']), 'v2')

  const missing = await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'v1' })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'tag-missing')

  // An annotated tag deletes by its short name too.
  const annotated = await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'v2' })
  assert.equal(annotated.status, 200)
  assert.equal(git(action.repo, ['tag', '--list']), '')
})

test('tag actions push one tag without force and report a refusal', async () => {
  const action = buildActionFixture('tag-push')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  const tagObject = git(action.repo, ['rev-parse', 'refs/tags/v2'])

  const pushed = await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v2', remote: 'origin' })
  assert.equal(pushed.status, 200)
  assert.deepEqual(pushed.body, { tag: 'v2', remote: 'origin', pushed: true })
  // Annotated tags push their own tag object, not the commit they point at.
  assert.equal(git(action.bare, ['rev-parse', 'refs/tags/v2']), tagObject)

  const level = await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v2', remote: 'origin' })
  assert.equal(level.status, 200)
  assert.deepEqual(level.body, { tag: 'v2', remote: 'origin', pushed: false })

  // The remote already has a different object at the same tag. A push without
  // force is refused and neither side moves.
  git(action.bare, ['update-ref', 'refs/tags/v2', action.baseSha])
  const rejected = await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v2', remote: 'origin' })
  assert.equal(rejected.status, 502)
  assert.equal(rejected.body.error.code, 'tag-push-failed')
  assert.equal(git(action.repo, ['rev-parse', 'refs/tags/v2']), tagObject)
  assert.equal(git(action.bare, ['rev-parse', 'refs/tags/v2']), action.baseSha)

  const unknownTag = await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v9', remote: 'origin' })
  assert.equal(unknownTag.status, 404)
  assert.equal(unknownTag.body.error.code, 'tag-missing')

  const unknownRemote = await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v1', remote: 'nope' })
  assert.equal(unknownRemote.status, 409)
  assert.equal(unknownRemote.body.error.code, 'remote-missing')
})

test('tag actions accept only valid actions and trusted same-origin JSON POSTs', async () => {
  const action = buildActionFixture('tag-request')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  const tagsBefore = git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags'])

  const cases = [
    [await postTagOp(action.handlers.tagOp, body, { 'content-type': 'application/json' }, 'GET'), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v1', remote: 'origin' }, { 'content-type': 'text/plain' }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'v1' }, { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }), 403, 'forbidden'],
    [await postTagOp(action.handlers.tagOp, '{not json'), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, [body]), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'checkout', tag: 'v1' }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'delete' }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: '-v1' }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'bad..name' }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v1' }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'push', tag: 'v1', remote: '-bad' }), 400, 'bad-request'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'v1', sessionId: 's-missing' }), 409, 'no-session'],
    [await postTagOp(action.handlers.tagOp, { ...body, action: 'delete', tag: 'v1', repo: plainPath }), 400, 'not-a-repo'],
  ]
  for (const [answer, status, code] of cases) {
    assert.equal(answer.status, status, code)
    assert.equal(answer.body.error.code, code)
  }
  assert.equal(git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags']), tagsBefore)
})

test('a tag write blocks other writes and releases the lock with its answer', async () => {
  const { createBackends } = await import('../lib/vcs/index.js')
  const action = buildActionFixture('tag-lock')
  const host = createHost({
    sessions: {
      get: id => (id === action.sessionId ? { header: { cwd: action.repo } } : undefined),
    },
  })
  const real = createBackends(host)
  let release
  let started = 0
  const gate = new Promise(resolve => { release = resolve })
  const gated = Object.create(real.get('git'))
  gated.tagOp = async () => {
    started += 1
    await gate
    return { tag: 'v1' }
  }
  const gatedHandlers = createHandlers(host, {
    backends: { get: id => (id === 'git' ? gated : real.get(id)), list: () => real.list() },
  })
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const first = postTagOp(gatedHandlers.tagOp, { ...body, action: 'delete', tag: 'v1' })
  const deadline = Date.now() + 5_000
  while (started === 0 && Date.now() < deadline) await new Promise(resolve => { setTimeout(resolve, 5) })
  assert.equal(started, 1, 'the first tag action reached the backend')
  const second = await postTagOp(gatedHandlers.tagOp, { ...body, action: 'delete', tag: 'v2' })
  assert.equal(second.status, 409)
  assert.equal(second.body.error.code, 'busy')
  const branch = await postBranchOp(gatedHandlers.branchOp, { ...body, action: 'rename', branch: 'topic', name: 'renamed' })
  assert.equal(branch.status, 409)
  assert.equal(branch.body.error.code, 'busy')
  const commit = await postCommitOp(gatedHandlers.commitOp, { ...body, action: 'tag', sha: action.baseSha, name: 'v9' })
  assert.equal(commit.status, 409)
  assert.equal(commit.body.error.code, 'busy')
  release()
  assert.equal((await first).status, 200)

  // The lock is released with the answer, so the next write can run.
  const next = await postTagOp(gatedHandlers.tagOp, { ...body, action: 'delete', tag: 'v2' })
  assert.equal(next.status, 200)
  assert.equal(started, 2)
})

// Commit actions --------------------------------------------------------------

test('commit actions add lightweight and annotated tags and create branches without checking them out', async () => {
  const action = buildCommitFixture('commit-refs')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const annotated = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'tag', sha: action.mainSha, name: 'v9', message: 'release',
  })
  assert.equal(annotated.status, 200)
  assert.deepEqual(annotated.body, { tag: 'v9', sha: action.mainSha })
  assert.equal(git(action.repo, ['cat-file', '-t', 'refs/tags/v9']), 'tag')
  assert.match(git(action.repo, ['tag', '--list', '--format=%(contents)', 'v9']), /release/u)

  const light = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'tag', sha: action.baseSha, name: 'light',
  })
  assert.equal(light.status, 200)
  assert.equal(git(action.repo, ['cat-file', '-t', 'refs/tags/light']), 'commit')

  // Even when the user enables tag.gpgSign globally, a lightweight tag (no message)
  // passes --no-sign instead of letting Git invoke an editor or GPG signer.
  git(action.repo, ['config', 'tag.gpgSign', 'true'])
  git(action.repo, ['config', 'gpg.program', 'false'])
  const lightWithGpgSign = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'tag', sha: action.baseSha, name: 'light-unsigned',
  })
  assert.equal(lightWithGpgSign.status, 200)
  assert.equal(git(action.repo, ['cat-file', '-t', 'refs/tags/light-unsigned']), 'commit')
  git(action.repo, ['config', '--unset', 'tag.gpgSign'])
  git(action.repo, ['config', '--unset', 'gpg.program'])

  const exists = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'tag', sha: action.mainSha, name: 'v9',
  })
  assert.equal(exists.status, 409)
  assert.equal(exists.body.error.code, 'tag-exists')

  const invalid = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'tag', sha: action.mainSha, name: 'bad..name',
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'tag-invalid')

  const branch = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'branch', sha: action.baseSha, name: 'release',
  })
  assert.equal(branch.status, 200)
  assert.deepEqual(branch.body, { branch: 'release', sha: action.baseSha })
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/release']), action.baseSha)
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'main', 'the new branch is not checked out')

  const branchExists = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'branch', sha: action.baseSha, name: 'release',
  })
  assert.equal(branchExists.status, 409)
  assert.equal(branchExists.body.error.code, 'branch-exists')

  const branchInvalid = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'branch', sha: action.baseSha, name: 'bad..name',
  })
  assert.equal(branchInvalid.status, 400)
  assert.equal(branchInvalid.body.error.code, 'branch-invalid')

  const badCheckout = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'branch', sha: action.baseSha, name: 'bad-flag', checkout: 'yes',
  })
  assert.equal(badCheckout.status, 400)
  assert.equal(badCheckout.body.error.code, 'bad-request')

  writeFileSync(join(action.repo, 'base.txt'), 'dirty\n')
  const blockedCheckout = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'branch', sha: action.baseSha, name: 'blocked-co', checkout: true,
  })
  assert.equal(blockedCheckout.status, 409)
  assert.equal(blockedCheckout.body.error.code, 'checkout-blocked')
  assert.equal(git(action.repo, ['branch', '--list', 'blocked-co']), '')
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'main')
  git(action.repo, ['checkout', '-q', '--', 'base.txt'])

  const checkedBranch = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'branch', sha: action.baseSha, name: 'hotfix', checkout: true,
  })
  assert.equal(checkedBranch.status, 200)
  assert.deepEqual(checkedBranch.body, { branch: 'hotfix', sha: action.baseSha, checkedOut: true })
  assert.equal(git(action.repo, ['symbolic-ref', '--short', 'HEAD']), 'hotfix')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.baseSha)
})

test('commit checkout detaches HEAD and refuses a dirty-tree collision', async () => {
  const action = buildCommitFixture('commit-checkout')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const checked = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'checkout', sha: action.sideSha,
  })
  assert.equal(checked.status, 200)
  assert.deepEqual(checked.body, { sha: action.sideSha })
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.sideSha)
  let branch = ''
  try {
    branch = git(action.repo, ['symbolic-ref', '-q', '--short', 'HEAD'])
  } catch {
    // A detached HEAD has no symbolic ref.
  }
  assert.equal(branch, '')

  git(action.repo, ['checkout', '-q', 'main'])
  writeFileSync(join(action.repo, 'base.txt'), 'dirty\n')
  const blocked = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'checkout', sha: action.baseSha,
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error.code, 'checkout-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.mainSha)
  assert.equal(await readFile(join(action.repo, 'base.txt'), 'utf8'), 'dirty\n')
})

test('commit actions cherry-pick a commit and abort a conflicting pick', async () => {
  const action = buildCommitFixture('commit-cherry-pick')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const picked = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'cherry-pick', sha: action.sideSha,
  })
  assert.equal(picked.status, 200)
  assert.deepEqual(picked.body, { sha: action.sideSha, current: 'main' })
  assert.equal(await readFile(join(action.repo, 'side.txt'), 'utf8'), 'side\n')
  const head = git(action.repo, ['rev-parse', 'HEAD'])

  const conflict = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'cherry-pick', sha: action.conflictSha,
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'commit-conflict')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), head)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')
  let pickHead = ''
  try {
    pickHead = git(action.repo, ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'])
  } catch {
    // The abort removed the in-progress pick.
  }
  assert.equal(pickHead, '')
})

test('commit actions revert one commit and drop one from a chain', async () => {
  const action = buildCommitFixture('commit-revert-drop')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const reverted = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'revert', sha: action.mainSha,
  })
  assert.equal(reverted.status, 200)
  assert.deepEqual(reverted.body, { sha: action.mainSha, current: 'main' })
  assert.match(git(action.repo, ['log', '-1', '--format=%s']), /^Revert /u)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')

  const dropped = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'drop', sha: action.chainASha,
  })
  assert.equal(dropped.status, 409, 'the branch is not checked out yet')
  assert.equal(dropped.body.error.code, 'commit-not-on-branch')
})

test('commit drop rewrites descendants onto the parent and aborts a conflict', async () => {
  const action = buildCommitFixture('commit-drop')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  git(action.repo, ['checkout', '-q', 'chain'])

  const dropped = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'drop', sha: action.chainASha,
  })
  assert.equal(dropped.status, 200)
  assert.deepEqual(dropped.body, { sha: action.chainASha, current: 'chain' })
  assert.equal(git(action.repo, ['rev-parse', 'refs/heads/chain^']), action.mainSha)
  assert.notEqual(git(action.repo, ['rev-parse', 'refs/heads/chain']), action.chainBSha)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')
  assert.equal(await readFile(join(action.repo, 'chain-b.txt'), 'utf8'), 'b\n')
  await assert.rejects(readFile(join(action.repo, 'chain-a.txt'), 'utf8'))

  const chainHead = git(action.repo, ['rev-parse', 'HEAD'])
  const chainParent = git(action.repo, ['rev-parse', 'HEAD^'])
  const headDrop = await postCommitOp(action.handlers.commitOp, { ...body, action: 'drop', sha: chainHead })
  assert.equal(headDrop.status, 200)
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), chainParent)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')

  git(action.repo, ['checkout', '-qb', 'drop-conflict', action.baseSha])
  writeFileSync(join(action.repo, 'base.txt'), 'd1\n')
  git(action.repo, ['add', '-A'])
  git(action.repo, ['commit', '-qm', 'd1'])
  const d1 = git(action.repo, ['rev-parse', 'HEAD'])
  writeFileSync(join(action.repo, 'base.txt'), 'd2\n')
  git(action.repo, ['add', '-A'])
  git(action.repo, ['commit', '-qm', 'd2'])
  const d2 = git(action.repo, ['rev-parse', 'HEAD'])
  const conflict = await postCommitOp(action.handlers.commitOp, { ...body, action: 'drop', sha: d1 })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'commit-conflict')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), d2)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')
  let rebaseHead = ''
  try {
    rebaseHead = git(action.repo, ['rev-parse', '-q', '--verify', 'REBASE_HEAD'])
  } catch {
    // The abort removed the in-progress rebase.
  }
  assert.equal(rebaseHead, '')
})

test('commit actions merge and rebase onto one commit', async () => {
  const merged = buildCommitFixture('commit-merge')
  const mergedBody = { sessionId: merged.sessionId, repo: realpathSync(merged.repo) }
  const merge = await postCommitOp(merged.handlers.commitOp, {
    ...mergedBody, action: 'merge', sha: merged.sideSha,
  })
  assert.equal(merge.status, 200)
  assert.deepEqual(merge.body, { sha: merged.sideSha, current: 'main', result: 'merged' })
  assert.equal(git(merged.repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 3)

  const rebased = buildCommitFixture('commit-rebase')
  const rebasedBody = { sessionId: rebased.sessionId, repo: realpathSync(rebased.repo) }
  const rebase = await postCommitOp(rebased.handlers.commitOp, {
    ...rebasedBody, action: 'rebase', sha: rebased.sideSha,
  })
  assert.equal(rebase.status, 200)
  assert.deepEqual(rebase.body, { sha: rebased.sideSha, current: 'main' })
  assert.equal(git(rebased.repo, ['rev-parse', 'HEAD^']), rebased.sideSha)
  assert.equal(git(rebased.repo, ['status', '--porcelain']), '')
})

test('commit actions merge and rebase abort a conflict', async () => {
  const action = buildCommitFixture('commit-merge-conflict')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  const before = git(action.repo, ['rev-parse', 'HEAD'])

  const merge = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'merge', sha: action.conflictSha,
  })
  assert.equal(merge.status, 409)
  assert.equal(merge.body.error.code, 'merge-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), before)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')

  const rebase = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'rebase', sha: action.conflictSha,
  })
  assert.equal(rebase.status, 409)
  assert.equal(rebase.body.error.code, 'rebase-blocked')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), before)
  assert.equal(git(action.repo, ['status', '--porcelain']), '')
})

test('commit reset moves the branch and resets the index and tree by mode', async () => {
  const action = buildCommitFixture('commit-reset')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }

  const soft = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'reset', sha: action.baseSha, mode: 'soft',
  })
  assert.equal(soft.status, 200)
  assert.deepEqual(soft.body, { sha: action.baseSha, current: 'main', mode: 'soft' })
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.baseSha)
  assert.match(git(action.repo, ['status', '--porcelain']), /^A  main\.txt$/mu)

  const mixed = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'reset', sha: action.baseSha, mode: 'mixed',
  })
  assert.equal(mixed.status, 200)
  assert.equal(git(action.repo, ['diff', '--cached', '--name-only']), '')
  assert.match(git(action.repo, ['status', '--porcelain']), /^M base\.txt$/mu)
  assert.match(git(action.repo, ['status', '--porcelain']), /^\?\? main\.txt$/mu)

  const hard = await postCommitOp(action.handlers.commitOp, {
    ...body, action: 'reset', sha: action.baseSha, mode: 'hard',
  })
  assert.equal(hard.status, 200)
  assert.equal(git(action.repo, ['status', '--porcelain']), '?? main.txt')
  assert.equal(git(action.repo, ['rev-parse', 'HEAD']), action.baseSha)
  assert.equal(await readFile(join(action.repo, 'main.txt'), 'utf8'), 'main\n')
  assert.equal(await readFile(join(action.repo, 'base.txt'), 'utf8'), 'base\n')
})

test('commit actions accept only valid actions, commits, names, and modes', async () => {
  const action = buildCommitFixture('commit-request')
  const body = { sessionId: action.sessionId, repo: realpathSync(action.repo) }
  const refsBefore = git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)'])

  const cases = [
    [await postCommitOp(action.handlers.commitOp, body, { 'content-type': 'application/json' }, 'GET'), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: action.mainSha, name: 'x' }, { 'content-type': 'text/plain' }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: action.mainSha, name: 'x' }, { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }), 403, 'forbidden'],
    [await postCommitOp(action.handlers.commitOp, '{not json'), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, [body]), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, body), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'unknown', sha: action.mainSha }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', name: 'x' }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: 'not-hex', name: 'x' }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: action.mainSha }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: action.mainSha, name: '-x' }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: action.mainSha, name: 'x', message: 3 }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'branch', sha: action.mainSha }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'reset', sha: action.mainSha }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'reset', sha: action.mainSha, mode: 'keep' }), 400, 'bad-request'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: action.mainSha, name: 'x', sessionId: 's-missing' }), 409, 'no-session'],
    [await postCommitOp(action.handlers.commitOp, { ...body, action: 'tag', sha: action.mainSha, name: 'x', repo: plainPath }), 400, 'not-a-repo'],
  ]
  for (const [answer, status, code] of cases) {
    assert.equal(answer.status, status, code)
    assert.equal(answer.body.error.code, code)
  }
  assert.equal(git(action.repo, ['for-each-ref', '--format=%(refname) %(objectname)']), refsBefore)
})

// Fetch and sync -------------------------------------------------------------

/**
 * Build one bare remote with two clones of `main`: `local` is the repository
 * the panel syncs, `peer` stands for everyone else pushing to the remote.
 * @param {string} name - scratch subdirectory.
 * @returns {{ remote: string, local: string, peer: string, sessionId: string, handlers: object }} the fixture.
 */
function buildSyncFixture(name, overrides = {}) {
  const base = join(fixture.scratch, name)
  const remote = join(base, 'remote.git')
  const seed = join(base, 'seed')
  mkdirSync(base, { recursive: true })
  git(base, ['init', '-q', '--bare', '-b', 'main', remote])
  initRepo(seed)
  writeFileSync(join(seed, 'file.txt'), 'base\n')
  git(seed, ['add', '-A'])
  git(seed, ['commit', '-qm', 'base'])
  git(seed, ['push', '-q', remote, 'main'])

  const clone = target => {
    git(base, ['clone', '-q', remote, target])
    git(target, ['config', 'user.email', 'test@example.com'])
    git(target, ['config', 'user.name', 'Test User'])
    git(target, ['config', 'commit.gpgsign', 'false'])
    return target
  }
  const local = clone(join(base, 'local'))
  const peer = clone(join(base, 'peer'))
  const sessionId = `s-sync-${name}`
  const syncSessions = new Map([[sessionId, { header: { cwd: local } }]])
  const syncHandlers = createHandlers(createHost({ sessions: { get: id => syncSessions.get(id) }, ...overrides }))
  return { remote, local, peer, sessionId, syncSessions, handlers: syncHandlers }
}

/** Commit one line to `file` in a clone. */
function commitLine(repo, file, text) {
  writeFileSync(join(repo, file), text)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', `edit ${file}`])
}

/**
 * POST one sync request.
 * @param {Function} handler - the sync handler.
 * @param {unknown} body - JSON body, or a raw string.
 * @param {Record<string, string>} [headers] - request headers.
 * @param {string} [method] - HTTP method.
 */
async function postSync(handler, body, headers = { 'content-type': 'application/json' }, method = 'POST') {
  const response = await handler(new Request('http://127.0.0.1/api/vcs.sync', {
    method,
    headers,
    body: method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }))
  return { status: response.status, body: await response.json() }
}

async function postFetch(handler, body, headers = { 'content-type': 'application/json' }) {
  const response = await handler(new Request('http://127.0.0.1/api/vcs.fetch', {
    method: 'POST', headers, body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}

test('manual fetch updates only tracking refs, never prunes, and does not throttle explicit sync', async () => {
  const fixture = buildSyncFixture('fetch-only')
  const { local, peer, remote, handlers, sessionId } = fixture
  const body = { sessionId, repo: realpathSync(local) }
  const before = git(local, ['rev-parse', 'HEAD'])
  git(local, ['update-ref', 'refs/remotes/origin/stale', before])
  git(local, ['tag', 'local-tag'])
  git(local, ['config', 'fetch.prune', 'true'])
  git(local, ['config', 'remote.origin.pruneTags', 'true'])
  git(local, ['config', '--add', 'remote.origin.fetch', 'refs/heads/main:refs/heads/unintended'])
  commitLine(peer, 'incoming.txt', 'from peer\n')
  git(peer, ['tag', 'remote-tag'])
  git(peer, ['push', '-q', 'origin', 'main', 'remote-tag'])
  const incoming = git(remote, ['rev-parse', 'main'])
  writeFileSync(join(local, 'file.txt'), 'staged\n')
  git(local, ['add', 'file.txt'])
  writeFileSync(join(local, 'file.txt'), 'unstaged\n')
  const index = git(local, ['write-tree'])

  const denied = await postFetch(handlers.fetch, { ...body, mode: 'manual', remote: 'origin' })
  assert.equal(denied.status, 400)
  assert.equal(denied.body.error.code, 'fetch-refspec-unsupported')
  assert.match(denied.body.error.message, /branch tracking refs/u)
  assert.equal(git(local, ['rev-parse', 'refs/remotes/origin/main']), before)
  git(local, ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'])
  git(local, ['config', '--add', 'remote.origin.fetch', '^refs/heads/excluded'])
  git(peer, ['push', '-q', 'origin', 'main:excluded'])
  const fetched = await postFetch(handlers.fetch, { ...body, mode: 'manual', remote: 'origin' })
  assert.deepEqual([fetched.status, fetched.body.outcome, fetched.body.remote], [200, 'fetched', 'origin'])
  assert.ok(fetched.body.nextEligibleAt > Date.now())
  assert.equal(git(local, ['rev-parse', 'refs/remotes/origin/main']), incoming)
  assert.equal(git(local, ['rev-parse', 'refs/remotes/origin/stale']), before)
  assert.equal(git(local, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/excluded']), '')
  assert.equal(git(local, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags']), 'refs/heads/main\nrefs/tags/local-tag')
  assert.equal(git(local, ['rev-parse', 'HEAD']), before)
  assert.equal(git(local, ['write-tree']), index)
  assert.equal(await readFile(join(local, 'file.txt'), 'utf8'), 'unstaged\n')
  assert.equal(git(remote, ['rev-parse', 'main']), incoming)

  const fresh = await postFetch(handlers.fetch, { ...body, mode: 'auto' })
  assert.deepEqual(fresh, { status: 200, body: { ...fetched.body, outcome: 'skipped' } })
  git(local, ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'])
  git(local, ['config', 'fetch.prune', 'false'])
  git(local, ['config', 'remote.origin.pruneTags', 'false'])
  commitLine(peer, 'incoming.txt', 'another push\n')
  git(peer, ['push', '-q', 'origin', 'main'])
  const sync = await postSync(handlers.sync, body)
  assert.deepEqual(sync, { status: 200, body: { upstream: 'origin/main', pulled: 2, pushed: 0 } })
  assert.equal(git(local, ['rev-parse', 'HEAD']), git(remote, ['rev-parse', 'main']))
})

test('auto selects configured HEAD upstream, shares freshness across worktrees, and never fetches JJ', async () => {
  const called = []
  const fixture = buildSyncFixture('fetch-target', { subprocess: {
    ...fakeSubprocess,
    spawn(spec) {
      if (!spec.argv.includes('fetch')) return fakeSubprocess.spawn(spec)
      called.push(spec)
      return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: {} }
    },
  } })
  const { local, remote, handlers, sessionId, syncSessions } = fixture
  const body = { sessionId, repo: realpathSync(local), mode: 'auto' }
  git(local, ['remote', 'set-url', 'origin', 'https://example.test/repository'])
  git(local, ['remote', 'add', '-t', 'never-fetched', 'other', 'git@example.test:other'])
  git(local, ['branch', '--unset-upstream'])
  assert.deepEqual(await postFetch(handlers.fetch, body), { status: 200, body: { outcome: 'skipped' } })
  assert.equal(called.length, 0)

  git(local, ['config', 'branch.main.remote', 'other'])
  git(local, ['config', 'branch.main.merge', 'refs/heads/never-fetched'])
  const sibling = join(dirname(local), 'sibling')
  git(local, ['worktree', 'add', '-qb', 'sibling', sibling])
  git(sibling, ['config', 'branch.sibling.remote', 'other'])
  git(sibling, ['config', 'branch.sibling.merge', 'refs/heads/main'])
  syncSessions.set('s-fetch-sibling', { header: { cwd: sibling } })

  const first = await postFetch(handlers.fetch, { ...body, remote: 'origin' })
  assert.deepEqual([first.status, first.body.outcome, first.body.remote], [200, 'fetched', 'other'])
  assert.equal(called.length, 1)
  assert.deepEqual(called[0].argv.slice(-4), ['--', 'other', '+refs/heads/never-fetched:refs/remotes/other/never-fetched', '^refs/heads/HEAD'])
  assert.match(called[0].env.GIT_SSH_COMMAND, /BatchMode=yes/u)
  assert.equal(called[0].env.GIT_ALLOW_PROTOCOL, 'https:ssh')
  assert.deepEqual(await postFetch(handlers.fetch, { ...body, repo: realpathSync(sibling), sessionId: 's-fetch-sibling' }),
    { status: 200, body: { ...first.body, outcome: 'skipped' } })

  mkdirSync(join(local, '.jj'))
  assert.deepEqual(await postFetch(handlers.fetch, body), { status: 200, body: { outcome: 'skipped' } })
  assert.equal((await postFetch(handlers.fetch, { ...body, mode: 'manual', remote: 'other' })).status, 400)
  assert.equal(called.length, 1)
  assert.equal(git(remote, ['rev-parse', 'main']), git(local, ['rev-parse', 'HEAD']))
})

test('manual fetch prefers upstream remote, fetches all remotes when no upstream, and fails on zero remotes', async () => {
  const sync = buildSyncFixture('fetch-multi-remote')
  const { local, peer, remote, handlers, sessionId } = sync
  const otherRemote = join(dirname(local), 'other-remote.git')
  git(dirname(local), ['clone', '-q', '--bare', remote, otherRemote])
  git(local, ['remote', 'add', 'other', otherRemote])
  git(peer, ['remote', 'add', 'other', otherRemote])
  const body = { sessionId, repo: realpathSync(local) }

  commitLine(peer, 'file.txt', 'base\nstep1\n')
  git(peer, ['push', '-q', 'origin', 'main'])
  git(peer, ['push', '-q', 'other', 'main'])
  const step1 = git(peer, ['rev-parse', 'HEAD'])

  // With an upstream configured, manual fetch without a named remote targets only that upstream remote.
  const targeted = await postFetch(handlers.fetch, { ...body, mode: 'manual' })
  assert.equal(targeted.status, 200)
  assert.equal(targeted.body.outcome, 'fetched')
  assert.equal(targeted.body.remote, 'origin')
  assert.equal('remotes' in targeted.body, false)
  assert.equal(git(local, ['rev-parse', 'refs/remotes/origin/main']), step1)
  assert.deepEqual(git(local, ['for-each-ref', '--format=%(refname)', 'refs/remotes/other/main']), '')

  // Without an upstream, background auto fetch skips multiple remotes while manual fetch refreshes every remote.
  git(local, ['branch', '--unset-upstream'])
  commitLine(peer, 'file.txt', 'base\nstep1\nstep2\n')
  git(peer, ['push', '-q', 'origin', 'main'])
  git(peer, ['push', '-q', 'other', 'main'])
  const step2 = git(peer, ['rev-parse', 'HEAD'])

  assert.deepEqual(await postFetch(handlers.fetch, { ...body, mode: 'auto' }), { status: 200, body: { outcome: 'skipped' } })
  const allRemotes = await postFetch(handlers.fetch, { ...body, mode: 'manual' })
  assert.equal(allRemotes.status, 200)
  assert.equal(allRemotes.body.outcome, 'fetched')
  assert.deepEqual(allRemotes.body.remotes, ['origin', 'other'])
  assert.equal(allRemotes.body.remote, 'origin')
  assert.ok(allRemotes.body.nextEligibleAt > Date.now())
  assert.equal(git(local, ['rev-parse', 'refs/remotes/origin/main']), step2)
  assert.equal(git(local, ['rev-parse', 'refs/remotes/other/main']), step2)

  git(local, ['remote', 'remove', 'origin'])
  git(local, ['remote', 'remove', 'other'])
  const noRemote = await postFetch(handlers.fetch, { ...body, mode: 'manual' })
  assert.equal(noRemote.status, 409)
  assert.equal(noRemote.body.error.code, 'no-remote')
})

test('fetch rejects untrusted request shape, skips unsafe background transports, and reports manual failure', async () => {
  const fixture = buildSyncFixture('fetch-rejections')
  const { local, remote, handlers, sessionId } = fixture
  const body = { sessionId, repo: realpathSync(local) }
  for (const [input, status, code] of [
    [{ ...body, mode: 'unknown' }, 400, 'bad-request'],
    [{ ...body, mode: 'manual', remote: '--all' }, 400, 'bad-request'],
    [{ ...body, mode: 'manual', remote: remote }, 400, 'bad-request'],
    [{ ...body, mode: 'manual', worktree: body.repo }, 403, 'forbidden'],
    [{ ...body, mode: 'manual', repo: plainPath }, 400, 'not-a-repo'],
  ]) {
    const denied = await postFetch(handlers.fetch, input)
    assert.equal(denied.status, status)
    assert.equal(denied.body.error.code, code)
  }
  const crossSite = await postFetch(handlers.fetch, { ...body, mode: 'auto' }, { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' })
  assert.equal(crossSite.status, 403)
  const marker = join(dirname(local), 'executed')
  git(local, ['remote', 'set-url', 'origin', 'https://example.test/repository'])
  git(local, ['config', 'remote.origin.vcs', 'ssh'])
  git(local, ['config', 'core.sshCommand', `touch ${marker}`])
  const skipped = await postFetch(handlers.fetch, { ...body, mode: 'auto' })
  assert.deepEqual([skipped.status, skipped.body.outcome, skipped.body.remote], [200, 'skipped', 'origin'])
  assert.ok(skipped.body.nextEligibleAt >= Date.now() + 299_000)
  await assert.rejects(stat(marker), { code: 'ENOENT' })
  git(local, ['config', '--unset', 'remote.origin.vcs'])
  git(local, ['remote', 'set-url', 'origin', join(dirname(local), 'nonexistent')])
  const failed = await postFetch(handlers.fetch, { ...body, mode: 'manual' })
  assert.equal(failed.status, 502)
  assert.equal(failed.body.error.code, 'remote-failed')
  assert.ok(!JSON.stringify(failed.body).includes(dirname(local)))
})

test('fetch schedule caps global auto work, reserves explicit writes, and joins overlapping manual requests', async () => {
  const time = 1000
  const schedule = createFetchSchedule(() => time)
  const target = { store: '/one/.git', remote: 'origin', keys: ['/one/.git', '/one'] }
  const sibling = { ...target, keys: ['/one/.git', '/sibling'] }
  const other = { store: '/two/.git', remote: 'origin', keys: ['/two/.git'] }
  const third = { store: '/three/.git', remote: 'origin', keys: ['/three/.git'] }
  const fail = () => assert.fail('A skipped or joined fetch must not start another command')
  const firstRelease = Promise.withResolvers<void>()
  const otherRelease = Promise.withResolvers<void>()
  const first = schedule.fetch(target, 'auto', () => firstRelease.promise, fail)
  const second = schedule.fetch(other, 'auto', () => otherRelease.promise, fail)
  assert.deepEqual(await schedule.fetch(sibling, 'auto', fail, fail), { outcome: 'skipped', remote: 'origin' })
  assert.deepEqual(await schedule.fetch(third, 'auto', fail, fail), { outcome: 'skipped', remote: 'origin' })
  const manual = schedule.fetch(sibling, 'manual', fail, fail)
  const writer = schedule.beginWrite(sibling.keys)!
  assert.equal(schedule.beginWrite(target.keys), undefined)
  let ready = false
  void writer.ready.then(() => { ready = true })
  const anotherRemote = { ...sibling, remote: 'other' }
  otherRelease.resolve()
  await second
  assert.equal(ready, false)
  assert.deepEqual(await schedule.fetch(anotherRemote, 'auto', fail, fail), { outcome: 'skipped', remote: 'other' })
  firstRelease.resolve()
  assert.deepEqual(await first, { outcome: 'fetched', remote: 'origin', nextEligibleAt: time + 180_000 })
  assert.deepEqual(await manual, await first)
  await writer.ready
  assert.equal(ready, true)
  assert.deepEqual(await schedule.fetch(anotherRemote, 'auto', fail, fail), { outcome: 'skipped', remote: 'other' })
  writer.release()
  assert.equal((await schedule.fetch(anotherRemote, 'auto', async () => {}, fail)).outcome, 'fetched')
})

test('fetch schedule backs off failures 5, 15, then 30 minutes and resets after successful manual retry', async () => {
  let now = 1000
  const schedule = createFetchSchedule(() => now)
  const target = { store: '/one/.git', remote: 'origin', keys: ['/one/.git'] }
  const fail = () => assert.fail('A throttled fetch must not start another command')
  const failure = async () => { throw new Error('timed out') }
  for (const minutes of [5, 15, 30, 30]) {
    const nextEligibleAt = now + minutes * 60_000
    const expected = { outcome: 'skipped', remote: 'origin', nextEligibleAt }
    assert.deepEqual(await schedule.fetch(target, 'auto', failure, fail), expected)
    now = nextEligibleAt - 1
    assert.deepEqual(await schedule.fetch(target, 'auto', fail, fail), expected)
    now += 1
  }
  const running = schedule.fetch(target, 'auto', failure, fail)
  const manual = schedule.fetch(target, 'manual', async () => {}, fail)
  assert.equal((await running).outcome, 'skipped')
  assert.deepEqual(await manual, { outcome: 'fetched', remote: 'origin', nextEligibleAt: now + 180_000 })
  now += 180_000
  assert.equal((await schedule.fetch(target, 'auto', failure, fail)).nextEligibleAt, now + 300_000)
})

test('sync pushes commits the upstream lacks, then fast-forwards commits it gained, then reports level', async () => {
  const sync = buildSyncFixture('sync-flow')
  const repoPath = realpathSync(sync.local)
  const body = { sessionId: sync.sessionId, repo: repoPath }

  commitLine(sync.local, 'file.txt', 'base\nlocal\n')
  const localHead = git(sync.local, ['rev-parse', 'HEAD'])
  const pushed = await postSync(sync.handlers.sync, body)
  assert.equal(pushed.status, 200)
  assert.deepEqual(pushed.body, { upstream: 'origin/main', pulled: 0, pushed: 1 })
  assert.equal(git(sync.remote, ['rev-parse', 'main']), localHead)

  git(sync.peer, ['pull', '-q', '--ff-only'])
  commitLine(sync.peer, 'other.txt', 'peer\n')
  commitLine(sync.peer, 'other.txt', 'peer\nagain\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const peerHead = git(sync.peer, ['rev-parse', 'HEAD'])
  // An unrelated working-tree edit rides along a fast-forward untouched.
  writeFileSync(join(sync.local, 'file.txt'), 'base\nlocal\nuncommitted\n')
  const pulled = await postSync(sync.handlers.sync, body)
  assert.equal(pulled.status, 200)
  assert.deepEqual(pulled.body, { upstream: 'origin/main', pulled: 2, pushed: 0 })
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), peerHead)
  assert.equal(await readFile(join(sync.local, 'file.txt'), 'utf8'), 'base\nlocal\nuncommitted\n')

  const level = await postSync(sync.handlers.sync, body)
  assert.equal(level.status, 200)
  assert.deepEqual(level.body, { upstream: 'origin/main', pulled: 0, pushed: 0 })
  assert.equal(git(sync.remote, ['rev-parse', 'main']), peerHead)
})

test('sync leaves a diverged branch and a blocked fast-forward exactly as they were', async () => {
  const sync = buildSyncFixture('sync-refuse')
  const body = { sessionId: sync.sessionId, repo: realpathSync(sync.local) }

  commitLine(sync.peer, 'file.txt', 'base\npeer\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const remoteHead = git(sync.remote, ['rev-parse', 'main'])

  // Behind only, but the incoming change touches a file edited locally.
  writeFileSync(join(sync.local, 'file.txt'), 'base\nmine\n')
  const localHead = git(sync.local, ['rev-parse', 'HEAD'])
  const blocked = await postSync(sync.handlers.sync, body)
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error.code, 'pull-blocked')
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), localHead)
  assert.equal(await readFile(join(sync.local, 'file.txt'), 'utf8'), 'base\nmine\n')

  // Ahead and behind: nothing merges, rebases, or pushes.
  git(sync.local, ['checkout', '-q', '--', 'file.txt'])
  commitLine(sync.local, 'local.txt', 'local\n')
  const divergedHead = git(sync.local, ['rev-parse', 'HEAD'])
  const diverged = await postSync(sync.handlers.sync, body)
  assert.equal(diverged.status, 409)
  assert.equal(diverged.body.error.code, 'diverged')
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), divergedHead)
  assert.equal(git(sync.remote, ['rev-parse', 'main']), remoteHead)
})

test('sync reports a push or fetch the remote refused without moving either side', async () => {
  // A remote hook declining the update.
  const declined = buildSyncFixture('sync-declined')
  writeFileSync(join(declined.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "protected" >&2\nexit 1\n', { mode: 0o755 })
  commitLine(declined.local, 'local.txt', 'local\n')
  const before = git(declined.remote, ['rev-parse', 'main'])
  const refused = await postSync(declined.handlers.sync, { sessionId: declined.sessionId, repo: realpathSync(declined.local) })
  assert.equal(refused.status, 502)
  assert.equal(refused.body.error.code, 'remote-failed')
  assert.equal(git(declined.remote, ['rev-parse', 'main']), before)

  // A remote that cannot be reached fails the fetch the same way.
  git(declined.local, ['remote', 'set-url', 'origin', join(fixture.scratch, 'missing-remote.git')])
  const unreachable = await postSync(declined.handlers.sync, { sessionId: declined.sessionId, repo: realpathSync(declined.local) })
  assert.equal(unreachable.status, 502)
  assert.equal(unreachable.body.error.code, 'remote-failed')
  assert.equal(JSON.stringify(unreachable.body).includes(fixture.scratch), false)
})

test('sync needs a checked-out branch with an upstream', async () => {
  const sync = buildSyncFixture('sync-upstream')
  const body = { sessionId: sync.sessionId, repo: realpathSync(sync.local) }

  git(sync.local, ['checkout', '-qb', 'topic'])
  commitLine(sync.local, 'topic.txt', 'topic\n')
  const untracked = await postSync(sync.handlers.sync, body)
  assert.equal(untracked.status, 409)
  assert.equal(untracked.body.error.code, 'no-upstream')
  assert.equal(git(sync.remote, ['branch', '--list', 'topic']), '')

  git(sync.local, ['checkout', '-q', '--detach'])
  const detached = await postSync(sync.handlers.sync, body)
  assert.equal(detached.status, 409)
  assert.equal(detached.body.error.code, 'no-upstream')
})

test('sync accepts only same-origin JSON POSTs for a discovered repository it can sync', async () => {
  const sync = buildSyncFixture('sync-request')
  const body = { sessionId: sync.sessionId, repo: realpathSync(sync.local) }
  commitLine(sync.local, 'local.txt', 'local\n')
  const remoteHead = git(sync.remote, ['rev-parse', 'main'])

  const cases = [
    [await postSync(sync.handlers.sync, body, { 'content-type': 'application/json' }, 'GET'), 400, 'bad-request'],
    [await postSync(sync.handlers.sync, body, { 'content-type': 'text/plain' }), 400, 'bad-request'],
    [await postSync(sync.handlers.sync, body, { 'content-type': 'application/x-www-form-urlencoded' }), 400, 'bad-request'],
    [await postSync(sync.handlers.sync, body, { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }), 403, 'forbidden'],
    [await postSync(sync.handlers.sync, body, { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }), 403, 'forbidden'],
    [await postSync(sync.handlers.sync, '{not json'), 400, 'bad-request'],
    [await postSync(sync.handlers.sync, [body]), 400, 'bad-request'],
    [await postSync(sync.handlers.sync, { sessionId: sync.sessionId }), 400, 'bad-request'],
    [await postSync(sync.handlers.sync, { ...body, sessionId: 's-missing' }), 409, 'no-session'],
    [await postSync(sync.handlers.sync, { ...body, repo: plainPath }), 400, 'not-a-repo'],
  ]
  for (const [answer, status, code] of cases) {
    assert.equal(answer.status, status, code)
    assert.equal(answer.body.error.code, code)
  }
  assert.equal(git(sync.remote, ['rev-parse', 'main']), remoteHead)

  const accepted = await postSync(sync.handlers.sync, body, {
    'content-type': 'application/json; charset=utf-8',
    'sec-fetch-site': 'same-origin',
  })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.pushed, 1)

  for (const badMode of ['force', 123, 'fetch']) {
    const rejected = await postSync(sync.handlers.sync, { ...body, mode: badMode })
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.error.code, 'bad-request')
  }
})

test('sync pull fast-forwards only, never pushes ahead commits, and refuses divergence', async () => {
  const sync = buildSyncFixture('sync-pull-mode')
  const body = { sessionId: sync.sessionId, repo: realpathSync(sync.local), mode: 'pull' }

  commitLine(sync.peer, 'peer.txt', 'peer1\n')
  commitLine(sync.peer, 'peer.txt', 'peer2\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const peerHead = git(sync.peer, ['rev-parse', 'HEAD'])

  const ff = await postSync(sync.handlers.sync, body)
  assert.deepEqual(ff, { status: 200, body: { upstream: 'origin/main', pulled: 2, pushed: 0 } })
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), peerHead)

  // Ahead only: pull stays a no-op and does not push local commits.
  commitLine(sync.local, 'local.txt', 'local\n')
  const localHead = git(sync.local, ['rev-parse', 'HEAD'])
  const aheadNoop = await postSync(sync.handlers.sync, body)
  assert.deepEqual(aheadNoop, { status: 200, body: { upstream: 'origin/main', pulled: 0, pushed: 0 } })
  assert.equal(git(sync.remote, ['rev-parse', 'main']), peerHead)
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), localHead)

  // Diverged: pull refuses cleanly without merging or pushing.
  commitLine(sync.peer, 'peer.txt', 'peer3\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const divergedRemoteHead = git(sync.remote, ['rev-parse', 'main'])
  const diverged = await postSync(sync.handlers.sync, body)
  assert.equal(diverged.status, 409)
  assert.equal(diverged.body.error.code, 'diverged')
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), localHead)
  assert.equal(git(sync.remote, ['rev-parse', 'main']), divergedRemoteHead)
})

test('sync pull-rebase fast-forwards, rebases clean divergence, and aborts cleanly on conflict', async () => {
  const sync = buildSyncFixture('sync-pull-rebase-mode')
  const body = { sessionId: sync.sessionId, repo: realpathSync(sync.local), mode: 'pull-rebase' }

  // Behind only: fast-forwards without reporting rebase.
  commitLine(sync.peer, 'peer.txt', 'peer1\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const behindHead = git(sync.peer, ['rev-parse', 'HEAD'])
  const ff = await postSync(sync.handlers.sync, body)
  assert.deepEqual(ff, { status: 200, body: { upstream: 'origin/main', pulled: 1, pushed: 0 } })
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), behindHead)

  // Diverged on disjoint files: rebases local commit onto upstream and does not push.
  commitLine(sync.local, 'local.txt', 'local\n')
  commitLine(sync.peer, 'peer.txt', 'peer2\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const remoteAfterPeer2 = git(sync.remote, ['rev-parse', 'main'])
  const rebased = await postSync(sync.handlers.sync, body)
  assert.deepEqual(rebased, { status: 200, body: { upstream: 'origin/main', pulled: 1, pushed: 0, rebased: true } })
  assert.equal(git(sync.local, ['rev-parse', 'HEAD^']), remoteAfterPeer2)
  assert.equal(git(sync.remote, ['rev-parse', 'main']), remoteAfterPeer2)

  // Diverged on the same file line: aborts rebase and leaves HEAD and worktree intact.
  commitLine(sync.local, 'file.txt', 'base\nlocal-conflict\n')
  commitLine(sync.peer, 'file.txt', 'base\npeer-conflict\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const beforeConflictHead = git(sync.local, ['rev-parse', 'HEAD'])
  const conflict = await postSync(sync.handlers.sync, body)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'rebase-blocked')
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), beforeConflictHead)
  assert.equal(await readFile(join(sync.local, 'file.txt'), 'utf8'), 'base\nlocal-conflict\n')
  await assert.rejects(stat(join(sync.local, '.git', 'REBASE_HEAD')), { code: 'ENOENT' })
  await assert.rejects(stat(join(sync.local, '.git', 'rebase-merge')), { code: 'ENOENT' })

  // Pre-existing rebase in progress is refused immediately.
  assert.throws(() => git(sync.local, ['rebase', 'origin/main']))
  const inProgress = await postSync(sync.handlers.sync, body)
  assert.equal(inProgress.status, 409)
  assert.equal(inProgress.body.error.code, 'rebase-blocked')
  git(sync.local, ['rebase', '--abort'])
})

test('sync push pushes without fetching and publishes unpublished branches when remote is unambiguous', async () => {
  const sync = buildSyncFixture('sync-push-mode')
  const body = { sessionId: sync.sessionId, repo: realpathSync(sync.local), mode: 'push' }

  // Level returns 0 pushed; ahead pushes without fetching.
  assert.deepEqual(await postSync(sync.handlers.sync, body), {
    status: 200,
    body: { upstream: 'origin/main', pulled: 0, pushed: 0 },
  })
  commitLine(sync.local, 'local.txt', 'local\n')
  const localHead = git(sync.local, ['rev-parse', 'HEAD'])
  assert.deepEqual(await postSync(sync.handlers.sync, body), {
    status: 200,
    body: { upstream: 'origin/main', pulled: 0, pushed: 1 },
  })
  assert.equal(git(sync.remote, ['rev-parse', 'main']), localHead)

  // Peer advances upstream: push rejects non-ff without fetching or fast-forwarding.
  git(sync.peer, ['pull', '-q', '--ff-only'])
  commitLine(sync.peer, 'peer.txt', 'peer\n')
  git(sync.peer, ['push', '-q', 'origin', 'main'])
  const rejected = await postSync(sync.handlers.sync, body)
  assert.equal(rejected.status, 502)
  assert.equal(rejected.body.error.code, 'remote-failed')
  assert.equal(git(sync.local, ['rev-parse', 'HEAD']), localHead)
  assert.equal(git(sync.local, ['rev-parse', 'refs/remotes/origin/main']), localHead)

  // Unpublished branch with a single remote publishes and sets upstream.
  git(sync.local, ['checkout', '-qb', 'topic'])
  commitLine(sync.local, 'topic.txt', 'topic1\n')
  const topicHead = git(sync.local, ['rev-parse', 'HEAD'])
  const published = await postSync(sync.handlers.sync, body)
  assert.deepEqual(published, { status: 200, body: { upstream: 'origin/topic', pulled: 0, pushed: 1, published: true } })
  assert.equal(git(sync.remote, ['rev-parse', 'topic']), topicHead)
  assert.equal(git(sync.local, ['config', '--get', 'branch.topic.remote']), 'origin')
  assert.equal(git(sync.local, ['config', '--get', 'branch.topic.merge']), 'refs/heads/topic')

  // Subsequent push on now-published branch uses normal push response without `published`.
  assert.deepEqual(await postSync(sync.handlers.sync, body), {
    status: 200,
    body: { upstream: 'origin/topic', pulled: 0, pushed: 0 },
  })

  // Multiple remotes require remote.pushDefault or checkout.defaultRemote to publish.
  const otherRemote = join(dirname(sync.local), 'other-remote.git')
  git(dirname(sync.local), ['clone', '-q', '--bare', sync.remote, otherRemote])
  git(sync.local, ['remote', 'add', 'other', otherRemote])
  git(sync.local, ['checkout', '-qb', 'topic2'])
  commitLine(sync.local, 'topic2.txt', 'topic2\n')
  const ambiguous = await postSync(sync.handlers.sync, body)
  assert.equal(ambiguous.status, 409)
  assert.equal(ambiguous.body.error.code, 'multiple-remotes')

  git(sync.local, ['config', 'checkout.defaultRemote', 'origin'])
  const byCheckoutDefault = await postSync(sync.handlers.sync, body)
  assert.deepEqual(byCheckoutDefault, { status: 200, body: { upstream: 'origin/topic2', pulled: 0, pushed: 1, published: true } })

  git(sync.local, ['checkout', '-qb', 'topic3'])
  commitLine(sync.local, 'topic3.txt', 'topic3\n')
  git(sync.local, ['config', 'remote.pushDefault', 'other'])
  const byPushDefault = await postSync(sync.handlers.sync, body)
  assert.deepEqual(byPushDefault, { status: 200, body: { upstream: 'other/topic3', pulled: 0, pushed: 5, published: true } })

  // Zero remotes fail cleanly with 409 no-remote.
  git(sync.local, ['checkout', '-qb', 'topic4'])
  git(sync.local, ['remote', 'remove', 'origin'])
  git(sync.local, ['remote', 'remove', 'other'])
  const noRemote = await postSync(sync.handlers.sync, body)
  assert.equal(noRemote.status, 409)
  assert.equal(noRemote.body.error.code, 'no-remote')
})

test('sync is refused for a backend without the capability', { skip: !HAS_JJ }, async () => {
  const before = jj(fixture.jj, ['op', 'log', '--no-graph', '-T', 'id', '--limit', '1'])
  const answer = await postSync(handlers.sync, { sessionId: 's-jj', repo: jjPath })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.error.code, 'bad-request')
  assert.equal(jj(fixture.jj, ['op', 'log', '--no-graph', '-T', 'id', '--limit', '1']), before)
})

test('a second sync of the same repository is refused while the first runs', async () => {
  const { createBackends } = await import('../lib/vcs/index.js')
  const host = createHost()
  const real = createBackends(host)
  let release
  let started = 0
  const gate = new Promise(resolve => { release = resolve })
  const gated = Object.create(real.get('git'))
  gated.sync = async () => {
    started += 1
    await gate
    return { upstream: 'origin/main', pulled: 0, pushed: 0 }
  }
  const gatedHandlers = createHandlers(host, {
    backends: { get: id => (id === 'git' ? gated : real.get(id)), list: () => real.list() },
  })
  const body = { sessionId: 's-main', repo: mainPath }

  const first = postSync(gatedHandlers.sync, body)
  while (started === 0) await new Promise(resolve => { setTimeout(resolve, 5) })
  const second = await postSync(gatedHandlers.sync, body)
  assert.equal(second.status, 409)
  assert.equal(second.body.error.code, 'busy')
  release()
  assert.equal((await first).status, 200)

  // The lock is released with the answer, so the next sync runs.
  const third = await postSync(gatedHandlers.sync, body)
  assert.equal(third.status, 200)
  assert.equal(started, 2)
})

test('sync diagnostics keep the last stderr lines and drop URL credentials', async () => {
  const { redactDetail } = await import('../lib/git-utils.js')
  assert.equal(
    redactDetail('hint: one\n\nfatal: unable to access \'https://user:token@example.com/repo.git/\'\nfatal: two\nfatal: three\n'),
    "fatal: unable to access 'https://***@example.com/repo.git/' | fatal: two | fatal: three",
  )
  assert.equal(redactDetail(''), '')
})

/** Decode the overview route's streamed answer, or its single-repository preflight error. */
async function jjOverview(ctx, params) {
  const response = await createHandlers(ctx).overview(new Request(`http://127.0.0.1${route('/api/vcs.overview', { sessionId: 'source', ...params })}`))
  if (response.status !== 200) return { status: response.status, error: (await response.json()).error }
  return { status: response.status, lines: (await response.text()).trimEnd().split('\n').map(line => JSON.parse(line)) }
}

const jjOperationHead = cwd => jj(cwd, ['--ignore-working-copy', '--at-op=@', 'op', 'log', '--no-graph', '-n', '1', '-T', 'id'])

test('Jujutsu overview reads bookmarks, tracked distances, workspaces, and anonymous heads without snapshotting', { skip: !HAS_JJ }, async t => {
  const { source, scratch, ctx } = lifecycleFixture(t, 'colocated')
  const publisher = join(scratch, 'publisher')
  jj(scratch, ['git', 'init', '--no-colocate', publisher])
  jj(publisher, ['describe', '-m', 'Base'])
  jj(publisher, ['new', '-m', 'Trunk'])
  const trunk = recordedJjHead(publisher)
  jj(publisher, ['bookmark', 'create', 'main', 'gone'])
  jj(publisher, ['new', '-m', 'Published'])
  const published = recordedJjHead(publisher)
  jj(publisher, ['bookmark', 'create', 'ahead'])
  jj(publisher, ['new', '-m', 'Remote ahead'])
  const remoteAhead = recordedJjHead(publisher)
  jj(publisher, ['bookmark', 'create', 'behind'])
  jj(publisher, ['new', 'main', '-m', 'Foreign'])
  const foreign = recordedJjHead(publisher)
  jj(publisher, ['bookmark', 'create', 'foreign'])
  jj(publisher, ['git', 'export'])

  jj(source, ['git', 'remote', 'add', 'origin', join(publisher, '.jj', 'repo', 'store', 'git')])
  jj(source, ['git', 'fetch', '--remote', 'origin'])
  jj(source, ['bookmark', 'track', 'main', 'ahead', 'behind', 'gone', '--remote', 'origin'])
  jj(source, ['bookmark', 'set', 'behind', '--allow-backwards', '-r', published])
  jj(source, ['new', 'gone', '-m', 'Local before remote deletion'])
  const gone = recordedJjHead(source)
  jj(source, ['bookmark', 'set', 'gone'])
  jj(publisher, ['bookmark', 'delete', 'gone'])
  jj(publisher, ['git', 'export'])
  jj(source, ['git', 'fetch', '--remote', 'origin'])
  const fetchTime = Number(jj(source, ['--ignore-working-copy', '--at-op=@', 'op', 'log', '-G', '-n', '1', '-T', 'time.end().format("%s")']))
  assert.ok(fetchTime > 0)

  // A named placeholder is kept in the graph, but doesn't count in any distance.
  jj(source, ['new', 'ahead'])
  const placeholder = recordedJjHead(source)
  jj(source, ['bookmark', 'create', 'placeholder'])
  jj(source, ['new', '-m', 'Ahead locally'])
  const localAhead = recordedJjHead(source)
  jj(source, ['bookmark', 'set', 'ahead'])
  jj(source, ['bookmark', 'create', 'also-ahead'])
  jj(source, ['tag', 'set', 'v1', '-r', trunk])

  jj(source, ['new', 'main', '-m', 'Anonymous only here'])
  const anonymous = recordedJjHead(source)
  const changeId = jj(source, ['--ignore-working-copy', 'log', '-G', '-r', '@', '-T', 'change_id.short()'])
  jj(source, ['new', '--no-edit', 'main'])
  const loosePlaceholder = jj(source, ['--ignore-working-copy', 'log', '-G', '-r',
    'heads(mutable()) & empty() & description(exact:"")', '-T', 'commit_id ++ "\\n"'])
  assert.ok(loosePlaceholder.split('\n').some(id => id !== '0'.repeat(40) && /^[0-9a-f]{40}$/u.test(id)))
  const linked = join(source, 'review')
  jj(source, ['workspace', 'add', '--name', 'review', '-r', 'foreign@origin', linked])
  const linkedHead = recordedJjHead(linked)

  jj(source, ['new', 'ahead'])
  writeFileSync(join(source, 'dirty.txt'), 'recorded change\n')
  jj(source, ['status'])
  const dirtyHead = recordedJjHead(source)
  assert.notEqual(dirtyHead, localAhead)
  writeFileSync(join(source, 'not-snapshotted.txt'), 'unrecorded change\n')
  const before = jjOperationHead(source)

  const fetchHeadFile = join(source, '.git', 'FETCH_HEAD')
  writeFileSync(fetchHeadFile, '')
  utimesSync(fetchHeadFile, fetchTime - 100, fetchTime - 100)
  const answer = await jjOverview(ctx, { repo: source })
  assert.deepEqual(answer.lines?.map(line => line.type), ['scope', 'repository', 'done'], JSON.stringify(answer))
  const { repository } = answer.lines[1]
  assert.equal(repository.path, source)
  assert.equal(repository.registered, true)
  assert.equal(repository.vcs, 'jujutsu')
  assert.equal(repository.supported, true)
  assert.equal(repository.truncated, false)
  assert.equal(repository.tags, 1)
  assert.deepEqual(repository.remotes, ['origin'])
  assert.deepEqual(repository.baselines, [{ name: 'main@origin', ahead: 0, behind: 0 }])
  assert.equal(repository.fetchedAt, fetchTime, 'operation-log time wins over older FETCH_HEAD')
  assert.deepEqual(repository.checkouts, [
    { path: source, branch: 'ahead', head: localAhead, workingCopy: dirtyHead, primary: true, locked: false, dirty: 1, operation: null },
    { path: linked, branch: null, head: foreign, workingCopy: linkedHead, primary: false, locked: false, dirty: 0, operation: null },
  ])
  const counts = ['kind', 'sha', 'ahead', 'behind', 'unique']
  assert.deepEqual(Object.fromEntries(repository.pointers.map(p => [p.name, counts.map(field => p[field])])), {
    main: ['branch', trunk, 0, 0, 0],
    'main@origin': ['remote', trunk, 0, 0, 0],
    ahead: ['branch', localAhead, 2, 0, 1],
    'ahead@origin': ['remote', published, 1, 0, 0],
    'also-ahead': ['branch', localAhead, 2, 0, 1],
    behind: ['branch', published, 1, 0, 0],
    'behind@origin': ['remote', remoteAhead, 2, 0, 0],
    gone: ['branch', gone, 1, 0, 1],
    'foreign@origin': ['remote', foreign, 1, 0, 0],
    placeholder: ['branch', placeholder, 1, 0, 0],
    [linked]: ['detached', foreign, 1, 0, 0],
    [changeId]: ['detached', anonymous, 1, 0, 1],
  })
  const pointers = new Map(repository.pointers.map(p => [p.name, p]))
  assert.ok(repository.pointers.every(p => p.base === 'main@origin'))
  assert.deepEqual(repository.pointers.filter(p => p.isBase).map(p => p.name), ['main@origin'])
  assert.deepEqual(pointers.get('ahead').track, { ahead: 1, behind: 0 })
  assert.equal(pointers.get('ahead').upstream, 'ahead@origin')
  assert.deepEqual(pointers.get('behind').track, { ahead: 0, behind: 1 })
  assert.equal(pointers.get('behind').upstream, 'behind@origin')
  assert.deepEqual(pointers.get('main').track, { ahead: 0, behind: 0 })
  assert.equal(pointers.get('main').upstream, 'main@origin')
  assert.deepEqual(pointers.get('gone').track, { ahead: 0, behind: 0, gone: true })
  assert.equal(pointers.get('gone').upstream, 'gone@origin')
  assert.equal(pointers.get('gone').bookmarkConflict, true)
  assert.equal(pointers.get('foreign@origin').remote, 'origin')
  assert.equal(pointers.get('foreign@origin').branch, 'foreign')
  assert.equal(pointers.get('ahead').checkout, source)
  assert.equal(pointers.get('also-ahead').checkout, source)
  assert.equal(pointers.get(linked).checkout, linked)
  assert.equal(pointers.get(changeId).checkout, undefined)
  assert.equal(pointers.get(changeId).subject, 'Anonymous only here')

  utimesSync(fetchHeadFile, fetchTime + 100, fetchTime + 100)
  const newer = await jjOverview(ctx, {})
  assert.deepEqual(newer.lines?.map(line => line.type), ['scope', 'repository', 'done'], JSON.stringify(newer))
  assert.equal(newer.lines[1].repository.fetchedAt, fetchTime + 100, 'newer colocated FETCH_HEAD wins')
  assert.equal(jjOperationHead(source), before)
  assert.equal(recordedJjHead(source), dirtyHead, 'the new file was not snapshotted')
  assert.equal(recordedJjHead(linked), linkedHead)
})

test('Jujutsu overview handles a conflicted merge workspace as its own position', { skip: !HAS_JJ }, async t => {
  const { source, ctx } = lifecycleFixture(t, 'jujutsu')
  writeFileSync(join(source, 'file'), 'base\n')
  jj(source, ['describe', '-m', 'Base'])
  jj(source, ['bookmark', 'create', 'main'])
  jj(source, ['new', '-m', 'One'])
  writeFileSync(join(source, 'file'), 'one\n')
  jj(source, ['bookmark', 'create', 'one'])
  jj(source, ['new', 'main', '-m', 'Two'])
  writeFileSync(join(source, 'file'), 'two\n')
  jj(source, ['bookmark', 'create', 'two'])
  jj(source, ['new', 'one', 'two'])
  const merge = recordedJjHead(source)
  const before = jjOperationHead(source)

  const { lines } = await jjOverview(ctx, { repo: source })
  assert.deepEqual(lines?.map(line => line.type), ['scope', 'repository', 'done'], JSON.stringify(lines))
  const { repository } = lines[1]
  assert.deepEqual(repository.checkouts, [
    { path: source, branch: null, head: merge, workingCopy: merge, primary: true, locked: false, dirty: 0, operation: 'conflict' },
  ])
  assert.deepEqual(repository.pointers.filter(p => p.kind === 'detached'), [{
    kind: 'detached', name: source, sha: merge, subject: '', time: repository.pointers.find(p => p.kind === 'detached').time,
    base: 'main', isBase: false, ahead: 3, behind: 0, unique: 3, checkout: source,
  }])
  assert.equal(repository.fetchedAt, null)
  assert.equal(jjOperationHead(source), before)
})

test('Jujutsu overview falls back from root to the local main, or leaves distances empty without a base', { skip: !HAS_JJ }, async t => {
  const { source, ctx } = lifecycleFixture(t, 'jujutsu')
  jj(source, ['describe', '-m', 'Default local position'])
  const main = recordedJjHead(source)
  jj(source, ['bookmark', 'create', 'main'])
  jj(source, ['new', '-m', 'Local only'])
  const topic = recordedJjHead(source)
  jj(source, ['bookmark', 'create', 'trunk', 'master', 'topic'])
  // A hash-shaped bookmark must not replace the actual commit id in revsets.
  jj(source, ['bookmark', 'create', main])
  jj(source, ['new', 'topic'])
  assert.equal(jj(source, ['--ignore-working-copy', 'log', '-G', '-r', 'trunk()', '-T', 'commit_id']), '0'.repeat(40))
  assert.equal(jj(source, ['--ignore-working-copy', 'log', '-G', '-r', main, '-T', 'commit_id']), topic)

  const read = async (host = ctx) => {
    const { lines } = await jjOverview(host, { repo: source })
    assert.deepEqual(lines?.map(line => line.type), ['scope', 'repository', 'done'], JSON.stringify(lines))
    return lines[1].repository
  }
  const local = await read()
  assert.deepEqual(local.remotes, [])
  assert.equal(local.fetchedAt, null)
  assert.deepEqual(local.baselines, [{ name: 'main', ahead: 0, behind: 0 }])
  assert.deepEqual(local.pointers.map(p => [p.name, p.sha, p.ahead, p.behind, p.unique, p.isBase]), [
    [main, topic, 1, 0, 1, false], ['main', main, 0, 0, 0, true], ['master', topic, 1, 0, 1, false],
    ['topic', topic, 1, 0, 1, false], ['trunk', topic, 1, 0, 1, false],
  ])
  jj(source, ['bookmark', 'delete', 'main', 'master', 'trunk'])
  jj(source, ['new', 'root()']) // workspace is behind no bookmark, and root isn't a base by itself
  const noBase = await read()
  assert.deepEqual(noBase.baselines, [])
  assert.deepEqual(noBase.pointers.map(p => [p.kind, p.name, p.base, p.isBase, p.ahead, p.behind, p.unique]), [
    ['branch', main, null, false, null, null, 0], ['branch', 'topic', null, false, null, null, 0],
    ['detached', source, null, false, null, null, 0],
  ])

  // A user-configured trunk can also name a commit without a bookmark.
  const unnamed = await read({ ...ctx, subprocess: { ...ctx.subprocess, spawn: spec => ctx.subprocess.spawn({
    ...spec, argv: [spec.argv[0], '--config', `revset-aliases."trunk()"="commit_id(${main})"`, ...spec.argv.slice(1)],
  }) } })
  assert.deepEqual(unnamed.baselines, [{ name: 'trunk()', ahead: 0, behind: 0 }])
  assert.deepEqual(unnamed.pointers.map(p => [p.name, p.ahead, p.behind, p.unique, p.isBase]), [
    [main, 1, 0, 1, false], ['topic', 1, 0, 1, false], [source, 0, 1, 0, false],
  ])

  // Unique work does not depend on a base: with a remote but no trunk, the
  // bookmarks still count what no remote bookmark reaches (root excluded).
  const bare = join(dirname(source), 'no-trunk-remote.git')
  execFileSync('git', ['init', '--bare', '-q', bare])
  jj(source, ['git', 'remote', 'add', 'origin', bare])
  const remoteNoBase = await read()
  assert.deepEqual(remoteNoBase.remotes, ['origin'])
  assert.deepEqual(remoteNoBase.baselines, [])
  assert.deepEqual(remoteNoBase.pointers.map(p => [p.name, p.ahead, p.unique]), [
    [main, null, 2], ['topic', null, 2], [source, null, 0],
  ])
})

test('manual scan finds a nested colocated Jujutsu root without Git or summaries', { skip: !HAS_JJ }, async t => {
  const { source, ctx } = lifecycleFixture(t, 'jujutsu')
  const hidden = join(source, 'nest', 'deep')
  mkdirSync(join(source, 'nest'))
  jj(source, ['git', 'init', '--colocate', hidden])
  jj(hidden, ['describe', '-m', 'Unlisted'])
  jj(hidden, ['bookmark', 'create', 'main'])
  const spawn = ctx.subprocess.spawn
  const seen: string[][] = []
  const onlyJj = { ...ctx, subprocess: {
    resolveExecutable: async name => {
      if (name === 'git') throw new Error('git is not installed')
      return ctx.subprocess.resolveExecutable(name)
    },
    spawn: spec => { seen.push(spec.argv); return spawn(spec) },
  } }
  const all = await jjOverview(onlyJj, {})
  assert.deepEqual(all.lines?.map(line => line.type), ['scope', 'repository', 'done'], JSON.stringify(all))
  const listed = all.lines[1].repository
  assert.equal(listed.path, source)
  assert.equal(listed.registered, true)
  assert.ok(seen.length > 0 && seen.every(argv => argv.includes('--ignore-working-copy')))

  seen.length = 0
  const scan = await call(createHandlers(onlyJj).repositoryScan, route('/api/vcs.repository-scan', { sessionId: 'source' }))
  assert.equal(scan.status, 200)
  assert.deepEqual(scan.body, { roots: [{ path: 'nest/deep', vcs: 'jujutsu' }], truncated: false })
  assert.ok(!seen.some(argv => ['bookmark', 'tag', 'status'].some(cmd => argv.includes(cmd))))
  assert.ok(seen.every(argv => argv.includes('--ignore-working-copy')))
})

test('overview without jj answers vcs-missing for one repository and per line for all', async t => {
  const { source, ctx } = lifecycleFixture(t, 'git')
  const jjRoot = join(source, 'jujutsu')
  mkdirSync(join(jjRoot, '.jj', 'repo'), { recursive: true })
  const notInstalled = { ...ctx, subprocess: { ...ctx.subprocess, resolveExecutable: async name => {
    if (name === 'jj') throw new Error('jj is not installed')
    return ctx.subprocess.resolveExecutable(name)
  } } }
  const one = await jjOverview(notInstalled, { repo: jjRoot })
  assert.equal(one.status, 503)
  assert.equal(one.error.code, 'vcs-missing')
  const all = await jjOverview(notInstalled, {})
  assert.equal(all.status, 200)
  const error = all.lines.find(line => line.type === 'error')
  assert.deepEqual(error, {
    type: 'error', path: jjRoot, vcs: 'jujutsu', registered: true,
    error: { code: 'vcs-missing', message: 'jj is not available on this host.' },
  })
  assert.deepEqual(all.lines.filter(line => line.type === 'repository').map(line => [line.repository.path, line.repository.vcs]), [[source, 'git']])
  assert.equal(all.lines.at(-1).type, 'done')
})

test('Jujutsu overview bounds count output and skips a bookmark with an invalid target', { skip: !HAS_JJ }, async t => {
  const { source, ctx } = lifecycleFixture(t, 'jujutsu')
  jj(source, ['describe', '-m', 'Local main'])
  const main = recordedJjHead(source)
  jj(source, ['bookmark', 'create', 'main'])
  jj(source, ['new', '-m', 'Topic'])
  const topic = recordedJjHead(source)
  jj(source, ['bookmark', 'create', 'topic'])
  const before = jjOperationHead(source)
  const oversized = '.'.repeat(OVERVIEW_GRAPH_MAX + 1)
  const injectedTarget = 'root() | all()'
  const begins = `(commit_id(${main})..commit_id(${topic}))`
  const seenRevsets: string[] = []
  const host = { ...ctx, subprocess: { ...ctx.subprocess, spawn: spec => {
    const handle = ctx.subprocess.spawn(spec)
    const revisionIndex = spec.argv.indexOf('-r')
    const revset = revisionIndex < 0 ? '' : spec.argv[revisionIndex + 1]
    if (revset !== '') seenRevsets.push(revset)
    const bigCount = spec.argv.at(-1) === '"."' && revset.startsWith(begins)
    const isBookmarkList = spec.argv.includes('bookmark')
    if (!bigCount && !isBookmarkList) return handle
    if (bigCount) {
      assert.equal(spec.argv[spec.argv.indexOf('-n') + 1], String(OVERVIEW_GRAPH_MAX + 1))
      assert.equal(spec.stdio.stdout.maxBytes, OVERVIEW_GRAPH_MAX + 1)
    }
    const { stdout } = handle.collected
    return { ...handle, collected: { ...handle.collected, stdout: { ...stdout, readFrom(offset) {
      const received = stdout.readFrom(offset)
      const text = bigCount ? oversized : received.text + JSON.stringify({
        name: 'bad', remote: null, tracked: false, conflict: false, targets: [injectedTarget],
      }) + '\n'
      return { ...received, text }
    } } } }
  } } }

  const { lines } = await jjOverview(host, { repo: source })
  assert.deepEqual(lines?.map(line => line.type), ['scope', 'repository', 'done'], JSON.stringify(lines))
  const { repository } = lines[1]
  assert.equal(repository.truncated, true)
  assert.deepEqual(repository.pointers.map(p => [p.name, p.ahead, p.behind, p.unique]), [
    ['main', 0, 0, 0], ['topic', OVERVIEW_GRAPH_MAX, 0, OVERVIEW_GRAPH_MAX],
  ])
  assert.ok(seenRevsets.some(revset => revset.startsWith(begins)))
  assert.ok(seenRevsets.every(revset => !revset.includes(injectedTarget)))
  assert.equal(jjOperationHead(source), before)
})

test('Jujutsu overview does not reconcile divergent operation heads', { skip: !HAS_JJ }, async t => {
  const { source, ctx } = lifecycleFixture(t, 'jujutsu')
  const start = jjOperationHead(source)
  jj(source, ['new', '-m', 'One operation'])
  jj(source, [`--at-op=${start}`, 'new', '-m', 'A concurrent operation'])
  const headsPath = join(source, '.jj', 'repo', 'op_heads', 'heads')
  const before = await readdir(headsPath)
  assert.equal(before.length, 2)
  const { lines } = await jjOverview(ctx, { repo: source })
  assert.deepEqual(lines?.map(line => line.type), ['scope', 'error', 'done'], JSON.stringify(lines))
  assert.equal(lines[1].error.code, 'internal')
  assert.equal(lines[1].path, source)
  assert.deepEqual(await readdir(headsPath), before)
})

/** A checkout whose stash has different W and I trees, plus an optional U tree. */
function stashFixture(t, subprocess = fakeSubprocess) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-stash-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  initRepo(repo)
  const put = (path, text) => writeFileSync(join(repo, path), text)
  put('tracked.txt', 'base\n')
  put('other.txt', 'other\n')
  put('.gitignore', '*.ignored\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'initial'])
  git(repo, ['commit', '-qm', 'stash base', '--allow-empty'])
  const base = git(repo, ['rev-parse', 'HEAD'])
  const sessionId = 'stash-fixture'
  const target = { sessionId, repo }
  const routes = createHandlers(createHost({ sessions: { get: id => id === sessionId ? { header: { cwd: repo } } : undefined }, subprocess }))
  const write = async (body, headers = {}) => {
    const result = await routes.stashOp(new Request('http://127.0.0.1/api/vcs.stash', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ...target, ...body }),
    }))
    return { status: result.status, body: await result.json() }
  }
  const stage = () => routes.stage(new Request('http://127.0.0.1/api/vcs.stage', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...target, scope: 'unstaged', path: 'other.txt' }),
  }))
  const read = (key, path, params) => call(routes[key], route('/api/vcs.' + path, { ...target, ...params }))
  const check = (sha, mode = 'apply', index = 0) => read('stashCheck', 'stash-check', { sha, mode, index })
  const prepare = () => {
    put('tracked.txt', 'staged\n')
    git(repo, ['add', 'tracked.txt'])
    put('tracked.txt', 'staged\nplus working tree\n')
    mkdirSync(join(repo, 'draft'))
    put('draft/note.txt', 'untracked\n')
  }
  const push = async (opts = { untracked: true, message: 'Keep: parser' }) => {
    const { status, body } = await write({ action: 'push', ...opts })
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.selector, 'stash@{0}')
    assert.match(body.sha, /^[a-f0-9]{40}$/u)
    return body.sha
  }
  return { repo, base, put, prepare, push, write, read, check, stage }
}

/** Inspect the state that a blocked stash must never leave partially changed. */
async function stashState(repo) {
  async function snapshot(directory) {
    const entries = await readdir(join(repo, directory), { withFileTypes: true })
    return Promise.all(entries.filter(entry => entry.name !== '.git').sort((a, b) => a.name.localeCompare(b.name)).map(async entry => {
      const path = join(directory, entry.name)
      return [path, entry.isDirectory() ? await snapshot(path) : entry.isSymbolicLink()
        ? ['symlink', await realpath(join(repo, path))] : await readFile(join(repo, path))]
    }))
  }
  return {
    files: await snapshot('.'),
    staged: gitRaw(repo, ['diff', '--cached', '--binary']),
    untracked: gitRaw(repo, ['ls-files', '--others', '-z']),
    stashes: gitRaw(repo, ['stash', 'list', '--format=%gd %H %gs']),
    refs: gitRaw(repo, ['show-ref']),
    head: git(repo, ['symbolic-ref', 'HEAD']),
  }
}

test('stash push serves a first-page entry and reads tracked, staged, and untracked changes', async t => {
  const f = stashFixture(t)
  f.prepare()
  f.put('skip.ignored', 'leave me\n')
  // Record a panel staging write, not just an index change made in the terminal.
  f.put('other.txt', 'stage this too\n')
  const staged = await f.stage()
  assert.equal(staged.status, 200)
  assert.ok((await f.read('status', 'status')).body.stageHistory.undo)
  const sha = await f.push()
  const status = await f.read('status', 'status')
  assert.equal(status.body.total, 0)
  assert.deepEqual(status.body.stageHistory, { undo: null, redo: null })
  assert.equal(await readFile(join(f.repo, 'skip.ignored'), 'utf8'), 'leave me\n')

  const page = await f.read('log', 'log', { ref: 'all', limit: 1 })
  const [base, index, untracked] = git(f.repo, ['show', '-s', '--format=%P', sha]).split(' ')
  const entry = {
    sha, selector: 'stash@{0}', base, index, untracked, time: Number(git(f.repo, ['show', '-s', '--format=%ct', sha])),
    branch: 'main', message: 'Keep: parser',
  }
  assert.equal(base, f.base)
  assert.deepEqual(page.body.commits.map(commit => commit.sha), [f.base])
  assert.deepEqual(page.body.stashes, [entry])
  assert.equal(page.body.stashesTruncated, false)
  const next = await f.read('log', 'log', { ref: 'all', skip: 1 })
  assert.equal(next.status, 200)
  assert.equal(next.body.commits.length, 1)
  assert.ok(!next.body.commits.some(commit => [sha, index, untracked].includes(commit.sha)))
  assert.ok(!Object.hasOwn(next.body, 'stashes') && !Object.hasOwn(next.body, 'stashesTruncated'))
  assert.deepEqual((await f.read('log', 'log', { ref: 'HEAD' })).body.stashes, [entry])

  const detail = await f.read('stash', 'stash', { sha })
  assert.equal(detail.status, 200)
  assert.equal(detail.body.truncated, false)
  const { files, staged: stagedCount, ...header } = detail.body.stash
  assert.deepEqual(header, entry)
  assert.equal(stagedCount, 2)
  assert.deepEqual(files.map(file => [file.path, file.status, file.untracked === true, file.added, file.deleted]), [
    ['draft/note.txt', 'U', true, 1, 0], ['other.txt', 'M', false, 1, 1], ['tracked.txt', 'M', false, 2, 1],
  ])
  const trackedDiff = await f.read('diff', 'diff', { scope: 'stash', rev: sha, path: 'tracked.txt' })
  assert.equal(trackedDiff.status, 200)
  assert.deepEqual(trackedDiff.body.hunks[0].lines, ['-base', '+staged', '+plus working tree'])
  assert.equal(trackedDiff.body.lineStaging, undefined)
  const untrackedDiff = await f.read('diff', 'diff', { scope: 'stash-untracked', rev: sha, path: 'draft/note.txt' })
  assert.equal(untrackedDiff.status, 200)
  assert.equal(untrackedDiff.body.before, false)
  assert.deepEqual(untrackedDiff.body.hunks[0].lines, ['+untracked'])
  assert.equal((await f.read('diff', 'diff', { scope: 'stash', rev: sha, path: 'draft/note.txt' })).status, 404)
})

test('stash apply can restore the index and only drops on successful request', async t => {
  const f = stashFixture(t)
  f.prepare()
  const sha = await f.push()
  const indexPath = join(f.repo, '.git', 'index')
  const index = await readFile(indexPath)
  const statBefore = await stat(indexPath, { bigint: true })
  const before = await stashState(f.repo)
  const lock = indexPath + '.lock'
  writeFileSync(lock, 'held by another process')
  assert.deepEqual((await f.check(sha, 'apply', 1)).body, { head: f.base, baseIsHead: true, block: null })
  assert.deepEqual(await stashState(f.repo), before)
  assert.deepEqual(await readFile(indexPath), index)
  assert.equal((await stat(indexPath, { bigint: true })).mtimeNs, statBefore.mtimeNs)
  assert.equal(await readFile(lock, 'utf8'), 'held by another process')
  rmSync(lock)
  const applied = await f.write({ action: 'apply', sha, index: true, drop: false })
  assert.deepEqual(applied, { status: 200, body: { sha, selector: 'stash@{0}', dropped: false } })
  assert.equal(git(f.repo, ['show', ':tracked.txt']), 'staged')
  assert.equal(await readFile(join(f.repo, 'tracked.txt'), 'utf8'), 'staged\nplus working tree\n')
  assert.equal(await readFile(join(f.repo, 'draft/note.txt'), 'utf8'), 'untracked\n')
  assert.equal(git(f.repo, ['rev-parse', 'stash']), sha)

  git(f.repo, ['reset', '-q', '--hard', 'HEAD'])
  rmSync(join(f.repo, 'draft'), { recursive: true })
  const popped = await f.write({ action: 'apply', sha, index: false, drop: true })
  assert.deepEqual(popped, { status: 200, body: { sha, selector: 'stash@{0}', dropped: true } })
  assert.equal(git(f.repo, ['diff', '--cached']), '')
  assert.equal(await readFile(join(f.repo, 'draft/note.txt'), 'utf8'), 'untracked\n')
  assert.equal(await readFile(join(f.repo, 'tracked.txt'), 'utf8'), 'staged\nplus working tree\n')
  assert.equal(git(f.repo, ['stash', 'list']), '')
})

test('stash branch recovers on the original base and selectors can move without changing identity', async t => {
  const f = stashFixture(t)
  f.prepare()
  const older = await f.push()
  f.put('tracked.txt', 'later experiments\n')
  f.put('loose.txt', 'leave outside the stash\n')
  const newer = await f.push({ untracked: false })
  assert.equal((await f.read('stash', 'stash', { sha: newer })).body.stash.untracked, null)
  assert.equal(await readFile(join(f.repo, 'loose.txt'), 'utf8'), 'leave outside the stash\n')
  assert.equal((await f.read('stash', 'stash', { sha: older })).body.stash.selector, 'stash@{1}')
  f.put('tracked.txt', 'different HEAD\n')
  git(f.repo, ['commit', '-qam', 'conflicting head'])
  assert.deepEqual((await f.check(older, 'apply')).body.block, { reason: 'conflict', paths: ['tracked.txt'], pathsTruncated: false })
  assert.deepEqual((await f.check(older, 'branch')).body.block, null)
  const branched = await f.write({ action: 'branch', sha: older, name: 'recovered/experiment' })
  assert.deepEqual(branched, { status: 200, body: { sha: older, selector: 'stash@{1}', branch: 'recovered/experiment' } })
  assert.equal(git(f.repo, ['branch', '--show-current']), 'recovered/experiment')
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), f.base)
  assert.equal(git(f.repo, ['show', ':tracked.txt']), 'staged')
  assert.equal(await readFile(join(f.repo, 'draft/note.txt'), 'utf8'), 'untracked\n')
  assert.equal(git(f.repo, ['stash', 'list', '--format=%H']), newer)
  f.put('other.txt', 'prepare undo history\n')
  const staged = await f.stage()
  assert.equal(staged.status, 200)
  const before = await stashState(f.repo)
  const history = (await f.read('status', 'status')).body.stageHistory
  assert.ok(history.undo)
  assert.deepEqual(await f.write({ action: 'drop', sha: newer }), { status: 200, body: { sha: newer, selector: 'stash@{0}' } })
  assert.deepEqual(await stashState(f.repo), { ...before, stashes: '', refs: before.refs.replace(/^.* refs\/stash\n/mu, '') })
  assert.deepEqual((await f.read('status', 'status')).body.stageHistory, history)
})

test('stash check reasons block the corresponding write without changing files, index, or refs', async t => {
  const cases = [
    ['operation', 'apply', false, ['tracked.txt'], f => {
      git(f.repo, ['switch', '-qc', 'side'])
      f.put('tracked.txt', 'side\n')
      git(f.repo, ['commit', '-qam', 'side'])
      git(f.repo, ['switch', '-q', 'main'])
      f.put('tracked.txt', 'main\n')
      git(f.repo, ['commit', '-qam', 'main'])
      assert.throws(() => execFileSync('git', ['merge', 'side'], { cwd: f.repo, env: GIT_ENV, stdio: 'pipe' }))
    }],
    ['dirty', 'branch', false, ['tracked.txt'], f => {
      f.put('tracked.txt', 'stage me\n')
      git(f.repo, ['add', 'tracked.txt'])
      f.put('tracked.txt', 'base\n')  // The staged and unstaged changes cancel in HEAD → worktree.
    }],
    ['untracked-exists', 'apply', false, ['draft/note.txt'], f => {
      f.put('draft', 'a file where a directory would be\n')
      f.put('tracked.txt', 'also an unstaged edit\n')
    }],
    ['overwrite', 'apply', false, ['tracked.txt'], f => f.put('tracked.txt', 'local unstaged edit\n')],
    ['index-conflict', 'apply', true, ['tracked.txt'], f => {
      f.put('tracked.txt', 'other HEAD\n')
      git(f.repo, ['commit', '-qam', 'conflicting head'])
    }],
    ['conflict', 'apply', false, ['tracked.txt'], f => {
      f.put('tracked.txt', 'other HEAD\n')
      git(f.repo, ['commit', '-qam', 'conflicting head'])
    }],
  ] as const
  for (const [reason, mode, index, paths, prepare] of cases) await t.test(reason, async t => {
    const f = stashFixture(t)
    f.prepare()
    const sha = await f.push()
    // A previously green preview cannot authorize the write after changes.
    assert.equal((await f.check(sha, mode, Number(index))).body.block, null)
    prepare(f)
    const before = await stashState(f.repo)
    const preview = await f.check(sha, mode, Number(index))
    assert.equal(preview.status, 200)
    const block = { reason, paths, pathsTruncated: false }
    assert.deepEqual(preview.body.block, block)
    const write = await f.write(mode === 'apply' ? { action: mode, sha, index, drop: true }
      : { action: mode, sha, name: 'not-created' })
    assert.equal(write.status, 409)
    const { message, ...failure } = write.body.error
    assert.deepEqual(failure, { code: 'stash-blocked', ...block })
    assert.ok(message.length > 0 && !message.includes(f.repo))
    if (reason === 'operation') {
      const save = await f.write({ action: 'push', untracked: true })
      assert.deepEqual({ ...save.body.error, message: undefined }, { code: 'stash-blocked', ...block, message: undefined })
    }
    assert.deepEqual(await stashState(f.repo), before)
  })
})

test('stash guards untracked checkout obstructions outside U, including ignored data', async t => {
  const f = stashFixture(t)
  f.put('file.ignored', 'saved tracked file\n')
  git(f.repo, ['add', '-f', 'file.ignored'])
  mkdirSync(join(f.repo, 'draft'))
  f.put('draft/note.txt', 'saved untracked file\n')
  const sha = await f.push()
  f.put('file.ignored', 'local ignored file\n')
  const before = await stashState(f.repo)
  for (const mode of ['apply', 'branch']) {
    const block = { reason: 'untracked-exists', paths: ['file.ignored'], pathsTruncated: false }
    assert.deepEqual((await f.check(sha, mode)).body.block, block)
    const result = await f.write(mode === 'apply' ? { action: mode, sha, index: false, drop: false }
      : { action: mode, sha, name: 'not-created' })
    assert.equal(result.status, 409)
    const { message, ...failure } = result.body.error
    assert.deepEqual(failure, { code: 'stash-blocked', ...block })
    assert.deepEqual(await stashState(f.repo), before)
  }
})

test('stash validates identities, names, the write fence, and save inputs without changing the repository', async t => {
  const f = stashFixture(t)
  f.prepare()
  const sha = await f.push()
  const missing = 'f'.repeat(sha.length)
  const bad = 'stash@{0}'
  const before = await stashState(f.repo)
  for (const [id, status, code] of [[missing, 404, 'stash-missing'], [bad, 400, 'bad-request'], [sha.slice(0, 12), 400, 'bad-request']] as const) {
    for (const result of [
      await f.read('stash', 'stash', { sha: id }),
      await f.check(id),
      await f.read('diff', 'diff', { scope: 'stash-untracked', rev: id, path: 'draft/note.txt' }),
      await f.write({ action: 'drop', sha: id }),
    ]) {
      assert.equal(result.status, status)
      assert.equal(result.body.error.code, code)
      assert.equal(result.body.error.paths, undefined)
    }
  }
  for (const [input, code] of [
    [{ action: 'branch', sha, name: 'bad..name' }, 'branch-invalid'],
    [{ action: 'branch', sha, name: '@{-1}' }, 'branch-invalid'],
    [{ action: 'branch', sha, name: 'main' }, 'branch-exists'],
    [{ action: 'push', untracked: true, message: 'first\nsecond' }, 'bad-request'],
    [{ action: 'push', untracked: true, message: 'first\0second' }, 'bad-request'],
    [{ action: 'push', untracked: true, message: 'x'.repeat(1001) }, 'bad-request'],
    [{ action: 'push', untracked: 'true' }, 'bad-request'],
    [{ action: 'push', untracked: true }, 'stash-empty'],
    [{ action: 'apply', sha, index: 0, drop: false }, 'bad-request'],
    [{ action: 'drop', sha, worktree: f.repo }, 'forbidden'],
  ] as const) {
    const result = await f.write(input)
    assert.equal(result.body.error.code, code)
    assert.equal(result.body.error.paths, undefined)
    assert.deepEqual(await stashState(f.repo), before)
  }
  assert.equal((await f.write({ action: 'drop', sha }, { 'sec-fetch-site': 'cross-site' })).body.error.code, 'forbidden')
  assert.equal((await f.check(sha, 'branch', 2)).body.error.code, 'bad-request')
  assert.deepEqual(await stashState(f.repo), before)
})

test('a non-top stash drop refreshes history even when refs/stash does not move', async t => {
  const { handler, params, root } = watchFixture(t)
  const path = join(root, 'folder', 'file.txt')
  for (const content of ['older', 'newer']) {
    writeFileSync(path, content)
    git(root, ['stash', 'push', '-q', '-m', content])
  }
  const top = git(root, ['rev-parse', 'refs/stash'])
  const stream = await watchStream(t, handler, params)
  git(root, ['stash', 'drop', '-q', 'stash@{1}'])
  assert.equal(git(root, ['rev-parse', 'refs/stash']), top)
  assert.ok((await stream.domain('history')).domains.includes('history'))
})

test('Jujutsu has no stash routes or history entries', { skip: !HAS_JJ }, async () => {
  const target = { sessionId: 's-jj', repo: realpathSync(fixture.jj) }
  assert.equal((await call(handlers.status, route('/api/vcs.status', { ...target, readOnly: 1 }))).body.capabilities.stashOps, false)
  assert.ok(!Object.hasOwn((await call(handlers.log, route('/api/vcs.log', target))).body, 'stashes'))
  const sha = 'a'.repeat(40)
  for (const [handler, path, args] of [
    [handlers.stash, 'stash', { sha }],
    [handlers.stashCheck, 'stash-check', { sha, mode: 'apply', index: 1 }],
    [handlers.diff, 'diff', { scope: 'stash', rev: sha, path: 'file.txt' }],
  ]) {
    assert.equal((await call(handler, route('/api/vcs.' + path, { ...target, ...args }))).body.error.code, 'bad-request')
  }
})

test('stash checks overwrite at the destination of a rename made after the stash', async t => {
  const f = stashFixture(t)
  f.put('long.txt', 'first\nsecond\nthird\nfourth\nfifth\n')
  git(f.repo, ['add', 'long.txt'])
  git(f.repo, ['commit', '-qm', 'add longer file'])
  f.put('long.txt', 'first\nsecond\nstashed change\nfourth\nfifth\n')
  f.put('draft.txt', 'untracked stash content\n')
  const sha = await f.push()
  git(f.repo, ['mv', 'long.txt', 'moved.txt'])
  git(f.repo, ['commit', '-qm', 'move file'])
  f.put('moved.txt', 'first\nsecond\nlocal unstaged change\nfourth\nfifth\n')
  const before = await stashState(f.repo)
  const block = { reason: 'overwrite', paths: ['moved.txt'], pathsTruncated: false }
  assert.deepEqual((await f.check(sha)).body.block, block)
  const result = await f.write({ action: 'apply', sha, index: false, drop: true })
  const { message, ...failure } = result.body.error
  assert.deepEqual(failure, { code: 'stash-blocked', ...block })
  assert.deepEqual(await stashState(f.repo), before, 'the unrelated untracked stash file was not restored')
})

test('stash preflight caps the reported paths without allowing a partial apply', async t => {
  const f = stashFixture(t)
  const paths = Array.from({ length: 51 }, (_, i) => 'note-' + String(i).padStart(2, '0'))
  for (const path of paths) f.put(path, 'in the stash\n')
  const sha = await f.push()
  for (const path of paths) f.put(path, 'already present locally\n')
  const before = await stashState(f.repo)
  const expected = { reason: 'untracked-exists', paths: paths.slice(0, 50), pathsTruncated: true }
  assert.deepEqual((await f.check(sha)).body.block, expected)
  const result = await f.write({ action: 'apply', sha, index: false, drop: true })
  assert.equal(result.status, 409)
  const { message, ...failure } = result.body.error
  assert.deepEqual(failure, { code: 'stash-blocked', ...expected })
  assert.deepEqual(await stashState(f.repo), before)
})

test('stash apply reports races honestly and keeps the stash when conflict or drop fails', async t => {
  await t.test('an external write between check and apply leaves a conflict', async t => {
    const f = stashFixture(t, {
      ...fakeSubprocess,
      spawn(spec) {
        if (spec.argv.includes('stash') && spec.argv.includes('apply')) {
          f.put('tracked.txt', 'externally advanced HEAD\n')
          git(f.repo, ['commit', '-qam', 'racing work'])
        }
        return fakeSubprocess.spawn(spec)
      },
    })
    f.prepare()
    const sha = await f.push()
    const response = await f.write({ action: 'apply', sha, index: false, drop: true })
    assert.equal(response.status, 409)
    const { message, ...failure } = response.body.error
    assert.deepEqual(failure, { code: 'stash-conflict', paths: ['tracked.txt'], pathsTruncated: false })
    assert.ok(git(f.repo, ['ls-files', '-u']).includes('tracked.txt'))
    assert.match(await readFile(join(f.repo, 'tracked.txt'), 'utf8'), /<<<<<<< /u)
    assert.equal(git(f.repo, ['rev-parse', 'stash']), sha)
  })

  await t.test('a failed post-apply drop preserves a successful application', async t => {
    const f = stashFixture(t, {
      ...fakeSubprocess,
      spawn(spec) {
        if (!spec.argv.includes('stash') || !spec.argv.includes('drop')) return fakeSubprocess.spawn(spec)
        // A concurrent Git process is holding the stash ref lock, but not index.lock.
        writeFileSync(join(f.repo, '.git/refs/stash.lock'), '')
        return fakeSubprocess.spawn(spec)
      },
    })
    f.prepare()
    const sha = await f.push()
    const response = await f.write({ action: 'apply', sha, index: true, drop: true })
    assert.deepEqual(response, { status: 200, body: { sha, selector: 'stash@{0}', dropped: false } })
    assert.equal(git(f.repo, ['show', ':tracked.txt']), 'staged')
    assert.equal(await readFile(join(f.repo, 'draft/note.txt'), 'utf8'), 'untracked\n')
    assert.equal(git(f.repo, ['rev-parse', 'stash']), sha)
  })
})

/** Reuse the actual read handlers and filesystem boundary with a disposable session root. */
function activityFixture(t: TestContext, options: Record<string, unknown> = {}) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-activity-')))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const cwd = join(scratch, 'session')
  mkdirSync(cwd)
  const ctx = createHost({
    sessions: { get: (id: string) => id === 'activity' ? { header: { cwd } } : undefined },
    ...options,
  })
  const routes = createHandlers(ctx)
  const read = (params = {}) => call(routes.activity, route('/api/vcs.activity', { sessionId: 'activity', ...params }))
  return { scratch, cwd, ctx, routes, read }
}

/** A commit whose author time is deliberately different from its committer time. */
function timedGit(cwd: string, args: string[], time: number) {
  return execFileSync('git', args, {
    cwd, env: { ...GIT_ENV, GIT_AUTHOR_DATE: `@${time + 600} +0000`, GIT_COMMITTER_DATE: `@${time} +0000` },
    encoding: 'utf8',
  }).trim()
}

function activityCommit(cwd: string, time: number, subject: string) {
  timedGit(cwd, ['commit', '-q', '--allow-empty', '-m', subject], time)
  return git(cwd, ['rev-parse', 'HEAD'])
}

test('activity validates every cursor and limit before executing a backend command', async t => {
  let commands = 0
  const { cwd, read } = activityFixture(t, {
    subprocess: {
      resolveExecutable: async () => { commands += 1; throw new Error('unexpected executable resolution') },
      spawn() { commands += 1; throw new Error('unexpected backend command') },
    },
  })
  initRepo(cwd)
  for (const until of ['-1', '1.5', '1e3', 'abc', '', '9007199254740992', ' 1', ['1', '2']]) {
    const { status, body } = await read({ until })
    assert.equal(status, 400, JSON.stringify(until))
    assert.deepEqual(body, { error: { code: 'bad-request', message: 'until must be a non-negative safe integer.' } })
    assert.equal(commands, 0)
  }
  for (const limit of ['0', '301', 'x', '1.5', '1e2', '', ['1', '2']]) {
    const { status, body } = await read({ limit })
    assert.equal(status, 400, JSON.stringify(limit))
    assert.deepEqual(body, { error: { code: 'bad-request', message: 'limit must be an integer from 1 to 300.' } })
    assert.equal(commands, 0)
  }
})

test('activity merges local histories in discovery order at ties and never splits a read second across pages', async t => {
  const { cwd, read, routes } = activityFixture(t)
  const epoch = 1_700_000_000
  const repo = ['alpha', 'beta', 'gamma'].map(name => join(cwd, name))
  repo.forEach(path => initRepo(path))
  for (const [index, path] of repo.entries()) activityCommit(path, epoch + index, `first ${index}`)
  for (const [index, path] of repo.entries()) activityCommit(path, epoch + 5, `tie ${index}`)
  const newest = activityCommit(repo[1], epoch + 7, 'newest')
  const catalog = (await call(routes.repositories, route('/api/vcs.repositories', { sessionId: 'activity' }))).body.repositories
  const full = await read({ limit: 300 })
  assert.equal(full.status, 200)
  assert.equal(full.body.entries[0].commit.sha, newest)
  assert.equal(full.body.entries[0].commit.authorTime, (epoch + 607) * 1000)
  assert.equal(full.body.entries[0].commit.committerTime, (epoch + 7) * 1000)
  assert.deepEqual(full.body.entries.map(entry => entry.time - epoch), [7, 5, 5, 5, 2, 1, 0])
  assert.deepEqual(full.body.entries.slice(1, 4).map(entry => entry.repo), catalog.map(entry => entry.path))
  assert.deepEqual(full.body.failures, [])
  assert.equal(full.body.next, null)
  assert.deepEqual((await read()).body, full.body, 'omitting limit reads a default-sized first page')
  assert.deepEqual((await read({ until: Number.MAX_SAFE_INTEGER })).body, full.body)

  const first = await read({ limit: 3 })
  assert.equal(first.body.entries.length, 4, 'the nominal cut landed inside the three-repository tie')
  assert.equal(first.body.next, epoch + 4)
  const bounded = await read({ limit: 300, until: epoch + 5 })
  assert.equal(bounded.body.entries[0].time, epoch + 5, 'the upper bound includes the entire second')
  assert.deepEqual(bounded.body.entries, full.body.entries.slice(1))

  for (const limit of [1, 2, 3, 4, 7]) {
    const entries = []
    let cursor: number | null = null
    for (let pages = 0; ; pages += 1) {
      assert.ok(pages <= 7, 'pagination must terminate')
      const { status, body } = await read({ limit, ...(cursor === null ? {} : { until: cursor }) })
      assert.equal(status, 200)
      assert.deepEqual(body.failures, [])
      entries.push(...body.entries)
      if (body.next === null) break
      assert.ok(cursor === null || body.next < cursor)
      cursor = body.next
    }
    assert.deepEqual(entries, full.body.entries, `all pages match the full read with limit=${limit}`)
  }
})

test('Git activity reads local branches, detached registered heads and bounded stashes, but not remote-only history', async t => {
  const { cwd, scratch, read, routes } = activityFixture(t)
  initRepo(cwd)
  const base = activityCommit(cwd, 0, 'epoch base')
  const bare = join(scratch, 'origin.git')
  git(scratch, ['init', '--bare', '-q', bare])
  git(cwd, ['remote', 'add', 'origin', bare])
  git(cwd, ['push', '-q', 'origin', 'main'])
  git(cwd, ['switch', '-qc', 'publish'])
  const remote = activityCommit(cwd, 12, 'remote only')
  git(cwd, ['push', '-q', 'origin', 'HEAD:refs/heads/remote-only'])
  git(cwd, ['switch', '-q', 'main'])
  git(cwd, ['branch', '-D', 'publish'])
  git(cwd, ['fetch', '-q', 'origin'])
  assert.equal(git(cwd, ['rev-parse', 'origin/remote-only']), remote)

  writeFileSync(join(cwd, 'state.txt'), 'saved work\n')
  git(cwd, ['add', 'state.txt'])
  writeFileSync(join(cwd, 'untracked.txt'), 'untracked work\n')
  timedGit(cwd, ['stash', 'push', '-qu', '-m', 'save for later'], 5)
  const [stash, stashBase, index, untracked] = git(cwd, ['log', '-1', '--format=%H %P', 'refs/stash', '--']).split(' ')
  assert.equal(stashBase, base)

  const detached = join(cwd, 'detached')
  git(cwd, ['worktree', 'add', '-q', '--detach', detached, base])
  const head = activityCommit(detached, 10, 'detached but local')
  const unborn = join(cwd, 'unborn')
  initRepo(unborn)
  const catalog = (await call(routes.repositories, route('/api/vcs.repositories', { sessionId: 'activity' }))).body.repositories
  assert.deepEqual(catalog.map(repo => repo.path), [cwd, unborn], 'linked checkouts are grouped')
  assert.ok(catalog[0].worktrees.some(tree => tree.path === detached && tree.head === head))

  const { status, body } = await read()
  assert.equal(status, 200)
  assert.deepEqual(body.failures, [], 'a repository without commits is not a failure')
  assert.equal(body.next, null)
  assert.deepEqual(body.entries.map(entry => [entry.kind, entry.repo, entry.time, (entry.commit ?? entry.stash).sha]), [
    ['commit', cwd, 10, head], ['stash', cwd, 5, stash], ['commit', cwd, 0, base],
  ])
  const baseRow = body.entries.at(-1)
  assert.ok(baseRow.commit.refs.some(ref => ref.kind === 'remote' && ref.remote === 'origin' && ref.branch === 'main'))
  assert.deepEqual([body.entries[1].stash.index, body.entries[1].stash.untracked], [index, untracked])
  for (const sha of [remote, stash, index, untracked]) assert.ok(!body.entries.some(entry => entry.commit?.sha === sha))
  assert.deepEqual((await read({ until: 5 })).body.entries, body.entries.slice(1))
  assert.deepEqual((await read({ until: 0 })).body.entries, [baseRow], 'Git raw UTC epoch dates are exact even at zero')

  const expected = (await read({ limit: 1 })).body
  const damaged = join(cwd, 'damaged')
  mkdirSync(join(damaged, '.git'), { recursive: true })
  const after = (await read({ limit: 1 })).body
  assert.deepEqual(after, { ...expected, failures: [{ repo: damaged, error: { code: 'not-a-repo' } }] },
    'a broken nested marker must not read its containing Git repository')
})

test('activity isolates a missing Jujutsu executable from successful Git reads', async t => {
  const { cwd, read } = activityFixture(t, {
    subprocess: {
      ...fakeSubprocess,
      resolveExecutable(command: string) {
        if (command === 'jj') return Promise.reject(new Error('not installed'))
        return fakeSubprocess.resolveExecutable(command)
      },
    },
  })
  const gitRepo = join(cwd, 'git')
  initRepo(gitRepo)
  activityCommit(gitRepo, 42, 'local')
  const missing = join(cwd, 'missing')
  mkdirSync(join(missing, '.jj'), { recursive: true })
  const { status, body } = await read()
  assert.equal(status, 200)
  assert.deepEqual(body.entries.map(entry => entry.repo), [gitRepo])
  assert.deepEqual(body.failures, [{ repo: missing, error: { code: 'vcs-missing' } }])
  assert.equal(body.next, null)
})

test('activity limits concurrent repositories and cancels queued reads', { timeout: 10_000 }, async t => {
  const { ctx, cwd } = activityFixture(t)
  for (let index = 0; index < 5; index += 1) initRepo(join(cwd, String(index)))
  const backend = new GitBackend(ctx)
  const started: string[] = []
  const fourth = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  backend.activity = async (root, _request, signal) => {
    started.push(root)
    if (started.length === 4) fourth.resolve()
    await unblock.promise
    signal.throwIfAborted()
    return { entries: [], exhausted: true }
  }
  const routeHandler = createHandlers(ctx, { backends: { get: () => backend, list: () => [backend] } }).activity
  const controller = new AbortController()
  const pending = routeHandler(new Request('http://127.0.0.1/api/vcs.activity?sessionId=activity', { signal: controller.signal }))
  await fourth.promise
  assert.equal(started.length, 4)
  controller.abort()
  unblock.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(started.length, 4, 'the queued fifth repository never starts')
})

test('Jujutsu activity keeps described local history, bounds by committer second and leaves the op log unchanged', { skip: !HAS_JJ }, async t => {
  const env = { ...JJ_ENV }
  const commands: string[][] = []
  const { cwd, scratch, read } = activityFixture(t, {
    subprocess: {
      ...fakeSubprocess,
      spawn(spec) {
        commands.push(spec.argv)
        return fakeSubprocess.spawn({ ...spec, env: { ...spec.env, HOME: env.HOME, JJ_CONFIG: env.JJ_CONFIG } })
      },
    },
  })
  env.HOME = scratch
  env.JJ_CONFIG = join(scratch, 'jj.toml')
  const run = (args: string[], time?: number) => execFileSync('jj', [
    ...(time === undefined ? [] : ['--config', `debug.commit-timestamp="${new Date(time * 1000).toISOString()}"`]),
    ...args,
  ], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const epoch = 1_700_000_000
  const head = () => run(['--ignore-working-copy', 'log', '-G', '-r', '@', '-T', 'commit_id'])
  const op = () => run(['--ignore-working-copy', '--at-op=@', 'op', 'log', '-G', '-n', '1', '-T', 'id'])
  run(['git', 'init', '--no-colocate'])
  run(['describe', '-m', 'described parent'], epoch)
  const parent = head()
  run(['new', '-m', 'described workspace'], epoch + 2)
  const described = head()
  const shown = (await read()).body.entries
  assert.deepEqual(shown.map(entry => [entry.commit.sha, entry.time]), [[described, epoch + 2], [parent, epoch]])
  assert.equal(shown[0].commit.workingCopy, true)
  assert.equal(shown[0].commit.empty, true)
  assert.ok(shown[0].commit.changeId)

  run(['new'], epoch + 3)
  const placeholder = head()
  run(['bookmark', 'create', 'placeholder'])
  run(['new'], epoch + 4)
  writeFileSync(join(cwd, 'dirty.txt'), 'recorded but not described\n')
  run(['status'], epoch + 5)
  const undescribed = head()
  writeFileSync(join(cwd, 'unrecorded.txt'), 'must not snapshot\n')
  const before = op()
  const all = await read()
  assert.equal(all.status, 200)
  assert.deepEqual(all.body.failures, [])
  assert.deepEqual(all.body.entries.map(entry => entry.commit.sha), [described, parent])
  for (const excluded of [placeholder, undescribed, '0'.repeat(40)]) {
    assert.ok(all.body.entries.every(entry => entry.commit.sha !== excluded))
  }
  assert.equal((await read({ until: epoch + 2 })).body.entries[0].commit.sha, described)
  assert.deepEqual((await read({ until: epoch + 1 })).body.entries.map(entry => entry.commit.sha), [parent])
  assert.deepEqual((await read({ until: Number.MAX_SAFE_INTEGER })).body, all.body)
  assert.equal(head(), undescribed)
  assert.equal(op(), before)
  assert.ok(commands.filter(argv => argv.includes('log')).every(argv => argv.includes('--ignore-working-copy')))
})
