#!/usr/bin/env node
/**
 * Archive-library first-load benchmark.
 *
 * Issue #3 reports that the archive center's first load is slow. This harness
 * measures `handleList` end to end without a live Host: it builds a synthetic
 * but physically real session store on disk (DSH's JSONL layout: one project
 * directory per cwd, one encoded session directory per id, one artifact per
 * session) and a `ctx` whose services mirror the cost model of the Host APIs
 * `handleList` actually calls:
 *
 * - `sessionQuery.listSessions()` - one full persistence scan (headers).
 * - `sessionPersistence.list()` - one full persistence scan (snapshots).
 * - `sessionQuery.readTitleSnapshots(ids)` - one full persistence scan plus a
 *   complete log read per id (DSH folds the title from stored events), at
 *   DSH's persisted-inspect concurrency of 4.
 * - `sessionPersistence.stat(id)` / `locate(header)` - the per-session facts.
 *
 * Every double performs real filesystem work (`readdir`, `stat`, `open`,
 * `readFile`) against the generated store, so the measured wall time is real
 * I/O and JSON work rather than simulated sleeps. Concurrency constants copy
 * DSH 0.2.2-rc.5 (`DEFAULT_LIST_CONCURRENCY = 3`,
 * `SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY = 4`).
 *
 * Usage:
 *   node bench/list.mjs [--runs 7] [--sessions 420] [--archived 165]
 *                       [--mix heavy|typical] [--keep] [--profile]
 *
 * Print: corpus shape, per-run medians, cold first run, and the phase profile
 * (where the milliseconds went). `--profile` also prints per-primitive totals.
 *
 * What this cannot prove: real logs are zstd-compressed, so a real log read
 * pays decompression on a smaller on-disk footprint; the harness reads plain
 * JSONL of the same logical size. It also cannot model OS page-cache state on
 * the user's machine, a cold SSD, or DSH-side caching inside the real
 * services. It measures the relative cost of the plugin's call structure.
 */

import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

// `--reuse <dir>` reuses one sandbox and its DSH home across two invocations,
// which is how a "first open after a Host restart" measurement is reproduced:
// the second process starts with an empty memory and a warm on-disk cache.
const earlyArgs = new Map()
for (let index = 2; index < process.argv.length; index += 1) {
  if (process.argv[index] !== '--reuse') continue
  const value = process.argv[index + 1]
  if (value !== undefined && !value.startsWith('--')) earlyArgs.set('reuse', value)
}
const REUSE = earlyArgs.get('reuse')

// The metadata store falls back to a JSON file under DSH_HOME; keep it inside
// the benchmark sandbox so a run never touches the real profile.
const SANDBOX = REUSE ?? join(tmpdir(), `dkam-bench-${process.pid}-${Date.now()}`)
process.env.DSH_HOME = join(SANDBOX, 'home')

const { ROUTE_BASE, apply } = await import('../index.js')

const ROUTE = `${ROUTE_BASE}/list`
/** DSH persists at most this many log inspections concurrently. */
const INSPECT_CONCURRENCY = 4
/** DSH lists at most this many artifacts concurrently. */
const LIST_CONCURRENCY = 3

const args = new Map()
for (let index = 2; index < process.argv.length; index += 1) {
  const token = process.argv[index]
  if (!token.startsWith('--')) continue
  const next = process.argv[index + 1]
  if (next !== undefined && !next.startsWith('--')) {
    const numeric = Number(next)
    args.set(token.slice(2), Number.isNaN(numeric) ? next : numeric)
    index += 1
  } else {
    args.set(token.slice(2), true)
  }
}

const RUNS = Math.max(1, Number(args.get('runs') ?? 7))
const SESSION_COUNT = Math.max(10, Number(args.get('sessions') ?? 420))
const ARCHIVED_COUNT = Math.max(1, Math.min(SESSION_COUNT, Number(args.get('archived') ?? 165)))
const PROJECT_COUNT = 6
const KEEP = args.get('keep') === true
const PROFILE = args.get('profile') === true
// `heavy` keeps a long tail of multi-megabyte archived logs; `typical` keeps
// most logs small, the shape most archives actually have.
const MIX = String(args.get('mix') ?? 'heavy')

/** Run async work over a list with bounded concurrency (DSH's pLimit shape). */
async function mapLimit(items, limit, worker) {
  const out = new Array(items.length)
  let next = 0
  const run = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      out[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return out
}

/** DSH's `encodeSegment`: one safe path segment per raw name. */
function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (const ch of raw) {
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/** DSH's `projectKey`: the human-navigable project directory name for a cwd. */
function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (const ch of cwd) {
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

const cwds = Array.from({ length: PROJECT_COUNT }, (_, index) => `/Users/bench/project-${index}`)

/**
 * A log-size distribution in the range the issue describes: most sessions are
 * small, a tail is large, and the archive set includes the largest logs.
 * @param {number} index - Session index.
 * @param {number} archived - Whether this session is archived.
 * @returns {number} Target artifact bytes.
 */
function targetBytes(index, archived) {
  const base = [6, 18, 45, 90].map(kb => kb * 1024)
  if (MIX === 'typical') {
    if (archived && index % 60 === 0) return 6 * 1024 * 1024
    if (archived && index % 23 === 0) return (1 + (index % 3)) * 1024 * 1024
    if (archived && index % 6 === 0) return (180 + (index % 140)) * 1024
    return base[index % base.length] + ((index * 7919) % 4096)
  }
  if (archived && index % 23 === 0) return 9 * 1024 * 1024
  if (archived && index % 7 === 0) return (1 + (index % 3)) * 1024 * 1024
  if (archived && index % 3 === 0) return (180 + (index % 140)) * 1024
  return base[index % base.length] + ((index * 7919) % 4096)
}

function headerLine(id, cwd, createdAt) {
  return JSON.stringify({ version: 4, id, createdAt, cwd, isSeeded: false })
}

/**
 * Build one session log: a header line, a first user prompt (the title source)
 * and enough events to reach the target size at a realistic row length.
 * @param {string} id - Session id.
 * @param {string} cwd - Session cwd.
 * @param {number} bytes - Target artifact bytes.
 * @returns {{ text: string, title: string }} Log text and folded title.
 */
function buildLog(id, cwd, bytes) {
  const createdAt = 1_700_000_000_000 + (id.length * 37_000)
  const title = `Archive bench session ${id.slice(-6)}`
  const lines = [headerLine(id, cwd, createdAt)]
  lines.push(JSON.stringify({
    seq: 1,
    time: createdAt + 1000,
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: `${title} please review the archive list` }] },
  }))
  let size = lines[0].length + lines[1].length + 2
  let seq = 2
  const pad = 'x'.repeat(120)
  while (size < bytes) {
    const line = JSON.stringify({
      seq,
      time: createdAt + seq * 1000,
      type: seq % 3 === 0 ? 'assistant/message' : 'tool/result',
      data: seq % 3 === 0
        ? { message: { role: 'assistant', content: [{ type: 'text', text: `step ${seq} ${pad}` }] } }
        : { turn: 1, step: 1, callId: `call-${seq}`, status: 'ok', output: pad },
    })
    lines.push(line)
    size += line.length + 1
    seq += 1
  }
  return { text: `${lines.join('\n')}\n`, title }
}

/** One generated session: identity, location and folded title. */
async function buildCorpus() {
  const root = join(SANDBOX, 'sessions')
  const manifest = join(SANDBOX, 'corpus.json')
  try {
    const parsed = JSON.parse(await readFile(manifest, 'utf8'))
    if (Array.isArray(parsed.sessions) && parsed.sessions.length === SESSION_COUNT) {
      return { root, sessions: parsed.sessions, reused: true }
    }
  } catch { /* no reusable corpus: generate one */ }
  const sessions = []
  for (let index = 0; index < SESSION_COUNT; index += 1) {
    const archived = index < ARCHIVED_COUNT
    const cwd = cwds[index % cwds.length]
    const id = `session-${String(index).padStart(8, '0')}-1111-4111-8111-${String(index).padStart(12, '0')}`
    const dir = join(root, projectKey(cwd), encodeSegment(id))
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'session.v4.jsonl.zstd')
    const { text, title } = buildLog(id, cwd, targetBytes(index, archived))
    await writeFile(path, text)
    sessions.push({ id, cwd, path, title, archived, createdAt: 1_700_000_000_000 + index * 1000 })
  }
  if (REUSE !== undefined) await writeFile(manifest, JSON.stringify({ sessions }))
  return { root, sessions }
}

/** Read one artifact header line without buffering the whole log. */
async function readHeaderLine(path) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const newline = text.indexOf('\n')
    const line = newline === -1 ? text : text.slice(0, newline)
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  } finally {
    await handle.close()
  }
}

/**
 * Build the host double and the plugin instance under test.
 * @param {{ root: string, sessions: object[] }} corpus - Generated corpus.
 * @returns {object} Harness with the route, counters and timing buckets.
 */
function makeHost(corpus) {
  const { root, sessions } = corpus
  const byId = new Map(sessions.map(session => [session.id, session]))
  const archived = sessions.filter(session => session.archived).map(session => session.id)

  const counters = { list: 0, listSessions: 0, titles: 0, stat: 0, locate: 0 }
  const buckets = { list: 0, listSessions: 0, titles: 0, stat: 0 }

  /**
   * One full persistence scan: project directories, encoded session
   * directories, header line and stat for every artifact.
   * @returns {Promise<object[]>} Snapshots in directory order.
   */
  async function listSnapshots() {
    const started = performance.now()
    counters.list += 1
    const projects = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory())
    const artifacts = []
    for (const project of projects) {
      const projectPath = join(root, project.name)
      const sessionDirs = (await readdir(projectPath, { withFileTypes: true })).filter(entry => entry.isDirectory())
      for (const sessionDir of sessionDirs) {
        const dir = join(projectPath, sessionDir.name)
        const files = (await readdir(dir, { withFileTypes: true }))
          .filter(entry => entry.isFile() && /\.jsonl(\.zstd)?$/.test(entry.name))
        for (const file of files) artifacts.push(join(dir, file.name))
      }
    }
    // DSH reads each artifact's header and stats it (`listArtifacts` +
    // `list()`), bounded by its list concurrency.
    const snapshots = await mapLimit(artifacts, LIST_CONCURRENCY, async path => {
      const header = await readHeaderLine(path)
      if (header === undefined) return undefined
      const info = await stat(path)
      return {
        header,
        revision: String(info.mtimeMs),
        sizeBytes: info.size,
        location: { kind: 'jsonl', path },
      }
    })
    buckets.list += performance.now() - started
    return snapshots.filter(snapshot => snapshot !== undefined)
  }

  const workspaces = cwds.map((cwd, index) => ({
    id: `workspace-${index}`,
    title: `project-${index}`,
    path: cwd,
    sessionIds: sessions.filter(session => session.cwd === cwd).map(session => session.id),
  }))

  const persistence = {
    async list() {
      return listSnapshots()
    },
    async stat(id) {
      counters.stat += 1
      const session = byId.get(id)
      if (session === undefined) return undefined
      const started = performance.now()
      try {
        const info = await stat(session.path)
        return {
          header: { version: 4, id, createdAt: session.createdAt, cwd: session.cwd, isSeeded: false },
          revision: String(info.mtimeMs),
          sizeBytes: info.size,
          location: { kind: 'jsonl', path: session.path },
        }
      } catch {
        return undefined
      } finally {
        buckets.stat += performance.now() - started
      }
    },
    locate(meta) {
      counters.locate += 1
      const session = byId.get(meta?.id)
      return { kind: 'jsonl', path: session?.path ?? join(root, 'missing', encodeSegment(String(meta?.id))) }
    },
  }

  const sessionQuery = {
    async listSessions() {
      const started = performance.now()
      counters.listSessions += 1
      const snapshots = await listSnapshots()
      const records = snapshots.map(snapshot => ({
        header: structuredClone(snapshot.header),
        live: false,
        persisted: true,
      }))
      records.sort((left, right) => right.header.createdAt - left.header.createdAt)
      buckets.listSessions += performance.now() - started
      return records
    },
    async readTitleSnapshots(ids) {
      const started = performance.now()
      counters.titles += 1
      // `projectMany` lists the corpus, then inspects each persisted id in full.
      const snapshots = await listSnapshots()
      const snapshotById = new Map(snapshots.map(snapshot => [snapshot.header.id, snapshot]))
      const unique = [...new Set(ids.map(String))]
      const results = await mapLimit(unique, INSPECT_CONCURRENCY, async id => {
        const snapshot = snapshotById.get(id)
        if (snapshot === undefined) return { sessionId: id, status: 'rejected', reason: new Error('not found') }
        // `readColdSessionLog` opens the log and reads every event.
        const text = await readFile(snapshot.location.path, 'utf8')
        const lines = text.split('\n')
        let header
        let title
        for (const line of lines) {
          if (line.length === 0) continue
          let parsed
          try {
            parsed = JSON.parse(line)
          } catch {
            continue
          }
          if (header === undefined && parsed.id !== undefined) header = parsed
          if (title === undefined && parsed.type === 'user/message') {
            const textValue = parsed.data?.content?.find(part => part?.type === 'text')?.text
            if (typeof textValue === 'string' && textValue.trim().length > 0) {
              title = { title: textValue.trim().split(' please ')[0], source: 'first-prompt' }
            }
          }
        }
        return {
          sessionId: id,
          status: 'fulfilled',
          value: { session: header, ...(title === undefined ? {} : { title }) },
        }
      })
      buckets.titles += performance.now() - started
      return results
    },
  }

  const cleanups = []
  const ctx = {
    logger: { warn() {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    on() {
      return () => {}
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route.fetch)
          return () => routes.delete(route.path)
        },
      },
    },
    get() {
      return undefined
    },
    workspaceRegistry: {
      list() {
        return workspaces
      },
      get archivedSessionIds() {
        return [...archived]
      },
      get pinnedSessionIds() {
        return []
      },
    },
    workspaceController: {
      async *follow() {
        yield { type: 'baseline', value: { items: [], archivedSessionIds: [...archived], pinnedSessionIds: [] } }
      },
    },
    sessionQuery,
    sessionPersistence: persistence,
    waterfall() {
      return []
    },
  }

  const routes = new Map()
  apply(ctx, {})
  return {
    routes,
    counters,
    buckets,
    snapshotsOf() {
      return Object.fromEntries(Object.entries(buckets).map(([key, value]) => [key, Number(value.toFixed(3))]))
    },
    counts() {
      return { ...counters }
    },
  }
}

function makeRequest() {
  return new Request(`http://127.0.0.1:55740${ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dk-archive-manager': '1' },
    body: '{}',
  })
}

function reset(host) {
  for (const key of Object.keys(host.counters)) host.counters[key] = 0
  for (const key of Object.keys(host.buckets)) host.buckets[key] = 0
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

async function main() {
  await mkdir(SANDBOX, { recursive: true })
  const corpus = await buildCorpus()
  const sizes = await Promise.all(corpus.sessions.map(session => stat(session.path)))
  const totalBytes = sizes.reduce((sum, info) => sum + info.size, 0)
  const archivedBytes = corpus.sessions.reduce(
    (sum, session, index) => sum + (session.archived ? sizes[index].size : 0),
    0,
  )

  const host = makeHost(corpus)
  const route = host.routes.get(ROUTE)
  if (typeof route !== 'function') throw new Error(`route ${ROUTE} not registered`)

  // Cold run: the request path a user's first open of the archive center takes.
  reset(host)
  const coldStart = performance.now()
  const coldResponse = await route(makeRequest())
  const coldMs = performance.now() - coldStart
  const coldBody = await coldResponse.json()
  const coldShape = host.counts()

  const samples = []
  const shapes = []
  for (let run = 0; run < RUNS; run += 1) {
    reset(host)
    const started = performance.now()
    const response = await route(makeRequest())
    const elapsed = performance.now() - started
    const body = await response.json()
    if (body.ok !== true) throw new Error(`list failed: ${JSON.stringify(body)}`)
    if (body.items.length !== ARCHIVED_COUNT) {
      throw new Error(`expected ${ARCHIVED_COUNT} archived rows, saw ${body.items.length}`)
    }
    samples.push(elapsed)
    shapes.push(host.counts())
  }
  const body = coldBody
  const titles = body.items.filter(item => typeof item.title === 'string').length
  const sized = body.items.filter(item => Number.isFinite(item.sizeBytes)).length

  console.log('dk-dsh-archive-manager / list benchmark')
  console.log(`  corpus: ${SESSION_COUNT} sessions across ${PROJECT_COUNT} workspaces, ${ARCHIVED_COUNT} archived`)
  console.log(`  cache: ${corpus.reused === true ? 'warm from disk (previous process)' : 'empty at process start'}`)
  console.log(`  bytes: ${(totalBytes / 1024 / 1024).toFixed(1)} MB total, ${(archivedBytes / 1024 / 1024).toFixed(1)} MB archived (mix: ${MIX})`)
  console.log(`  response: ${body.items.length} rows, ${titles} titled, ${sized} sized`)
  console.log(`  cold first run: ${coldMs.toFixed(1)} ms`)
  console.log(`  median of ${RUNS} warm runs: ${median(samples).toFixed(1)} ms`)
  console.log(`  warm runs (ms): ${samples.map(value => value.toFixed(1)).join(', ')}`)
  console.log(`  host calls (per run): ${JSON.stringify(shapes[shapes.length - 1])}`)
  console.log(`  cold host calls: ${JSON.stringify(coldShape)}`)
  if (PROFILE) {
    console.log(`  phase profile (last warm run, ms): ${JSON.stringify(host.snapshotsOf())}`)
    console.log('  note: listSessions/titles both contain a full scan; titles also read every log')
  }

  // Machine-readable summary for a before/after comparison.
  console.log(`  RESULT ${JSON.stringify({
    sessions: SESSION_COUNT,
    archived: ARCHIVED_COUNT,
    coldMs: Number(coldMs.toFixed(1)),
    medianMs: Number(median(samples).toFixed(1)),
    calls: shapes[shapes.length - 1],
    phases: host.snapshotsOf(),
  })}`)

  if (REUSE !== undefined) console.log(`  sandbox reused: ${SANDBOX}`)
  else if (KEEP) console.log(`  sandbox kept: ${SANDBOX}`)
  else await rm(SANDBOX, { recursive: true, force: true })
}

await main()
