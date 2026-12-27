import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ROUTE_BASE, apply } from '../index.js'

const SESSION_ID = 'session-11111111-1111-4111-8111-111111111111'
const GHOST_ID = 'session-22222222-2222-4222-8222-222222222222'
const ACTIVE_ID = 'session-33333333-3333-4333-8333-333333333333'
const FAILING_ID = 'session-44444444-4444-4444-8444-444444444444'

function header(id, overrides = {}) {
  return {
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    cwd: '/tmp/archive-workspace',
    isSeeded: false,
    ...overrides,
  }
}

function snapshot(id) {
  return {
    header: header(id),
    revision: 3,
    eventCount: 12,
    sizeBytes: 2048,
    location: { kind: 'file', path: `/tmp/${id}.jsonl` },
  }
}

function makeHarness({ getter = true, tools = false, config, listHeaders = false, noLocate = false, snapshots = [snapshot(SESSION_ID)], schedule, delay = {}, workspaces: workspaceFixture, mainDirectories } = {}) {
  const routes = new Map()
  const listeners = new Map()
  const archived = new Set([SESSION_ID, GHOST_ID])
  const pinned = new Set()
  const registeredTools = new Map()
  const archiveCalls = []
  const events = []
  // Which host calls one route made, and how their async work interleaved.
  const calls = { list: 0, listSessions: 0, locate: 0, stat: 0, titles: 0 }
  const titleIds = []
  const timeline = []

  const scheduleProxy = schedule === undefined ? undefined : {
    async catalog() {
      return schedule.catalog()
    },
    async edit(request) {
      events.push({ kind: 'schedule-edit', id: request.id, active: request.patch?.active })
      return schedule.edit(request)
    },
  }

  const workspaces = workspaceFixture ?? [{
    id: 'workspace-1',
    title: 'archive-workspace',
    path: '/tmp/archive-workspace',
    sessionIds: [SESSION_ID],
  }]

  // Persistence double: `locate` is the synchronous path computation the real
  // JSONL backend exposes, so a route can describe a log without `list()`.
  const sessionPersistence = {
    list() {
      calls.list += 1
      return listHeaders ? [header(SESSION_ID)] : snapshots
    },
    locate(meta) {
      calls.locate += 1
      const found = snapshots.find(item => (item.header?.id ?? item.id) === meta.id)
      return found?.location ?? { kind: 'file', path: `/tmp/${meta.id}.jsonl` }
    },
    async stat(id) {
      calls.stat += 1
      timeline.push('start:stat')
      await pause(delay.stat)
      timeline.push('end:stat')
      return id === SESSION_ID ? snapshot(id) : undefined
    },
  }
  if (noLocate) delete sessionPersistence.locate

  const ctx = {
    logger: { warn() {} },

    effect(fn) {
      const cleanup = fn()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route.fetch)
          return () => routes.delete(route.path)
        },
      },
    },
    get(name) {
      if (name === 'schedule') return scheduleProxy
      if (name === 'tools') return ctx.tools
      return undefined
    },
    workspaceRegistry: {
      list() {
        return workspaces
      },
      ...(mainDirectories === undefined ? {} : {
        environments: {
          mainDirectory(id) {
            if (mainDirectories !== null && Object.hasOwn(mainDirectories, id)) return mainDirectories[id]
            const error = new Error(`unknown environment: ${id}`)
            error.name = 'EnvironmentUnknownError'
            throw error
          },
        },
      }),
      async archiveSession(id, options) {
        archiveCalls.push({ id, options })
        events.push({ kind: 'archive-attempt', id })
        if (id === FAILING_ID) {
          const error = new Error('session not found')
          error.name = 'SessionNotFoundError'
          error.sessionId = id
          throw error
        }
        if (id === ACTIVE_ID && options?.stopActivity !== true) {
          const error = new Error('session is active')
          error.name = 'WorkspaceActiveSessionError'
          error.sessionId = id
          error.activity = [{ kind: 'turn', items: [{ id: 'turn-1', label: 'Running turn' }] }]
          throw error
        }
        archived.add(id)
        pinned.delete(id)
      },
      async unarchiveSession(id) {
        events.push({ kind: 'unarchive', id })
        archived.delete(id)
      },
    },
    async waterfall(name, payload, fallback) {
      if (name === 'workspace/session-activity' && payload?.sessionId === ACTIVE_ID) {
        return [{ kind: 'turn', items: [{ id: 'turn-1', label: 'Running turn' }] }]
      }
      return typeof fallback === 'function' ? fallback() : undefined
    },
    workspaceController: {
      async *follow() {
        yield {
          type: 'baseline',
          value: { items: [], archivedSessionIds: [...archived], pinnedSessionIds: [...pinned] },
        }
      },
    },
    sessionQuery: {
      listSessions() {
        calls.listSessions += 1
        return [{
          header: header(SESSION_ID),
          live: false,
          persisted: true,
          formatStatus: 'ok',
        }, {
          header: header(ACTIVE_ID, { createdAt: 1_700_000_000_500, lastActivityAt: 1_700_000_009_000 }),
          live: true,
          persisted: true,
          formatStatus: 'ok',
        }]
      },
      async readTitleSnapshots(ids) {
        calls.titles += 1
        titleIds.push(ids.map(String))
        timeline.push('start:titles')
        await pause(delay.titles)
        timeline.push('end:titles')
        return ids.map(sessionId => sessionId === SESSION_ID
          ? {
              sessionId,
              status: 'fulfilled',
              value: {
                session: header(sessionId),
                title: {
                  title: 'Archived design notes',
                  messageSeqs: [1],
                  source: 'first-prompt',
                  eventSeq: 1,
                  updatedAt: 1_700_000_000_100,
                },
              },
            }
          : sessionId === ACTIVE_ID
            ? {
                sessionId,
                status: 'fulfilled',
                value: {
                  session: header(sessionId),
                  title: {
                    title: 'Active coding',
                    messageSeqs: [1],
                    source: 'first-prompt',
                    eventSeq: 1,
                    updatedAt: 1_700_000_000_600,
                  },
                },
              }
            : { sessionId, status: 'rejected', reason: 'missing' })
      },
      readSession(id) {
        if (id !== SESSION_ID) {
          const error = new Error('not found')
          error.code = 'SESSION_QUERY_NOT_FOUND'
          throw error
        }
        return {
          session: header(id),
          inheritedEventCount: 0,
          events: [
            { type: 'turn/start', seq: 1, time: 1_700_000_001_000, data: { turn: 1 } },
            { type: 'step/start', seq: 2, time: 1_700_000_001_100, data: { turn: 1, step: 1 } },
            { type: 'user/message', seq: 3, time: 1_700_000_001_200, data: { role: 'user', content: [{ type: 'text', text: 'Please archive this' }] } },
            { type: 'tool/call', seq: 4, time: 1_700_000_001_300, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: {} } },
            { type: 'assistant/message', seq: 5, time: 1_700_000_001_400, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Archived.' }] } } },
          ],
        }
      },
    },
    sessionPersistence,
    storageDomain: undefined,
    tools: tools
      ? {
          register(tool) {
            registeredTools.set(tool.name, tool)
            return () => registeredTools.delete(tool.name)
          },
        }
      : undefined,
  }

  if (getter) {
    Object.defineProperty(ctx.workspaceRegistry, 'archivedSessionIds', {
      get: () => [...archived],
    })
    Object.defineProperty(ctx.workspaceRegistry, 'pinnedSessionIds', {
      get: () => [...pinned],
    })
  }

  apply(ctx, config ?? {})
  return {
    ctx,
    routes,
    listeners,
    archived,
    pinned,
    registeredTools,
    archiveCalls,
    events,
    calls,
    titleIds,
    timeline,
  }
}

/** Sleep for a double's configured latency, if any. */
async function pause(ms) {
  if (typeof ms === 'number' && ms > 0) await new Promise(resolve => setTimeout(resolve, ms))
}

async function withHome(run) {
  const previous = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dkam-host-'))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

async function post(routes, name, body, overrides = {}) {
  const route = routes.get(`${ROUTE_BASE}/${name}`)
  assert.equal(typeof route, 'function', `route ${name} should be registered`)
  const request = new Request(`http://127.0.0.1:55740${ROUTE_BASE}/${name}`, {
    method: overrides.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      'x-dk-archive-manager': '1',
      ...(overrides.headers ?? {}),
    },
    body: overrides.rawBody ?? JSON.stringify(body ?? {}),
  })
  return route(request)
}

/**
 * Minimal schedule service double: rows keyed by task id, catalog read, and the
 * same update semantics the Host needs (active false pares, true resumes).
 * @param {object[]} [tasks] - Initial catalog rows.
 * @returns {object} Service double with `rows` and `edits` for assertions.
 */
function makeSchedule(tasks = []) {
  const rows = new Map(tasks.map(task => [task.id, { ...task, target: { ...task.target } }]))
  const service = {
    rows,
    edits: [],
    async catalog() {
      return [...rows.values()].map(task => ({ ...task, target: { ...task.target } }))
    },
    async edit(request) {
      service.edits.push({ id: request.id, patch: { ...request.patch } })
      const row = rows.get(request.id)
      if (row === undefined) return { id: request.id, code: 'schedule_not_found' }
      if (request.patch.active === false) row.status = 'paused'
      if (request.patch.active === true) row.status = 'active'
      return { ...row }
    },
  }
  return service
}

test('registers every POST route', () => {
  const { routes } = makeHarness()
  for (const name of [
    'list',
    'preview',
    'entry',
    'unarchive',
    'unarchive-many',
    'transcript',
    'candidates',
    'archive-many',
    'views',
    'view-save',
    'view-delete',
    'notice',
  ]) {
    assert.ok(routes.has(`${ROUTE_BASE}/${name}`), name)
  }
})

test('list joins archive set, title, size, workspace, and metadata', async () => {
  await withHome(async () => {
    const { routes, calls } = makeHarness()
    const response = await post(routes, 'list', {})
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.items.length, 2)
    const item = body.items.find(entry => entry.sessionId === SESSION_ID)
    assert.equal(item.title, 'Archived design notes')
    assert.equal(item.workspaceId, 'workspace-1')
    assert.equal(item.sizeBytes, 2048)
    // Real JSONL snapshots carry no event count, and the view no longer pays a
    // full persistence scan just to fill this optional column.
    assert.equal(item.eventCount, null)
    assert.equal(item.ghost, false)
    const ghost = body.items.find(entry => entry.sessionId === GHOST_ID)
    assert.equal(ghost.ghost, true)
    assert.equal(body.summary.count, 2)
    assert.equal(body.summary.totalSize, 2048)
    assert.equal(calls.list, 0, 'a backend with locate needs no list() scan')
    assert.equal(calls.listSessions, 1)
    assert.equal(calls.titles, 1)
    // Both located paths miss (they are not on disk), so each archived id asks
    // the backend once: the located path is not authoritative for old files.
    assert.equal(calls.stat, 2)
  })
})

test('workspace lookup prefers explicit membership in 0.4 environment workspaces', async () => {
  await withHome(async () => {
    const workspaces = [
      {
        id: 'workspace-alpha',
        title: 'Alpha',
        defaultEnvironmentId: 'env-alpha',
        sessionIds: [],
      },
      {
        id: 'workspace-beta',
        title: 'Beta',
        defaultEnvironmentId: 'env-beta',
        sessionIds: [SESSION_ID],
      },
    ]
    // Both environments point at the same main directory. Explicit workspace
    // membership must still identify Beta instead of guessing by directory.
    const mainDirectories = {
      'env-alpha': '/tmp/archive-workspace',
      'env-beta': '/tmp/archive-workspace',
    }
    const { routes, registeredTools } = makeHarness({
      tools: true,
      config: { tools: true },
      workspaces,
      mainDirectories,
    })

    const list = await (await post(routes, 'list', {})).json()
    const listItem = list.items.find(item => item.sessionId === SESSION_ID)
    assert.equal(listItem.workspaceId, 'workspace-beta')
    assert.equal(listItem.workspaceTitle, 'Beta')

    const preview = await (await post(routes, 'preview', { sessionId: SESSION_ID })).json()
    assert.equal(preview.preview.workspaceId, 'workspace-beta')
    assert.equal(preview.preview.workspaceTitle, 'Beta')

    const candidates = await (await post(routes, 'candidates', {})).json()
    const archived = candidates.items.find(item => item.sessionId === SESSION_ID)
    assert.equal(archived.workspaceTitle, 'Beta')

    const toolList = await registeredTools.get('archive_list').execute({})
    assert.equal(toolList.items.find(item => item.sessionId === SESSION_ID).workspace, 'Beta')
  })
})

test('workspace lookup does not attribute a lone 0.4 environment workspace by its directory', async () => {
  await withHome(async () => {
    const workspaces = [
      {
        id: 'workspace-alpha',
        title: 'Alpha',
        defaultEnvironmentId: 'env-alpha',
        sessionIds: [],
      },
    ]
    const mainDirectories = {
      'env-alpha': '/tmp/archive-workspace',
    }
    const { routes, registeredTools } = makeHarness({
      tools: true,
      config: { tools: true },
      workspaces,
      mainDirectories,
    })

    const list = await (await post(routes, 'list', {})).json()
    const listItem = list.items.find(item => item.sessionId === SESSION_ID)
    assert.equal(listItem.workspaceId, null)
    assert.equal(listItem.workspaceTitle, 'archive-workspace')

    const preview = await (await post(routes, 'preview', { sessionId: SESSION_ID })).json()
    assert.equal(preview.preview.workspaceId, null)
    assert.equal(preview.preview.workspaceTitle, 'archive-workspace')

    const candidates = await (await post(routes, 'candidates', {})).json()
    const archived = candidates.items.find(item => item.sessionId === SESSION_ID)
    assert.equal(archived.workspaceTitle, 'archive-workspace')

    const toolList = await registeredTools.get('archive_list').execute({})
    assert.equal(toolList.items.find(item => item.sessionId === SESSION_ID).workspace, null)
  })
})

test('workspace lookup keeps legacy 0.3 cwd fallback for path-only workspaces', async () => {
  await withHome(async () => {
    const workspaces = [{
      id: 'workspace-legacy',
      title: 'Legacy',
      path: '/tmp/archive-workspace',
      sessionIds: [],
    }]
    const { routes } = makeHarness({ workspaces })
    const list = await (await post(routes, 'list', {})).json()
    const item = list.items.find(entry => entry.sessionId === SESSION_ID)
    assert.equal(item.workspaceId, 'workspace-legacy')
    assert.equal(item.workspaceTitle, 'Legacy')
  })
})

test('workspace lookup distinguishes an empty path from the filesystem root', async () => {
  await withHome(async () => {
    const empty = { id: 'empty', path: '', sessionIds: [] }
    const root = { id: 'root', path: '/', sessionIds: [] }
    async function listWorkspaceId(workspaces, cwd) {
      const { routes, ctx } = makeHarness({ workspaces })
      ctx.sessionQuery.listSessions = () => [{
        header: header(SESSION_ID, { cwd }), live: false, persisted: true, formatStatus: 'ok',
      }]
      const body = await (await post(routes, 'list', {})).json()
      return body.items.find(item => item.sessionId === SESSION_ID).workspaceId
    }

    assert.equal(await listWorkspaceId([empty], '/'), null)
    assert.equal(await listWorkspaceId([root], ''), null)
    assert.equal(await listWorkspaceId([empty, root], '/'), 'root')
  })
})

test('list reuses a cached title while the log is unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dkam-title-cache-'))
  try {
    const path = join(dir, 'session.jsonl')
    await writeFile(path, `${JSON.stringify(header(SESSION_ID))}\n`)
    await withHome(async home => {
      const { routes, titleIds } = makeHarness({
        snapshots: [{ ...snapshot(SESSION_ID), location: { kind: 'file', path } }],
      })

      const first = await (await post(routes, 'list', {})).json()
      assert.equal(first.items.find(item => item.sessionId === SESSION_ID).title, 'Archived design notes')
      assert.ok(titleIds.at(-1).includes(SESSION_ID), 'the first view folds the title')

      const second = await (await post(routes, 'list', {})).json()
      assert.equal(second.items.find(item => item.sessionId === SESSION_ID).title, 'Archived design notes')
      assert.ok(!titleIds.at(-1).includes(SESSION_ID), 'an unchanged log is not folded again')

      // The accelerator is a plain document beside the metadata store.
      const stored = JSON.parse(await readFile(join(home, 'archive-manager', 'titles.json'), 'utf8'))
      assert.equal(stored.version, 1)
      assert.equal(stored.titles[SESSION_ID].title, 'Archived design notes')
      assert.equal(stored.titles[SESSION_ID].path, path)

      // A changed log invalidates its cached title.
      await appendFile(path, '{"seq":2}\n')
      const later = new Date(Date.now() + 5_000)
      await utimes(path, later, later)
      await (await post(routes, 'list', {})).json()
      assert.ok(titleIds.at(-1).includes(SESSION_ID), 'a rewritten log is folded again')
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('list loads cached titles from disk without folding them again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dkam-title-load-'))
  try {
    const path = join(dir, 'session.jsonl')
    await writeFile(path, `${JSON.stringify(header(SESSION_ID))}\n`)
    const info = await stat(path)
    await withHome(async home => {
      const cacheDir = join(home, 'archive-manager')
      await mkdir(cacheDir, { recursive: true })
      await writeFile(join(cacheDir, 'titles.json'), JSON.stringify({
        version: 1,
        titles: {
          [SESSION_ID]: {
            path,
            size: info.size,
            mtimeMs: info.mtimeMs,
            title: 'Title from an earlier Host run',
            updatedAt: Date.now(),
          },
        },
      }))
      const { routes, titleIds } = makeHarness({
        snapshots: [{ ...snapshot(SESSION_ID), location: { kind: 'file', path } }],
      })
      const body = await (await post(routes, 'list', {})).json()
      assert.equal(body.items.find(item => item.sessionId === SESSION_ID).title, 'Title from an earlier Host run')
      assert.ok(!titleIds.at(-1).includes(SESSION_ID))
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('list keeps the persistence list as the fallback when locate is unavailable', async () => {
  const { routes, calls } = makeHarness({ noLocate: true })
  const body = await (await post(routes, 'list', {})).json()
  const item = body.items.find(entry => entry.sessionId === SESSION_ID)
  assert.equal(item.sizeBytes, 2048)
  assert.equal(item.eventCount, 12)
  assert.equal(calls.list, 1)
  assert.equal(calls.stat, 1)
})

test('list overlaps the size pass with the title fold', async () => {
  await withHome(async () => {
    const { routes, archived, timeline } = makeHarness({
      snapshots: [],
      delay: { titles: 40, stat: 5 },
    })
    archived.add('session-extra-1')
    archived.add('session-extra-2')
    const response = await post(routes, 'list', {})
    assert.equal(response.status, 200)
    assert.equal((await response.json()).items.length, 4)
    // Stats must already be running while the title fold is still in flight;
    // previously the whole stat pass waited for every initial read to settle.
    const firstStat = timeline.indexOf('start:stat')
    assert.ok(firstStat !== -1, 'the size pass used the stat fallback')
    assert.ok(timeline.indexOf('end:titles') > firstStat, timeline.join(','))
  })
})

test('list tolerates persistence backends that return bare headers', async () => {
  const { routes } = makeHarness({ listHeaders: true, noLocate: true })
  const response = await post(routes, 'list', {})
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.ok(body.items.some(item => item.sessionId === SESSION_ID))
})

test('falls back to the controller baseline when the registry getter is hidden', async () => {
  await withHome(async () => {
    const { routes } = makeHarness({ getter: false })
    const response = await post(routes, 'list', {})
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.items.length, 2)
  })
})

test('preview returns a read-only projection without unarchiving', async () => {
  const { routes, archived } = makeHarness()
  const response = await post(routes, 'preview', { sessionId: SESSION_ID })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.preview.title, 'Archived design notes')
  assert.equal(body.preview.turns, 1)
  assert.equal(body.preview.steps, 1)
  assert.equal(body.preview.toolCalls, 1)
  assert.equal(body.preview.firstUserText, 'Please archive this')
  assert.equal(body.preview.lastAssistantText, 'Archived.')
  assert.equal(body.preview.topTools[0].name, 'read')
  assert.equal(archived.has(SESSION_ID), true, 'preview must not unarchive')
})

test('preview rejects a session outside the archive set', async () => {
  const { routes } = makeHarness()
  const response = await post(routes, 'preview', { sessionId: 'session-not-archived' })
  assert.equal(response.status, 409)
  assert.equal((await response.json()).reason, 'not-archived')
})

test('entry saves note and tags, then list reflects them', async () => {
  await withHome(async () => {
    const { routes } = makeHarness()
    const saved = await post(routes, 'entry', {
      sessionId: SESSION_ID,
      note: '  revisit after launch  ',
      tags: 'design, preview, design',
    })
    assert.equal(saved.status, 200)
    const savedBody = await saved.json()
    assert.equal(savedBody.entry.note, 'revisit after launch')
    assert.deepEqual(savedBody.entry.tags, ['design', 'preview'])

    const listed = await post(routes, 'list', {})
    const body = await listed.json()
    const item = body.items.find(entry => entry.sessionId === SESSION_ID)
    assert.equal(item.note, 'revisit after launch')
    assert.deepEqual(item.tags, ['design', 'preview'])
  })
})

test('unarchive removes one id without touching metadata', async () => {
  const { routes, archived } = makeHarness()
  const response = await post(routes, 'unarchive', { sessionId: SESSION_ID })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.restored, [SESSION_ID])
  assert.deepEqual(body.archivedSessionIds, [GHOST_ID])
  assert.equal(archived.has(SESSION_ID), false)
})

test('the next list after unarchive no longer returns the restored session', async () => {
  await withHome(async () => {
    const { routes } = makeHarness()
    const restored = await post(routes, 'unarchive', { sessionId: SESSION_ID })
    assert.equal(restored.status, 200)

    const listed = await post(routes, 'list', {})
    const body = await listed.json()
    assert.deepEqual(body.items.map(item => item.sessionId), [GHOST_ID])
    assert.equal(body.summary.count, 1)
  })
})

test('unarchive-many settles each id and reports partial failures', async () => {
  const { routes, archived } = makeHarness()
  const response = await post(routes, 'unarchive-many', { sessionIds: [SESSION_ID, GHOST_ID] })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.restored, [SESSION_ID, GHOST_ID])
  assert.deepEqual(body.failed, [])
  assert.equal(archived.size, 0)
  assert.deepEqual(body.archivedSessionIds, [])
})

test('the next list after unarchive-many is empty', async () => {
  await withHome(async () => {
    const { routes } = makeHarness()
    const restored = await post(routes, 'unarchive-many', { sessionIds: [SESSION_ID, GHOST_ID] })
    assert.equal(restored.status, 200)

    const listed = await post(routes, 'list', {})
    const body = await listed.json()
    assert.deepEqual(body.items, [])
    assert.equal(body.summary.count, 0)
  })
})

test('rejects cross-origin, wrong content type, and oversized batches', async () => {
  const { routes } = makeHarness()
  const cross = await post(routes, 'list', {}, {
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(cross.status, 403)

  const wrongType = await post(routes, 'list', {}, {
    headers: { 'content-type': 'text/plain' },
  })
  assert.equal(wrongType.status, 403)

  const tooMany = await post(routes, 'unarchive-many', {
    sessionIds: Array.from({ length: 201 }, (_, index) => `session-${index}`),
  })
  assert.equal(tooMany.status, 400)
})

test('transcript returns bounded pages without unarchiving', async () => {
  const { routes, archived } = makeHarness()
  const response = await post(routes, 'transcript', { sessionId: SESSION_ID, offset: 1, limit: 2 })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.transcript.total, 5)
  assert.equal(body.transcript.items.length, 2)
  assert.equal(body.transcript.items[0].index, 1)
  assert.equal(body.transcript.items[0].type, 'step/start')
  assert.equal(body.transcript.hasMore, true)
  assert.equal(body.transcript.nextOffset, 3)
  assert.equal(archived.has(SESSION_ID), true)

  const missing = await post(routes, 'transcript', { sessionId: ACTIVE_ID })
  assert.equal(missing.status, 409)
  assert.equal((await missing.json()).reason, 'not-archived')
})

test('candidates mark active sessions and list archived ones separately', async () => {
  const { routes } = makeHarness()
  const response = await post(routes, 'candidates', {})
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.openCount, 1)
  assert.equal(body.archivedCount, 2)
  const active = body.items.find(item => item.sessionId === ACTIVE_ID)
  assert.equal(active.archived, false)
  assert.equal(active.active, true)
  assert.equal(active.activity[0].kind, 'turn')
  const archived = body.items.find(item => item.sessionId === SESSION_ID)
  assert.equal(archived.archived, true)
  assert.equal(archived.active, false)
})

test('candidates apply time range, basis, and state filters', async () => {
  const { routes } = makeHarness()

  const openOnly = await (await post(routes, 'candidates', { state: 'open' })).json()
  assert.equal(openOnly.state, 'open')
  assert.equal(openOnly.openTotal, 1)
  assert.equal(openOnly.archivedTotal, 0)
  assert.equal(openOnly.total, 1)
  assert.deepEqual(openOnly.items.map(item => item.sessionId), [ACTIVE_ID])

  const archivedOnly = await (await post(routes, 'candidates', { state: 'archived' })).json()
  assert.equal(archivedOnly.archivedTotal, 1)
  assert.equal(archivedOnly.openTotal, 0)
  assert.deepEqual(archivedOnly.items.map(item => item.sessionId), [SESSION_ID])

  const allTime = await (await post(routes, 'candidates', { range: 'all' })).json()
  assert.equal(allTime.total, 2)
  assert.equal(allTime.truncatedOpen, false)
  assert.equal(allTime.truncatedArchived, false)

  // Fixture sessions were created in 2023, so they are older than any preset.
  const older = await (await post(routes, 'candidates', { range: 'older7d', basis: 'activity' })).json()
  assert.equal(older.range, 'older7d')
  assert.equal(older.total, 2)
  assert.deepEqual(older.items.map(item => item.sessionId), [ACTIVE_ID, SESSION_ID])

  const fallback = await (await post(routes, 'candidates', {
    range: 'nope',
    basis: 'nope',
    state: 'nope',
    sort: 'nope',
  })).json()
  assert.equal(fallback.range, 'all')
  assert.equal(fallback.basis, 'activity')
  assert.equal(fallback.state, 'all')
  assert.equal(fallback.sort, 'active-desc')
})

test('candidates exclude pinned sessions from the batch pool', async () => {
  const { routes, pinned } = makeHarness()
  pinned.add(ACTIVE_ID)

  const all = await (await post(routes, 'candidates', {})).json()
  assert.equal(all.openCount, 0)
  assert.equal(all.openTotal, 0)
  assert.equal(all.total, 1)
  assert.deepEqual(all.items.map(item => item.sessionId), [SESSION_ID])

  const openOnly = await (await post(routes, 'candidates', { state: 'open' })).json()
  assert.deepEqual(openOnly.items, [])
  assert.equal(openOnly.openTotal, 0)

  // Unpinning the session makes it eligible for the batch pool again.
  pinned.delete(ACTIVE_ID)
  const restored = await (await post(routes, 'candidates', { state: 'open' })).json()
  assert.deepEqual(restored.items.map(item => item.sessionId), [ACTIVE_ID])
})

test('candidates exclude sessions newer than the preset and sort before the cap', async () => {
  const { routes, ctx } = makeHarness()
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const records = [
    { id: 'session-old', createdAt: now - 40 * day, lastActivityAt: now - 2 * day },
    { id: 'session-mid', createdAt: now - 10 * day, lastActivityAt: now - 20 * day },
    { id: 'session-new', createdAt: now - 1 * day, lastActivityAt: now - 30 * day },
  ]
  ctx.sessionQuery.listSessions = () => records.map(record => ({
    header: header(record.id, { createdAt: record.createdAt, lastActivityAt: record.lastActivityAt }),
    live: false,
    persisted: true,
    formatStatus: 'ok',
  }))

  const byActivity = await (await post(routes, 'candidates', {
    range: 'older7d', basis: 'activity', state: 'open', sort: 'active-asc',
  })).json()
  // session-old was active 2 days ago, so "older than 7 days" must exclude it.
  assert.deepEqual(byActivity.items.map(item => item.sessionId), ['session-new', 'session-mid'])

  const recentFirst = await (await post(routes, 'candidates', {
    range: 'older7d', basis: 'activity', state: 'open', sort: 'active-desc',
  })).json()
  assert.deepEqual(recentFirst.items.map(item => item.sessionId), ['session-mid', 'session-new'])

  const byCreated = await (await post(routes, 'candidates', {
    range: 'all', basis: 'created', state: 'open', sort: 'created-desc',
  })).json()
  assert.deepEqual(byCreated.items.map(item => item.sessionId), ['session-new', 'session-mid', 'session-old'])

  // Sort is independent of the range basis: active-desc follows last activity
  // even when the range is filtered by createdAt.
  const activeAgainstCreatedBasis = await (await post(routes, 'candidates', {
    range: 'all', basis: 'created', state: 'open', sort: 'active-desc',
  })).json()
  assert.deepEqual(activeAgainstCreatedBasis.items.map(item => item.sessionId), ['session-old', 'session-mid', 'session-new'])
})

test('candidates accept the three-day preset', async () => {
  const { routes, ctx } = makeHarness()
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const records = [
    { id: 'session-two-days', createdAt: now - 40 * day, lastActivityAt: now - 2 * day },
    { id: 'session-five-days', createdAt: now - 40 * day, lastActivityAt: now - 5 * day },
    { id: 'session-ten-days', createdAt: now - 40 * day, lastActivityAt: now - 10 * day },
  ]
  ctx.sessionQuery.listSessions = () => records.map(record => ({
    header: header(record.id, { createdAt: record.createdAt, lastActivityAt: record.lastActivityAt }),
    live: false,
    persisted: true,
    formatStatus: 'ok',
  }))

  const byThreeDays = await (await post(routes, 'candidates', {
    range: 'older3d', basis: 'activity', state: 'open', sort: 'active-desc',
  })).json()
  assert.equal(byThreeDays.range, 'older3d')
  // Two days is not old enough for "older than 3 days"; five and ten are.
  assert.deepEqual(byThreeDays.items.map(item => item.sessionId), ['session-five-days', 'session-ten-days'])

  // The boundary stays exclusive to newer sessions: 7 days still drops the 5-day row.
  const bySevenDays = await (await post(routes, 'candidates', {
    range: 'older7d', basis: 'activity', state: 'open', sort: 'active-desc',
  })).json()
  assert.deepEqual(bySevenDays.items.map(item => item.sessionId), ['session-ten-days'])
})

test('candidates cap after sorting so oldest-first keeps the oldest sessions', async () => {
  const { routes, ctx } = makeHarness()
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const records = Array.from({ length: 205 }, (_, index) => {
    const time = now - (index + 1) * day
    return {
      header: header(`session-cap-${index}`, { createdAt: time, lastActivityAt: time }),
      live: false,
      persisted: true,
      formatStatus: 'ok',
    }
  })
  ctx.sessionQuery.listSessions = () => records

  const body = await (await post(routes, 'candidates', {
    range: 'all', basis: 'created', state: 'open', sort: 'active-asc',
  })).json()
  assert.equal(body.openTotal, 205)
  assert.equal(body.items.length, 200)
  assert.equal(body.truncatedOpen, true)
  assert.equal(body.items[0].sessionId, 'session-cap-204')
  assert.equal(body.items[199].sessionId, 'session-cap-5')
  assert.ok(!body.items.some(item => item.sessionId === 'session-cap-0'))
})

test('candidates use the session log mtime for the activity basis', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dkam-activity-'))
  try {
    const path = join(dir, 'session.jsonl')
    await writeFile(path, '{}\n')
    const mtime = Date.now() - 1_000
    await utimes(path, new Date(mtime), new Date(mtime))
    const { routes } = makeHarness({
      snapshots: [{
        ...snapshot(SESSION_ID),
        location: { kind: 'file', path },
      }],
    })

    // The log was touched one second ago, so it is not "older than 7 days",
    // even though the fixture header was created in 2023.
    const result = await (await post(routes, 'candidates', { range: 'older7d', basis: 'activity' })).json()
    assert.equal(result.total, 1)
    assert.deepEqual(result.items.map(item => item.sessionId), [ACTIVE_ID])

    const all = await (await post(routes, 'candidates', { range: 'all', basis: 'activity' })).json()
    const archived = all.items.find(item => item.sessionId === SESSION_ID)
    assert.ok(Math.abs(archived.lastActivityAt - mtime) < 50)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('archive-many refuses to stop an active session without explicit confirmation', async () => {
  await withHome(async () => {
    const { routes, archived, archiveCalls } = makeHarness()
    const active = await post(routes, 'archive-many', { sessionIds: [ACTIVE_ID] })
    assert.equal(active.status, 200)
    const activeBody = await active.json()
    assert.equal(activeBody.ok, false)
    assert.equal(activeBody.failed[0].reason, 'active')
    assert.equal(activeBody.failed[0].activity[0].kind, 'turn')
    assert.equal(archived.has(ACTIVE_ID), false)

    const unconfirmed = await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
    })
    assert.equal(unconfirmed.status, 400)
    assert.equal((await unconfirmed.json()).reason, 'confirmation-required')

    const confirmed = await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
      confirmStop: true,
    })
    assert.equal(confirmed.status, 200)
    const confirmedBody = await confirmed.json()
    assert.deepEqual(confirmedBody.archived, [ACTIVE_ID])
    assert.equal(archived.has(ACTIVE_ID), true)
    assert.deepEqual(archiveCalls.at(-1), { id: ACTIVE_ID, options: { stopActivity: true } })

    const listed = await post(routes, 'list', {})
    const item = (await listed.json()).items.find(entry => entry.sessionId === ACTIVE_ID)
    assert.equal(item.history.at(-1).action, 'archived')
    assert.equal(item.history.at(-1).source, 'user')
  })
})

test('archive-many pauses tasks bound to a stopped session and restore resumes them', async () => {
  await withHome(async () => {
    const schedule = makeSchedule([{
      id: 'task-1',
      title: 'Daily market reminder',
      status: 'active',
      target: { kind: 'session', sessionId: ACTIVE_ID },
    }])
    const { routes, events } = makeHarness({ schedule })

    // The refusal path reports that the service exists but pauses nothing yet.
    const first = await (await post(routes, 'archive-many', { sessionIds: [ACTIVE_ID] })).json()
    assert.equal(first.scheduleAvailable, true)
    assert.equal(first.failed[0].reason, 'active')
    assert.equal(schedule.edits.length, 0)
    assert.deepEqual(first.schedulePauses, [])
    events.length = 0

    const confirmed = await (await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
      confirmStop: true,
    })).json()
    assert.deepEqual(confirmed.archived, [ACTIVE_ID])
    assert.deepEqual(confirmed.schedulePauses, [{
      sessionId: ACTIVE_ID,
      paused: [{ id: 'task-1', title: 'Daily market reminder' }],
      failed: [],
    }])
    // Pause lands before the archive stop, so DSH cannot delete the row.
    assert.deepEqual(events, [
      { kind: 'schedule-edit', id: 'task-1', active: false },
      { kind: 'archive-attempt', id: ACTIVE_ID },
    ])
    assert.equal(schedule.rows.get('task-1').status, 'paused')

    const restored = await (await post(routes, 'unarchive', { sessionId: ACTIVE_ID })).json()
    assert.equal(restored.ok, true)
    assert.deepEqual(restored.scheduleResumes, [{
      sessionId: ACTIVE_ID,
      available: true,
      resumed: [{ id: 'task-1', title: 'Daily market reminder' }],
      failed: [],
      skipped: [],
    }])
    // Resuming validates the target, so the unarchive has to come first.
    assert.deepEqual(events.slice(2), [
      { kind: 'unarchive', id: ACTIVE_ID },
      { kind: 'schedule-edit', id: 'task-1', active: true },
    ])
    assert.equal(schedule.rows.get('task-1').status, 'active')
  })
})

test('a refused unarchive keeps the session archived and paused tasks paused', async () => {
  await withHome(async () => {
    const schedule = makeSchedule([{
      id: 'task-refused',
      title: 'Wait for a clean restore',
      status: 'active',
      target: { kind: 'session', sessionId: ACTIVE_ID },
    }])
    const { routes, ctx, archived, events } = makeHarness({ schedule })
    const confirmed = await (await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
      confirmStop: true,
    })).json()
    assert.deepEqual(confirmed.archived, [ACTIVE_ID])
    assert.equal(schedule.rows.get('task-refused').status, 'paused')
    events.length = 0

    // DSH 0.4 runs workspace/session-unarchiving before dropping the archive
    // entry. If a provider refuses, the session stays archived and schedules
    // must not be resumed against a still-archived target.
    ctx.workspaceRegistry.unarchiveSession = async (id) => {
      events.push({ kind: 'unarchive-refused', id })
      const error = new Error('follow-up work could not be cancelled')
      error.name = 'WorkspaceUnarchivingError'
      throw error
    }
    const response = await post(routes, 'unarchive', { sessionId: ACTIVE_ID })
    assert.equal(response.status, 409)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.reason, 'unarchive-failed')
    assert.deepEqual(body.failed, [{ sessionId: ACTIVE_ID, reason: 'unarchive-failed' }])
    assert.equal(archived.has(ACTIVE_ID), true)
    assert.equal(schedule.rows.get('task-refused').status, 'paused')
    assert.deepEqual(events, [{ kind: 'unarchive-refused', id: ACTIVE_ID }])
    assert.equal(events.length, 1, 'no resume edit may follow the refusal')
  })
})

test('archive-many still stops activity when no schedule service is installed', async () => {
  await withHome(async () => {
    const { routes } = makeHarness()
    const confirmed = await (await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
      confirmStop: true,
    })).json()
    assert.deepEqual(confirmed.archived, [ACTIVE_ID])
    assert.equal(confirmed.scheduleAvailable, false)
    assert.deepEqual(confirmed.schedulePauses, [])

    const restored = await (await post(routes, 'unarchive', { sessionId: ACTIVE_ID })).json()
    assert.deepEqual(restored.scheduleResumes, [])
  })
})

test('a failing schedule pause is reported without blocking the archive', async () => {
  await withHome(async () => {
    const schedule = makeSchedule([{
      id: 'task-1',
      title: 'Daily market reminder',
      status: 'active',
      target: { kind: 'session', sessionId: ACTIVE_ID },
    }])
    schedule.edit = async (request) => {
      schedule.edits.push({ id: request.id, patch: { ...request.patch } })
      throw new Error('schedule write refused')
    }
    const { routes } = makeHarness({ schedule })

    const confirmed = await (await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
      confirmStop: true,
    })).json()
    assert.deepEqual(confirmed.archived, [ACTIVE_ID])
    assert.deepEqual(confirmed.schedulePauses, [{
      sessionId: ACTIVE_ID,
      paused: [],
      failed: [{ id: 'task-1', title: 'Daily market reminder', reason: 'pause-failed' }],
    }])
  })
})

test('paused tasks are resumed when the archive itself fails', async () => {
  await withHome(async () => {
    const schedule = makeSchedule([{
      id: 'task-2',
      title: 'Weekly report',
      status: 'active',
      target: { kind: 'session', sessionId: FAILING_ID },
    }])
    const { routes, events } = makeHarness({ schedule })

    const body = await (await post(routes, 'archive-many', {
      sessionIds: [FAILING_ID],
      stopActivity: true,
      confirmStop: true,
    })).json()
    assert.equal(body.ok, false)
    assert.equal(body.failed[0].reason, 'not-found')
    assert.deepEqual(events, [
      { kind: 'schedule-edit', id: 'task-2', active: false },
      { kind: 'archive-attempt', id: FAILING_ID },
      { kind: 'schedule-edit', id: 'task-2', active: true },
    ])
    assert.equal(schedule.rows.get('task-2').status, 'active')

    // Nothing was archived, so no entry promised a later resume.
    const restored = await (await post(routes, 'unarchive', { sessionId: FAILING_ID })).json()
    assert.deepEqual(restored.scheduleResumes, [])
  })
})

test('restore skips tasks that were retargeted, resumed by hand, or deleted', async () => {
  await withHome(async () => {
    const schedule = makeSchedule([
      { id: 'retargeted', title: 'Retargeted task', status: 'active', target: { kind: 'session', sessionId: ACTIVE_ID } },
      { id: 'resumed', title: 'Resumed by hand', status: 'active', target: { kind: 'session', sessionId: ACTIVE_ID } },
      { id: 'deleted', title: 'Deleted task', status: 'active', target: { kind: 'session', sessionId: ACTIVE_ID } },
    ])
    const { routes } = makeHarness({ schedule })

    const archived = await (await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
      confirmStop: true,
    })).json()
    assert.equal(archived.schedulePauses[0].paused.length, 3)

    // Between archive and restore the user moved one task to another session,
    // enabled one manually, and deleted one.
    schedule.rows.get('retargeted').target = { kind: 'session', sessionId: 'session-99999999-9999-4999-8999-999999999999' }
    schedule.rows.get('resumed').status = 'active'
    schedule.rows.delete('deleted')

    const restored = await (await post(routes, 'unarchive', { sessionId: ACTIVE_ID })).json()
    const outcome = restored.scheduleResumes[0]
    assert.deepEqual(outcome.resumed, [])
    assert.deepEqual(outcome.failed, [])
    assert.deepEqual(
      Object.fromEntries(outcome.skipped.map(item => [item.id, item.reason])),
      { retargeted: 'retargeted', resumed: 'not-paused', deleted: 'missing' },
    )
  })
})

test('a session with more tasks than the entry can hold reports the overflow', async () => {
  await withHome(async () => {
    const tasks = []
    for (let index = 0; index < 21; index += 1) {
      tasks.push({
        id: `bulk-${index}`,
        title: `Bulk task ${index}`,
        status: 'active',
        target: { kind: 'session', sessionId: ACTIVE_ID },
      })
    }
    const schedule = makeSchedule(tasks)
    const { routes } = makeHarness({ schedule })

    const archived = await (await post(routes, 'archive-many', {
      sessionIds: [ACTIVE_ID],
      stopActivity: true,
      confirmStop: true,
    })).json()
    const outcome = archived.schedulePauses[0]
    assert.equal(outcome.paused.length, 20)
    assert.deepEqual(outcome.failed, [{ id: 'bulk-20', title: 'Bulk task 20', reason: 'too-many' }])
    // Only the tasks the entry can remember are touched; the overflow stays active.
    assert.equal(schedule.rows.get('bulk-20').status, 'active')

    const restored = await (await post(routes, 'unarchive', { sessionId: ACTIVE_ID })).json()
    assert.equal(restored.scheduleResumes[0].resumed.length, 20)
    assert.equal(schedule.rows.get('bulk-20').status, 'active')
  })
})

test('saved views round-trip with filters and can be deleted', async () => {
  await withHome(async () => {
    const { routes } = makeHarness()
    const saved = await post(routes, 'view-save', {
      name: '  Design review  ',
      query: 'alpha',
      filter: 'tagged',
      sort: 'size-desc',
      tag: 'design',
    })
    assert.equal(saved.status, 200)
    const view = (await saved.json()).view
    assert.equal(view.name, 'Design review')
    assert.equal(view.filter, 'tagged')
    assert.equal(typeof view.id, 'string')

    const listed = await post(routes, 'views', {})
    assert.equal((await listed.json()).views.length, 1)

    const updated = await post(routes, 'view-save', {
      id: view.id,
      name: 'Renamed',
      query: 'beta',
      filter: 'noted',
      sort: 'title',
      tag: '',
    })
    assert.equal(updated.status, 200)
    const updatedView = (await updated.json()).view
    assert.equal(updatedView.id, view.id)
    assert.equal(updatedView.name, 'Renamed')
    assert.equal(updatedView.query, 'beta')

    const invalid = await post(routes, 'view-save', { name: '   ' })
    assert.equal(invalid.status, 400)

    const deleted = await post(routes, 'view-delete', { id: view.id })
    assert.equal(deleted.status, 200)
    assert.equal((await deleted.json()).deleted, true)
    const empty = await post(routes, 'views', {})
    assert.equal((await empty.json()).views.length, 0)
  })
})

test('notice returns the recorded archive timestamp', async () => {
  await withHome(async () => {
    const { routes, listeners } = makeHarness()
    assert.equal(typeof listeners.get('workspace/session-archived'), 'function')
    listeners.get('workspace/session-archived')({ sessionId: SESSION_ID })
    await new Promise(resolve => setTimeout(resolve, 40))

    const response = await post(routes, 'notice', { sessionId: SESSION_ID })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(typeof body.archivedAt, 'number')
    assert.ok(body.archivedAt > 0)
  })
})

test('agent tools stay off by default and expose bounded metadata when enabled', async () => {
  await withHome(async () => {
    const disabled = makeHarness({ tools: true })
    assert.equal(disabled.registeredTools.size, 0)

    const enabled = makeHarness({ tools: true, config: { tools: true } })
    assert.deepEqual([...enabled.registeredTools.keys()].sort(), [
      'archive_list',
      'archive_read',
      'archive_search',
    ])
    const list = await enabled.registeredTools.get('archive_list').execute({ limit: 10 })
    assert.equal(list.count, 2)
    assert.equal('firstUserText' in list.items[0], false)
    assert.equal('events' in list.items[0], false)

    const search = await enabled.registeredTools.get('archive_search').execute({ query: 'Archived' })
    assert.equal(search.count, 1)
    assert.equal(search.items[0].sessionId, SESSION_ID)

    const read = await enabled.registeredTools.get('archive_read').execute({
      sessionId: SESSION_ID,
      offset: 1,
      limit: 2,
    })
    assert.equal(read.eventCount, 5)
    assert.equal(read.items.length, 2)
    assert.equal(read.items[0].index, 1)
    assert.equal(read.nextOffset, 3)
    await assert.rejects(
      enabled.registeredTools.get('archive_read').execute({ sessionId: ACTIVE_ID }),
      /not archived/,
    )
  })
})
