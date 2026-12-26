import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activeMember, appendThread, createMember, deleteMember, memberOf,
  memberStats, routesOf, threadEntry, updateMember,
} from '../lib/members.js'
import { exportPayload, normalizeState, parseImport, StateStore } from '../lib/store.js'

function baseState() {
  return normalizeState({
    settings: {
      lead: { provider: 'p', model: 'm' },
      worker: { provider: 'q', model: 'n' },
      maxRework: 2,
    },
  })
}

test('routesOf falls back to global settings and clamps member rework', () => {
  const state = baseState()
  state.members.push({
    id: 'm-qa', name: '测试员', role: '回归',
    lead: { provider: 'p2', model: 'm2' },
    maxRework: '',
    builtin: false,
  })
  const routes = routesOf(state, state.members[1])
  assert.deepEqual(routes.lead, { provider: 'p2', model: 'm2' })
  assert.deepEqual(routes.worker, { provider: 'q', model: 'n' })
  assert.equal(routes.maxRework, 2)
  assert.equal(routesOf(state, { maxRework: 99 }).maxRework, 3)
  assert.equal(routesOf(state, { maxRework: 0 }).maxRework, 1)
})

test('member CRUD validates names, uniqueness and keeps the builtin member', () => {
  let seq = 0
  const idFactory = () => `m-${++seq}`
  const state = baseState()
  assert.equal(createMember(state, { name: '  ' }, idFactory, 1).ok, false)
  assert.equal(createMember(state, { name: 'x'.repeat(41) }, idFactory, 1).ok, false)
  const added = createMember(state, { name: '测试员', role: '回归' }, idFactory, 10)
  assert.equal(added.ok, true)
  assert.equal(added.member.builtin, false)
  assert.deepEqual(added.member.lead, { provider: 'p', model: 'm' })
  state.members.push(added.member)

  const edited = updateMember(state, added.member.id, {
    name: '验收员', role: '验收', maxRework: 1, systemHint: '只做验证',
  }, 20, () => true)
  assert.equal(edited.ok, true)
  assert.equal(edited.member.name, '验收员')
  assert.equal(edited.member.maxRework, 1)
  assert.equal(updateMember(state, 'm-main', { name: '' }, 20, () => true).ok, false)
  assert.equal(deleteMember({ members: [state.members[0]] }, 'm-main').ok, false)
  assert.equal(deleteMember(state, added.member.id).ok, true)
})

test('activeMember, memberStats and thread helpers track collaboration', () => {
  const state = baseState()
  const qa = createMember(state, { name: '测试员' }, () => 'm-qa', 1).member
  state.members.push(qa)
  state.settings.activeMemberId = 'm-qa'
  assert.equal(activeMember(state).id, 'm-qa')
  assert.equal(memberOf(state, 'm-main').name, '总控')

  state.tasks.push({ id: 't1', memberId: 'm-qa', status: 'guiding' })
  state.tasks.push({ id: 't2', memberId: 'm-qa', status: 'needs_approval' })
  state.schedules.push({ id: 's1', memberId: 'm-qa' })
  const stats = memberStats(state, 'm-qa')
  assert.deepEqual(stats, { total: 2, active: 1, needs: 1, schedules: 1 })

  const task = { thread: [] }
  task.thread = appendThread(task, threadEntry({ at: 1, from: '总控', to: '测试员', text: '交接' }))
  assert.equal(task.thread[0].text, '交接')
})

test('exportPayload and parseImport round-trip v2 state and reject invalid files', () => {
  const state = baseState()
  state.members.push(createMember(state, { name: '测试员' }, () => 'm-qa', 1).member)
  state.tasks.push({ id: 't1', memberId: 'm-qa', status: 'done', thread: [] })
  const payload = exportPayload(state)
  assert.equal(payload.format, 'superfusion-state')
  assert.equal(payload.schema, 2)
  assert.equal(JSON.stringify(payload).includes('apiKey'), false)
  const restored = parseImport(JSON.stringify(payload))
  assert.equal(restored.version, 2)
  assert.equal(restored.members.length, 2)
  assert.equal(restored.tasks[0].memberId, 'm-qa')

  const legacy = parseImport(JSON.stringify({
    version: 1,
    settings: { lead: { provider: 'p', model: 'm' }, maxRework: 1 },
    tasks: [{ id: 'old', status: 'done' }],
  }))
  assert.equal(legacy.version, 2)
  assert.equal(legacy.settings.maxRework, 1)
  assert.equal(legacy.tasks[0].memberName, '总控')

  assert.throws(() => parseImport(''), /先填写/)
  assert.throws(() => parseImport('{bad'), /合法的 JSON/)
  assert.throws(() => parseImport('{"format":"other","state":{}}'), /备份文件/)
  assert.throws(() => parseImport('{"format":"superfusion-state","schema":99,"state":{}}'), /版本/)
})

test('StateStore.importFromText backs up the current state before replacing it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'superfusion-import-'))
  try {
    const file = join(dir, 'state.json')
    const store = new StateStore(file)
    store.load()
    store.update(current => {
      current.settings.lead = { provider: 'p', model: 'm' }
      current.tasks.push({ id: 'original', status: 'done' })
    })
    const exported = store.exportToFile()
    store.update(current => {
      current.tasks.push({ id: 'later', status: 'done' })
    })
    const result = store.importFromText(readFileSync(exported, 'utf8'))
    assert.ok(result.backup)
    assert.equal(store.state.tasks.length, 1)
    assert.equal(store.state.tasks[0].id, 'original')
    assert.equal(JSON.parse(readFileSync(result.backup, 'utf8')).tasks.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
