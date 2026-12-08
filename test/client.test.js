import assert from 'node:assert/strict'
import test from 'node:test'

import { summarizeList } from '../src/model.js'

// client.js is a plain browser bundle: it registers a module factory on
// window.__ModuleLoader__ and has no Node entry point. Capture the factory so
// the pure view helpers it exposes can be exercised without a DSH runtime.
let registration
globalThis.window = {
  __ModuleLoader__: {
    load(value) { registration = value },
  },
}
await import('../client.js')

const React = {
  createElement() {},
  Fragment: Symbol('Fragment'),
}
const plugin = registration.factory(name => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})
const { summarizeItems, reconcileRestoredItems, reconcileRestoredBatch } = plugin.__test

const rows = [
  { sessionId: 'a', sizeBytes: 1024, archivedAt: 2000 },
  { sessionId: 'b', archivedAt: undefined },
  { sessionId: 'c', sizeBytes: 2048, archivedAt: 1000 },
]

test('client summary mirrors the Host summarizeList', () => {
  assert.deepEqual(summarizeItems(rows), summarizeList(rows))
  assert.deepEqual(summarizeItems([]), summarizeList([]))
})

test('reconcileRestoredItems drops restored rows immediately', () => {
  const result = reconcileRestoredItems(rows, ['a', 'c'])
  assert.deepEqual(result.items.map(item => item.sessionId), ['b'])
  assert.deepEqual(result.summary, {
    count: 1,
    totalSize: 0,
    knownSizeCount: 0,
    unknownSizeCount: 1,
    unknownArchivedAtCount: 1,
    earliestArchivedAt: null,
    latestArchivedAt: null,
  })
  // The rows the panel rendered are never mutated.
  assert.deepEqual(rows.map(item => item.sessionId), ['a', 'b', 'c'])
})

test('reconcileRestoredItems returns null when nothing on the page was restored', () => {
  assert.equal(reconcileRestoredItems(rows, []), null)
  assert.equal(reconcileRestoredItems(rows, ['missing']), null)
  assert.equal(reconcileRestoredItems([], ['a']), null)
})

test('reconcileRestoredBatch marks restored candidates open without mutation', () => {
  const batch = [
    { sessionId: 'a', archived: true },
    { sessionId: 'b', archived: false },
    { sessionId: 'c', archived: true },
  ]
  const flipped = reconcileRestoredBatch(batch, ['a', 'missing'])
  assert.deepEqual(flipped, [
    { sessionId: 'a', archived: false },
    { sessionId: 'b', archived: false },
    { sessionId: 'c', archived: true },
  ])
  assert.equal(batch[0].archived, true)
  assert.equal(reconcileRestoredBatch(batch, ['b']), null)
  assert.equal(reconcileRestoredBatch(batch, ['missing']), null)
  assert.equal(reconcileRestoredBatch(null, ['a']), null)
})
