import { randomUUID } from 'node:crypto'
import { collectToolEvidence, formatTitle, lastAssistantText, truncate } from './util.js'

function errorOf(result) {
  const error = result?.error
  return new Error(error?.message || error?.code || '会话服务返回了错误')
}

export async function ensureWorkerSession({ sessions, task, settings, cwd }) {
  if (task.workerSessionId) {
    const existing = await sessions.resolveAgent(task.workerSessionId)
    if (existing?.agent) return { agent: existing.agent, sessionId: task.workerSessionId, created: false }
    if (existing?.error && existing.error.code !== 'session/not-found') throw errorOf(existing)
  }
  const wanted = `superfusion-${task.id}-${randomUUID().slice(0, 8)}`
  const created = await sessions.create({ sessionId: wanted, cwd })
  const sessionId = created?.sessionId || wanted
  const resolved = await sessions.resolveAgent(sessionId)
  if (resolved?.error) throw errorOf(resolved)
  const agent = resolved?.agent
  if (!agent) throw new Error('Worker 会话创建后无法取得 Agent')
  if (typeof sessions.rename === 'function') {
    try {
      await sessions.rename({
        sessionId,
        title: `超融：${truncate(task.title || formatTitle(task.text), 40)}`,
      })
    } catch {
      // A title is cosmetic; keep the worker even if the host refuses it.
    }
  }
  if (!agent.model || typeof agent.model.select !== 'function') {
    throw new Error('Worker 会话不支持模型选择')
  }
  await agent.model.select({ provider: settings.worker.provider, model: settings.worker.model })
  return { agent, sessionId, created: true }
}

export async function sendWorkerPrompt(agent, text) {
  await agent.followup({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

export function readWorkerResult(agent, fromSeq) {
  const events = agent.session?.snapshotEvents?.() ?? []
  const nextSeq = events.length > 0 ? events[events.length - 1].seq : fromSeq
  return {
    report: lastAssistantText(events, fromSeq),
    evidence: collectToolEvidence(events, fromSeq),
    nextSeq,
  }
}

export function workerPendingApprovals(events, fromSeq) {
  const decided = new Set()
  for (const event of events) {
    if (event?.type === 'approval/decided' && event.data?.id) decided.add(event.data.id)
  }
  const pending = new Set()
  for (const event of events) {
    if (!event || (event.seq ?? 0) <= fromSeq) continue
    if (event.type !== 'approval/asked' || !event.data?.id) continue
    if (!decided.has(event.data.id)) pending.add(event.data.id)
  }
  return pending
}
