import test from 'node:test'
import assert from 'node:assert/strict'

import { AUTO_FETCH_INTERVAL_MS, intersectsFetchViewport, openingFetchTargets, startAutoFetchPoll } from '../src/client/auto-fetch.ts'
import { ApiError, createApi } from '../lib/client/api.js'

test('fetch posts the standard envelope and preserves skipped, fetched, and error outcomes', async () => {
  const now = Date.now()
  const calls = []
  const api = createApi('fetch session', {
    clientId: 'panel',
    fetchImpl: async (url, init) => {
      assert.equal(url, '/api/vcs.fetch')
      assert.equal(init.method, 'POST')
      assert.equal(init.credentials, 'same-origin')
      assert.equal(init.headers['X-VCS-Client'], 'panel')
      const body = JSON.parse(init.body)
      calls.push(body)
      if (body.mode === 'auto') return Response.json({ outcome: 'skipped', nextEligibleAt: now })
      if (body.remote === 'upstream') return Response.json({ outcome: 'fetched', remote: 'upstream' })
      if (body.repo === '/multi') return Response.json({ outcome: 'fetched', remote: 'origin', remotes: ['origin', 'other'] })
      return Response.json({ error: { code: 'remote-failed', message: 'Fetch failed.' } }, { status: 502 })
    },
  })
  assert.deepEqual(await api.fetch('/repo', { mode: 'auto' }), { outcome: 'skipped', nextEligibleAt: now })
  assert.deepEqual(await api.fetch('/repo', { mode: 'manual', remote: 'upstream' }), { outcome: 'fetched', remote: 'upstream' })
  assert.deepEqual(await api.fetch('/multi', { mode: 'manual' }), { outcome: 'fetched', remote: 'origin', remotes: ['origin', 'other'] })
  await assert.rejects(api.fetch('/repo', { mode: 'manual' }), error => error instanceof ApiError && error.code === 'remote-failed' && error.status === 502)
  assert.deepEqual(calls, [
    { sessionId: 'fetch session', repo: '/repo', mode: 'auto' },
    { sessionId: 'fetch session', repo: '/repo', mode: 'manual', remote: 'upstream' },
    { sessionId: 'fetch session', repo: '/multi', mode: 'manual' },
    { sessionId: 'fetch session', repo: '/repo', mode: 'manual' },
  ])
})

test('opening supplements the current target with at most three distinct eligible visible targets', () => {
  const rows = ['/jj', '/git/b', '/git/a', '/git/b', '/git/busy', '/git/c', '/git/d', '/git/e']
  const eligible = (path: string) => path.startsWith('/git/') && !path.endsWith('busy')
  assert.deepEqual(openingFetchTargets('/git/a', rows, eligible), ['/git/b', '/git/c', '/git/d'])
  assert.deepEqual(openingFetchTargets(null, rows, eligible), ['/git/b', '/git/a', '/git/c'])
  assert.deepEqual(openingFetchTargets('/git/a', ['/jj', '/git/busy', '/git/a'], eligible), [])
})

test('opening measures intersection with the scrollport and viewport on both axes', () => {
  const rect = (left, right, top, bottom) => ({ left, right, top, bottom })
  const clip = rect(10, 100, 20, 250)
  assert.equal(intersectsFetchViewport(rect(5, 15, 30, 150), clip, 80, 200), true, 'partial x intersection counts')
  assert.equal(intersectsFetchViewport(rect(20, 30, 190, 220), clip, 80, 200), true, 'partial y intersection counts')
  assert.equal(intersectsFetchViewport(rect(80, 90, 30, 150), clip, 80, 200), false, 'outside window x')
  assert.equal(intersectsFetchViewport(rect(20, 30, 201, 230), clip, 80, 200), false, 'outside window y')
  assert.equal(intersectsFetchViewport(rect(20, 30, 10, 20), clip, 80, 200), false, 'touching scrollport edge is not visible')
})

test('eligible polling defers the first request, waits for settlement and Host TTL, and stops on cleanup', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  let attempts = 0
  const first = Promise.withResolvers<number | undefined>()
  const last = Promise.withResolvers<number | undefined>()
  const stop = startAutoFetchPoll(() => {
    attempts += 1
    if (attempts === 1) return first.promise
    if (attempts === 2) return Promise.resolve(undefined)
    return last.promise
  })
  assert.equal(attempts, 0, 'does not start on first paint')
  mock.timers.tick(1)
  assert.equal(attempts, 1)
  mock.timers.tick(AUTO_FETCH_INTERVAL_MS)
  assert.equal(attempts, 1, 'no overlap before settlement')
  first.resolve(Date.now() + 2 * AUTO_FETCH_INTERVAL_MS)
  await first.promise
  mock.timers.tick(2 * AUTO_FETCH_INTERVAL_MS - 1)
  assert.equal(attempts, 1, 'a longer Host cooldown is honored')
  mock.timers.tick(1)
  assert.equal(attempts, 2)
  await Promise.resolve()
  mock.timers.tick(AUTO_FETCH_INTERVAL_MS)
  assert.equal(attempts, 3, 'without a hint, poll after three minutes')
  stop()
  last.resolve(Date.now() + 1_000)
  await last.promise
  mock.timers.tick(AUTO_FETCH_INTERVAL_MS)
  assert.equal(attempts, 3, 'an in-flight request cannot re-arm a stopped poll')
})
