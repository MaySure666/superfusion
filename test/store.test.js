import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StateStore, normalizeState } from '../lib/store.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'superfusion-store-'))
}

test('normalizeState fills nested defaults and clamps rework count', () => {
  const state = normalizeState({
    settings: { lead: { provider: 'p', model: 'm' }, maxRework: 99 },
    schedulesPaused: true,
  })
  assert.equal(state.version, 2)
  assert.equal(state.members.length, 1)
  assert.equal(state.members[0].id, 'm-main')
  assert.deepEqual(state.settings.lead, { provider: 'p', model: 'm' })
  assert.equal(state.settings.worker, null)
  assert.equal(state.settings.maxRework, 3)
  assert.equal(state.schedulesPaused, true)
  assert.deepEqual(state.schedules, [])
  assert.deepEqual(state.tasks, [])
  assert.equal(state.ui.selectedTaskId, null)
  assert.equal(state.ui.pendingDeleteScheduleId, null)
})

test('save writes mode 0600 and reload round-trips', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'nested', 'state.json')
    const store = new StateStore(file)
    store.load()
    const state = store.update(current => {
      current.settings.lead = { provider: 'p', model: 'm' }
      current.tasks.push({ id: 't1', status: 'queued' })
    })
    assert.equal(state.tasks.length, 1)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks[0].id, 't1')

    const again = new StateStore(file)
    again.load()
    assert.deepEqual(again.state, JSON.parse(readFileSync(file, 'utf8')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('update prunes tasks and events', () => {
  const dir = tempDir()
  try {
    const store = new StateStore(join(dir, 'state.json'))
    store.load()
    store.update(current => {
      for (let i = 0; i < 35; i += 1) current.tasks.push({ id: `t${i}` })
      for (let i = 0; i < 105; i += 1) current.events.push({ at: i, kind: 'x' })
    })
    assert.equal(store.state.tasks.length, 30)
    assert.equal(store.state.tasks[0].id, 't5')
    assert.equal(store.state.events.length, 100)
    assert.equal(store.state.events[0].at, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('load backs up a corrupt file and starts clean', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'state.json')
    writeFileSync(file, '{not json', 'utf8')
    const store = new StateStore(file)
    store.load()
    assert.equal(store.state.version, 2)
    assert.equal(store.state.tasks.length, 0)
    const backups = readdirSync(dir).filter(name => name.startsWith('state.json.bad-'))
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), '{not json')
    assert.equal(store.loadError?.includes('状态文件损坏'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
