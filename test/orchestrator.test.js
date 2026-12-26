import test from 'node:test'
import assert from 'node:assert/strict'
import { acceptEval, acceptReview, setup, waitFor } from './helpers.js'

test('manual answer completes without creating a worker', async () => {
  const env = setup({ responses: [{ decision: 'answer', answer: '答案是 42' }] })
  try {
    const result = env.orchestrator.enqueueManual({ text: '问题？', workspace: '/root/workspace' })
    assert.equal(result.ok, true)
    await env.orchestrator.waitIdle()
    const task = env.store.state.tasks[0]
    assert.equal(task.status, 'done')
    assert.equal(task.outcome, 'answered')
    assert.equal(task.resultSummary, '答案是 42')
    assert.equal(env.sessions.created.length, 0)
    assert.equal(env.llm.calls.length, 1)
  } finally {
    env.cleanup()
  }
})

test('manual accept runs a worker, collects its report, and completes on review', async () => {
  const env = setup({ responses: [acceptEval, acceptReview], worker: { reports: ['报告：完成'] } })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    const task = env.store.state.tasks[0]
    assert.equal(task.status, 'done')
    assert.equal(task.outcome, 'completed')
    assert.equal(task.resultSummary, '都做完了')
    assert.equal(task.workerReport, '报告：完成')
    assert.equal(env.sessions.created.length, 1)
    const worker = env.sessions.created[0].worker
    assert.equal(worker.sent.length, 1)
    assert.deepEqual(worker.selected, [{ provider: 'side', model: 'cheap' }])
    assert.equal(env.llm.calls.length, 2)
    const reviewPrompt = env.llm.calls[1].messages[0].content[0].text
    assert.match(reviewPrompt, /报告：完成/)
    assert.match(reviewPrompt, /bash/)
  } finally {
    env.cleanup()
  }
})

test('rework reuses the same worker session and then accepts', async () => {
  const env = setup({
    responses: [acceptEval, { decision: 'rework', feedback: '补测试' }, acceptReview],
    worker: { reports: ['第一次报告', '第二次报告'] },
  })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    const task = env.store.state.tasks[0]
    assert.equal(task.status, 'done')
    assert.equal(task.reworkCount, 1)
    assert.equal(env.sessions.created.length, 1)
    const worker = env.sessions.created[0].worker
    assert.equal(worker.sent.length, 2)
    assert.match(worker.sent[1].content[0].text, /补测试/)
    assert.match(env.llm.calls[1].messages[0].content[0].text, /第一次报告/)
    assert.match(env.llm.calls[2].messages[0].content[0].text, /第二次报告/)
  } finally {
    env.cleanup()
  }
})

test('automatic rework stops at the configured limit and asks the person', async () => {
  const env = setup({
    maxRework: 1,
    responses: [
      acceptEval,
      { decision: 'rework', feedback: '还要改' },
      { decision: 'rework', feedback: '最后一次' },
    ],
    worker: { reports: ['报告1', '报告2'] },
  })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    const task = env.store.state.tasks[0]
    assert.equal(task.status, 'needs_human')
    assert.equal(task.stage, 'review')
    assert.equal(task.reworkCount, 1)
    assert.match(task.question, /最后一次/)
    assert.equal(env.sessions.created[0].worker.sent.length, 2)
  } finally {
    env.cleanup()
  }
})

test('record schedule accept becomes needs_approval and approve runs the worker', async () => {
  const env = setup({
    responses: [acceptEval, acceptReview],
    state: state => {
      state.schedules.push({
        id: 's1',
        name: '巡检',
        prompt: '检查项目',
        intervalMinutes: 5,
        mode: 'record',
        workspace: '/root/workspace',
        enabled: true,
        nextRunAt: 0,
        lastRunAt: 0,
        lastTaskId: null,
      })
    },
  })
  try {
    env.orchestrator.tickSchedules()
    await env.orchestrator.waitIdle()
    const task = env.store.state.tasks[0]
    assert.equal(task.status, 'needs_approval')
    assert.equal(env.sessions.created.length, 0)
    assert.equal(env.llm.calls.length, 1)
    assert.ok(env.store.state.schedules[0].nextRunAt > env.clock.value)

    env.orchestrator.approve(task.id)
    await env.orchestrator.waitIdle()
    const approved = env.store.state.tasks[0]
    assert.equal(approved.status, 'done')
    assert.equal(approved.outcome, 'completed')
    assert.equal(env.sessions.created.length, 1)
    assert.equal(env.llm.calls.length, 2)
  } finally {
    env.cleanup()
  }
})

test('review parse failure becomes needs_human and a second review can pass', async () => {
  const env = setup({ responses: [acceptEval, 'not json', acceptReview], worker: { reports: ['报告'] } })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    let task = env.store.state.tasks[0]
    assert.equal(task.status, 'needs_human')
    assert.equal(task.stage, 'review')
    assert.equal(env.llm.calls.length, 2)

    env.orchestrator.submitHumanNote(task.id, 'review', '再看一次')
    await env.orchestrator.waitIdle()
    task = env.store.state.tasks[0]
    assert.equal(task.status, 'done')
    assert.equal(task.outcome, 'completed')
    assert.match(env.llm.calls[2].messages[0].content[0].text, /再看一次/)
  } finally {
    env.cleanup()
  }
})

test('acceptResult marks the task as accepted by the person, not verified', async () => {
  const env = setup({ responses: [acceptEval, 'not json'], worker: { reports: ['报告'] } })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    const task = env.store.state.tasks[0]
    assert.equal(task.status, 'needs_human')
    env.orchestrator.acceptResult(task.id)
    const accepted = env.store.state.tasks[0]
    assert.equal(accepted.status, 'done')
    assert.equal(accepted.outcome, 'user_accepted')
    assert.equal(accepted.verified, false)
    assert.match(accepted.resultSummary, /报告/)
  } finally {
    env.cleanup()
  }
})

test('eval clarify asks a question and a note re-evaluates', async () => {
  const env = setup({
    responses: [{ decision: 'clarify', question: '哪个目录？' }, { decision: 'answer', answer: '好' }],
  })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    let task = env.store.state.tasks[0]
    assert.equal(task.status, 'needs_human')
    assert.equal(task.stage, 'eval')
    assert.equal(task.question, '哪个目录？')
    env.orchestrator.submitHumanNote(task.id, 'eval', '用 /root/workspace')
    await env.orchestrator.waitIdle()
    task = env.store.state.tasks[0]
    assert.equal(task.status, 'done')
    assert.match(env.llm.calls[1].messages[0].content[0].text, /用 \/root\/workspace/)
  } finally {
    env.cleanup()
  }
})

test('stop aborts the worker and leaves the task stopped', async () => {
  const env = setup({
    responses: [acceptEval, acceptReview],
    worker: { autoIdle: false },
  })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await waitFor(() => env.store.state.tasks[0]?.status === 'running' && env.sessions.created.length === 1)
    const taskId = env.store.state.tasks[0].id
    env.orchestrator.stop(taskId)
    await env.orchestrator.waitIdle()
    assert.equal(env.store.state.tasks[0].status, 'stopped')
    assert.equal(env.sessions.created[0].worker.canceled, true)
    assert.equal(env.llm.calls.length, 1)
  } finally {
    env.cleanup()
  }
})

test('a worker that exceeds the timeout becomes needs_human and is cancelled', async () => {
  const env = setup({
    responses: [acceptEval],
    worker: { autoIdle: false },
    workerTimeoutMs: 40,
    workerPollMs: 5,
    realClock: true,
  })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    const task = env.store.state.tasks[0]
    assert.equal(task.status, 'needs_human')
    assert.equal(task.stage, 'worker')
    assert.match(task.question, /没有完成/)
    assert.equal(env.sessions.created[0].worker.canceled, true)
    assert.equal(env.llm.calls.length, 1)
  } finally {
    env.cleanup()
  }
})

test('approval waiting pauses the worker timeout', async () => {
  const env = setup({
    responses: [acceptEval, acceptReview],
    worker: { autoIdle: false },
    workerTimeoutMs: 60,
    workerPollMs: 5,
    realClock: true,
  })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await waitFor(() => env.store.state.tasks[0]?.workerSessionId)
    await waitFor(() => env.store.state.tasks[0]?.status === 'running')
    const task = env.store.state.tasks[0]
    env.orchestrator.onSessionEvent(task.workerSessionId, { type: 'approval/asked', data: { id: 'a1' } })
    assert.equal(env.orchestrator.getTask(task.id).waitingApproval, true)
    await new Promise(resolve => setTimeout(resolve, 110))
    assert.equal(env.orchestrator.getTask(task.id).status, 'running')
    env.orchestrator.onSessionEvent(task.workerSessionId, { type: 'approval/decided', data: { id: 'a1' } })
    env.sessions.created[0].worker.finish('报告')
    await env.orchestrator.waitIdle()
    assert.equal(env.store.state.tasks[0].status, 'done')
  } finally {
    env.cleanup()
  }
})

test('recover interrupts in-flight tasks, keeps manual queue, and drops scheduled queue', async () => {
  const env = setup({
    state: state => {
      state.tasks.push(
        { id: 'a', status: 'running', stage: 'worker', waitingApproval: true },
        { id: 'b', status: 'evaluating', stage: 'eval' },
        { id: 'c', status: 'reviewing', stage: 'review' },
        { id: 'd', status: 'queued', stage: 'eval', source: { kind: 'manual' } },
        { id: 'e', status: 'queued', stage: 'eval', source: { kind: 'schedule' } },
        { id: 'f', status: 'needs_human', stage: 'review' },
        { id: 'g', status: 'needs_approval', stage: 'approval' },
      )
    },
  })
  try {
    env.orchestrator.recover()
    const byId = Object.fromEntries(env.store.state.tasks.map(task => [task.id, task]))
    assert.equal(byId.a.status, 'interrupted')
    assert.equal(byId.a.waitingApproval, false)
    assert.equal(byId.b.status, 'interrupted')
    assert.equal(byId.c.status, 'interrupted')
    assert.equal(byId.d.status, 'queued')
    assert.equal(byId.e.status, 'done')
    assert.equal(byId.e.outcome, 'skipped')
    assert.equal(byId.f.status, 'needs_human')
    assert.equal(byId.g.status, 'needs_approval')
  } finally {
    env.cleanup()
  }
})

test('schedule coalesces while a task is open and skips when the queue is full', async () => {
  const env = setup({
    state: state => {
      state.schedules.push({
        id: 's1',
        name: '巡检',
        prompt: '检查',
        intervalMinutes: 5,
        mode: 'record',
        workspace: '/root/workspace',
        enabled: true,
        nextRunAt: 0,
        lastRunAt: 0,
      })
      state.tasks.push({ id: 'open', status: 'needs_approval', source: { kind: 'schedule', scheduleId: 's1' } })
    },
  })
  try {
    env.orchestrator.tickSchedules({ pump: false })
    assert.equal(env.store.state.tasks.length, 1)
    assert.ok(env.store.state.schedules[0].nextRunAt > env.clock.value)
    assert.ok(env.store.state.events.some(event => event.kind === 'schedule-coalesced'))
  } finally {
    env.cleanup()
  }

  const full = setup({
    state: state => {
      state.schedules.push({
        id: 's1',
        name: '巡检',
        prompt: '检查',
        intervalMinutes: 5,
        mode: 'record',
        workspace: '/root/workspace',
        enabled: true,
        nextRunAt: 0,
        lastRunAt: 0,
      })
      for (let i = 0; i < 5; i += 1) state.tasks.push({ id: `q${i}`, status: 'queued', source: { kind: 'manual' } })
    },
  })
  try {
    full.orchestrator.tickSchedules({ pump: false })
    assert.equal(full.store.state.tasks.length, 5)
    assert.ok(full.store.state.events.some(event => event.kind === 'schedule-skipped'))
  } finally {
    full.cleanup()
  }
})

test('retry after a failed eval succeeds with a fresh response', async () => {
  const env = setup({ responses: ['not json', { decision: 'answer', answer: '好了' }] })
  try {
    env.orchestrator.enqueueManual({ text: '做任务', workspace: '/root/workspace' })
    await env.orchestrator.waitIdle()
    let task = env.store.state.tasks[0]
    assert.equal(task.status, 'failed')
    env.orchestrator.retry(task.id)
    await env.orchestrator.waitIdle()
    task = env.store.state.tasks[0]
    assert.equal(task.status, 'done')
    assert.equal(task.outcome, 'answered')
    assert.equal(env.llm.calls.length, 2)
  } finally {
    env.cleanup()
  }
})
