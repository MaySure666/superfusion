import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ensureWorkerSession,
  readWorkerResult,
  sendWorkerPrompt,
  workerPendingApprovals,
} from '../lib/sessions.js'

const settings = { worker: { provider: 'side', model: 'cheap' } }

function agentWith(events = []) {
  const selected = []
  const sent = []
  return {
    selected,
    sent,
    agent: {
      model: { select: async choice => selected.push(choice) },
      session: { snapshotEvents: () => events },
      followup: async message => sent.push(message),
    },
  }
}

test('creates, titles, and selects the Sidekick model for a new worker session', async () => {
  const created = []
  const renamed = []
  const { agent, selected } = agentWith()
  const sessions = {
    create: async request => { created.push(request); return { sessionId: request.sessionId } },
    resolveAgent: async () => ({ agent }),
    rename: async request => renamed.push(request),
  }
  const result = await ensureWorkerSession({
    sessions,
    task: { id: 't1', title: '修复登录', text: '修复登录', source: { kind: 'manual' } },
    settings,
    cwd: '/root/workspace',
  })
  assert.equal(result.created, true)
  assert.equal(result.sessionId, created[0].sessionId)
  assert.match(result.sessionId, /^superfusion-t1-/)
  assert.equal(created[0].cwd, '/root/workspace')
  assert.deepEqual(selected, [{ provider: 'side', model: 'cheap' }])
  assert.equal(renamed[0].title, '超融：修复登录')
})

test('reuses an existing worker session and does not reselect its model', async () => {
  let createCalls = 0
  let selectCalls = 0
  const { agent } = agentWith()
  agent.model.select = async () => { selectCalls += 1 }
  const sessions = {
    create: async () => { createCalls += 1; return { sessionId: 'new' } },
    resolveAgent: async id => ({ agent: { ...agent, sessionId: id } }),
    rename: async () => {},
  }
  const result = await ensureWorkerSession({
    sessions,
    task: { id: 't1', workerSessionId: 'superfusion-t1-old', title: 'x', text: 'x' },
    settings,
    cwd: '/root/workspace',
  })
  assert.equal(result.created, false)
  assert.equal(result.sessionId, 'superfusion-t1-old')
  assert.equal(createCalls, 0)
  assert.equal(selectCalls, 0)
})

test('recreates a worker when the recorded session is gone', async () => {
  const created = []
  const { agent } = agentWith()
  const sessions = {
    create: async request => { created.push(request); return { sessionId: request.sessionId } },
    resolveAgent: async id => id === 'superfusion-t1-old'
      ? { error: { code: 'session/not-found' } }
      : { agent: { ...agent, sessionId: id } },
    rename: async () => {},
  }
  const result = await ensureWorkerSession({
    sessions,
    task: { id: 't1', workerSessionId: 'superfusion-t1-old', title: 'x', text: 'x' },
    settings,
    cwd: '/root/workspace',
  })
  assert.equal(result.created, true)
  assert.notEqual(result.sessionId, 'superfusion-t1-old')
  assert.equal(created.length, 1)
})

test('returns a non-not-found resolve error', async () => {
  const sessions = {
    resolveAgent: async () => ({ error: { code: 'session/writer-held', message: 'busy' } }),
  }
  await assert.rejects(
    () => ensureWorkerSession({
      sessions,
      task: { id: 't1', workerSessionId: 'superfusion-t1-old', title: 'x', text: 'x' },
      settings,
      cwd: '/root/workspace',
    }),
    /busy/,
  )
})

test('sends a user-role followup and reads report, evidence, and next sequence', async () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old' }] } } },
    { seq: 2, type: 'tool/call', data: { callId: 'c1', name: 'bash' } },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] } } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
  ]
  const { agent, sent } = agentWith(events)
  await sendWorkerPrompt(agent, '请开始')
  assert.deepEqual(sent[0], {
    content: [{ type: 'text', text: '请开始' }],
    source: { kind: 'user' },
  })
  const result = readWorkerResult(agent, 1)
  assert.equal(result.report, 'done')
  assert.deepEqual(result.evidence, [{ name: 'bash', isError: false, text: 'ok' }])
  assert.equal(result.nextSeq, 4)
})

test('finds approvals that were asked but not decided', () => {
  const events = [
    { seq: 1, type: 'approval/asked', data: { id: 'a1' } },
    { seq: 2, type: 'approval/asked', data: { id: 'a2' } },
    { seq: 3, type: 'approval/decided', data: { id: 'a1', outcome: 'allow' } },
  ]
  assert.deepEqual([...workerPendingApprovals(events, 0)], ['a2'])
  assert.deepEqual([...workerPendingApprovals(events, 1)], ['a2'])
  assert.deepEqual([...workerPendingApprovals(events, 2)], [])
  assert.deepEqual([...workerPendingApprovals(events, 3)], [])
})
