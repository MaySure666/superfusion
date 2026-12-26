import test from 'node:test'
import assert from 'node:assert/strict'
import { PANEL_ACTION_IDS, buildPanelView, buildSnapshot } from '../lib/view.js'

function bindings(value, out = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) bindings(item, out)
  } else if (value && typeof value === 'object') {
    if (typeof value.$ === 'string' && value.$.startsWith('data.')) out.add(value.$.slice(5))
    for (const child of Object.values(value)) bindings(child, out)
  }
  return out
}

function controlIds(value, out = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) controlIds(item, out)
  } else if (value && typeof value === 'object') {
    if ((value.type === 'options' || value.type === 'select') && typeof value.id === 'string') out.add(value.id)
    for (const child of Object.values(value)) controlIds(child, out)
  }
  return out
}

function actionIds(value, out = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) actionIds(item, out)
  } else if (value && typeof value === 'object') {
    if (typeof value.action === 'string') out.add(value.action)
    else if (value.action && typeof value.action === 'object' && typeof value.action.id === 'string') out.add(value.action.id)
    if (typeof value.submit === 'string') out.add(value.submit)
    for (const child of Object.values(value)) actionIds(child, out)
  }
  return out
}

function baseState(overrides = {}) {
  return {
    version: 2,
    settings: {
      lead: { provider: 'p', model: 'm' },
      worker: { provider: 'q', model: 'n' },
      maxRework: 2,
      activeMemberId: 'm-main',
      guideEnabled: true,
    },
    members: [{ id: 'm-main', name: '总控', role: '统筹', builtin: true }],
    schedulesPaused: false,
    schedules: [],
    tasks: [],
    ui: {
      selectedTaskId: null, selectedScheduleId: null, pendingDeleteScheduleId: null,
      selectedMemberId: null, expandedProvider: '', assignTarget: 'lead',
    },
    events: [],
    ...overrides,
  }
}

test('view is v2 with four tabs and every binding has a snapshot field', () => {
  const view = buildPanelView()
  assert.equal(view.v, 2)
  assert.equal(view.type, 'stack')
  assert.deepEqual(view.children[1].items.map(item => item.label), ['任务', '成员', '定时', '设置'])
  const snapshot = buildSnapshot({
    state: baseState({ settings: { lead: null, worker: null, maxRework: 2 } }),
    cwd: '/root/workspace',
    models: [],
    engineReady: true,
  })
  for (const field of bindings(view)) {
    assert.ok(Object.hasOwn(snapshot, field), `missing snapshot field ${field}`)
  }
  assert.equal(snapshot.statusTone, 'warn')
  assert.match(snapshot.statusLine, /先选择/)
})

test('rich state produces actionable lists, details, and schedule controls', () => {
  const state = baseState({
    tasks: [
      {
        id: 't1',
        title: '待批准任务',
        text: '检查项目',
        source: { kind: 'schedule', scheduleId: 's1', scheduleName: '巡检' },
        status: 'needs_approval',
        stage: 'approval',
        brief: '先看再决定',
        reason: '没有明显问题',
        workspace: '/root/workspace',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 't2',
        title: '等人任务',
        text: '改代码',
        source: { kind: 'manual' },
        status: 'needs_human',
        stage: 'review',
        question: '要不要改接口？',
        brief: '改接口',
        workerReport: '报告正文',
        workerEvidence: [{ name: 'bash', isError: false, text: 'ok' }],
        workerSessionId: 'superfusion-t2-abc',
        review: { decision: 'needs_human', question: '要不要改接口？' },
        reviewDecision: 'needs_human',
        workspace: '/root/workspace',
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 't3',
        title: '运行任务',
        text: '做点事',
        source: { kind: 'manual' },
        status: 'running',
        stage: 'worker',
        waitingApproval: true,
        brief: '执行',
        workerSessionId: 'superfusion-t3-def',
        workspace: '/root/workspace',
        createdAt: 3,
        updatedAt: 3,
      },
      {
        id: 't4',
        title: '完成任务',
        text: '做完了',
        source: { kind: 'manual' },
        status: 'done',
        outcome: 'completed',
        resultSummary: '完成结果',
        workspace: '/root/workspace',
        createdAt: 4,
        updatedAt: 4,
      },
      {
        id: 't5',
        title: '失败任务',
        text: '失败',
        source: { kind: 'manual' },
        status: 'failed',
        stage: 'eval',
        error: '没有完成：网络错误',
        workspace: '/root/workspace',
        createdAt: 5,
        updatedAt: 5,
      },
      {
        id: 't6',
        title: '中断任务',
        text: '中断',
        source: { kind: 'manual' },
        status: 'interrupted',
        stage: 'worker',
        workerSessionId: 'superfusion-t6-ghi',
        workspace: '/root/workspace',
        createdAt: 6,
        updatedAt: 6,
      },
    ],
    schedules: [
      {
        id: 's1', name: '巡检', prompt: '检查项目', intervalMinutes: 60, mode: 'record',
        workspace: '/root/workspace', enabled: true, nextRunAt: 9_999_999,
      },
      {
        id: 's2', name: '夜间整理', prompt: '整理', intervalMinutes: 1440, mode: 'execute',
        workspace: '/root/workspace', enabled: false, nextRunAt: 9_999_999,
      },
    ],
    ui: { selectedTaskId: 't2', selectedScheduleId: 's1', pendingDeleteScheduleId: null },
  })
  const models = [
    { label: 'Provider P · Model M', value: 'p::m' },
    { label: 'Provider Q · Model N', value: 'q::n' },
  ]
  const snapshot = buildSnapshot({ state, cwd: '/root/workspace', models, engineReady: true, now: 1_000 })
  assert.match(snapshot.needsYouTitle, /4/)
  assert.deepEqual(snapshot.needsYouItems.map(item => item.action.args.taskId), ['t1', 't2', 't6', 't5'])
  assert.equal(snapshot.activeItems[0].action.args.taskId, 't3')
  assert.equal(snapshot.recentItems[0].action.args.taskId, 't4')
  assert.equal(snapshot.detailTitle, '等人任务')
  assert.equal(snapshot.detailTone, 'warn')
  assert.deepEqual(snapshot.detailSteps.map(step => step.label), ['Lead 研判', '开工前确认', 'Sidekick 执行', 'Lead 审查'])
  const detailActions = new Set(snapshot.detailActions.map(item => item.action.id))
  assert.ok(detailActions.has('acceptResult'))
  assert.ok(detailActions.has('copySession'))
  assert.deepEqual(snapshot.noteModeOptions.map(item => item.value), ['review', 'rework'])
  assert.equal(snapshot.scheduleDetailTitle, '巡检')
  const scheduleActions = new Set(snapshot.scheduleDetailActions.map(item => item.action.id))
  assert.ok(scheduleActions.has('toggleSchedule'))
  assert.ok(scheduleActions.has('runScheduleNow'))
  assert.ok(scheduleActions.has('requestDeleteSchedule'))

  for (const id of actionIds(snapshot)) {
    assert.ok(PANEL_ACTION_IDS.includes(id), `snapshot action ${id} is not registered`)
  }
})

test('every static view action is in the published action set', () => {
  const view = buildPanelView()
  for (const id of actionIds(view)) {
    assert.ok(PANEL_ACTION_IDS.includes(id), `view action ${id} is not registered`)
  }
})

test('snapshot stays under the 32 KiB panel data budget with long text and many tasks', () => {
  const tasks = Array.from({ length: 30 }, (_, i) => ({
    id: `t${i}`,
    title: `任务 ${i} ${'标题'.repeat(40)}`,
    text: '原始需求'.repeat(1000),
    source: { kind: 'manual' },
    status: i % 3 === 0 ? 'needs_human' : i % 3 === 1 ? 'running' : 'done',
    stage: 'review',
    question: '问题'.repeat(500),
    brief: '简报'.repeat(2000),
    workerReport: '报告'.repeat(3000),
    workerEvidence: Array.from({ length: 12 }, () => ({ name: 'bash', isError: false, text: '证'.repeat(500) })),
    resultSummary: '结果'.repeat(3000),
    review: { decision: 'accept', summary: '审查'.repeat(1000) },
    workspace: '/root/workspace',
    createdAt: i,
    updatedAt: i,
  }))
  const state = baseState({ tasks })
  const snapshot = buildSnapshot({
    state,
    cwd: '/root/workspace',
    models: Array.from({ length: 24 }, (_, i) => ({ label: `线路 ${i} ${'名字'.repeat(20)}`, value: `p${i}::m${i}` })),
    engineReady: true,
    now: 1,
  })
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 32 * 1024)
  assert.ok(snapshot.needsYouItems.length <= 8)
  assert.ok(snapshot.activeItems.length <= 8)
  assert.ok(snapshot.recentItems.length <= 5)
  assert.ok(snapshot.detailTitle)
  assert.ok(snapshot.statusLine)
})

test('member, channel, guide and import/export bindings are actionable', () => {
  const view = buildPanelView()
  const state = baseState({
    members: [
      { id: 'm-main', name: '总控', role: '统筹', builtin: true, lead: { provider: 'p', model: 'm' }, worker: { provider: 'q', model: 'n' } },
      { id: 'm-qa', name: '测试员', role: '验证', maxRework: 1 },
    ],
    tasks: [{
      id: 't1', title: '回归', text: '跑测试', memberId: 'm-qa', status: 'guiding',
      guideStatus: 'pending', guideDone: false,
      thread: [{ at: 1, from: '总控', to: '测试员', text: '指派' }],
      createdAt: 1, updatedAt: 1,
    }],
    schedules: [{ id: 's1', name: '巡检', intervalMinutes: 30, mode: 'record', enabled: true, nextRunAt: 10 }],
    ui: { selectedTaskId: 't1', selectedMemberId: 'm-main', selectedScheduleId: 's1', expandedProvider: 'p', assignTarget: 'worker' },
  })
  const channels = [
    { provider: 'p', name: 'Provider P', count: 2, models: [{ label: 'P · M', value: 'p::m' }, { label: 'P · M2', value: 'p::m2' }] },
    { provider: 'q', name: 'Provider Q', count: 1, models: [{ label: 'Q · N', value: 'q::n' }] },
  ]
  const models = channels.flatMap(channel => channel.models)
  const snapshot = buildSnapshot({ state, cwd: '/work', models, channels, engineReady: true, now: 1 })
  assert.equal(snapshot.memberItems.length, 2)
  assert.equal(snapshot.memberDetailTitle, '总控')
  assert.ok(snapshot.memberDetailActions.some(item => item.action.id === 'assignTaskMember'))
  const otherMemberView = buildSnapshot({
    state: { ...state, ui: { ...state.ui, selectedMemberId: 'm-qa' } },
    cwd: '/work', models, channels, engineReady: true, now: 1,
  })
  const otherActions = new Set(otherMemberView.memberDetailActions.map(item => item.action.id))
  assert.ok(otherActions.has('setActiveMember'))
  assert.ok(otherActions.has('removeMember'))
  assert.equal(snapshot.channelItems.length, 2)
  assert.equal(snapshot.channelItems[0].trailing, '展开中')
  assert.equal(snapshot.channelModelItems.length, 2)
  assert.equal(snapshot.channelModelItems[0].action.id, 'pickMemberModel')
  assert.equal(snapshot.assignTarget, 'worker')
  assert.equal(snapshot.guideEnabled, 'on')
  assert.equal(snapshot.detailStatus, '等待开工前提问')
  assert.match(snapshot.detailThread, /指派/)
  assert.equal(snapshot.taskMemberChoice, 'm-main')
  assert.equal(snapshot.scheduleMemberChoice, 'm-main')

  const actions = new Set([...actionIds(view), ...controlIds(view)])
  for (const list of [
    snapshot.channelItems, snapshot.channelModelItems, snapshot.memberItems,
    snapshot.memberDetailActions, snapshot.scheduleDetailActions, snapshot.detailActions,
    otherMemberView.memberDetailActions,
  ]) {
    for (const id of actionIds(list)) actions.add(id)
  }
  for (const id of [
    'toggleChannel', 'assignTarget', 'pickMemberModel', 'setActiveMember',
    'addMember', 'editMember', 'removeMember', 'handoffToMember', 'assignTaskMember',
    'pickTaskMember', 'pickScheduleMember', 'assignScheduleMember', 'setGuideEnabled',
    'exportState', 'importState',
  ]) {
    assert.ok(actions.has(id), `view or snapshot missing action ${id}`)
    assert.ok(PANEL_ACTION_IDS.includes(id), `action registry missing ${id}`)
  }
})

test('legacy v1 state without members renders safely', () => {
  const state = {
    version: 1,
    settings: { lead: { provider: 'p', model: 'm' }, worker: { provider: 'q', model: 'n' }, maxRework: 2 },
    schedulesPaused: false,
    schedules: [{ id: 's1', name: '巡检', intervalMinutes: 30, mode: 'record', enabled: true, nextRunAt: 10 }],
    tasks: [],
    ui: { selectedScheduleId: 's1' },
    events: [],
  }
  const snapshot = buildSnapshot({ state, cwd: '/work', models: [], engineReady: true })
  assert.equal(snapshot.scheduleDetailTitle, '巡检')
  assert.equal(snapshot.memberItems.length, 0)
  assert.equal(snapshot.memberDetailTitle, '未选择成员')
})
