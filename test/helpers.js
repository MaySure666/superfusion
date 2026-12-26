import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Orchestrator } from '../lib/orchestrator.js'
import { StateStore } from '../lib/store.js'

export function makeLlm(responses) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const response = responses.shift()
      if (response === undefined) throw new Error('unexpected LLM call')
      return (async function* stream() {
        const text = typeof response === 'string' ? response : JSON.stringify(response)
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

export function makeWorker({ autoIdle = true, reports = ['报告'] } = {}) {
  const events = []
  const sent = []
  const selected = []
  const waiters = []
  let seq = 0
  let reportIndex = 0
  let status = 'idle'
  let canceled = false

  function finish(text) {
    const report = text ?? reports[Math.min(reportIndex, reports.length - 1)]
    reportIndex += 1
    seq += 1
    events.push({ seq, type: 'tool/call', data: { callId: `c${seq}`, name: 'bash' } })
    seq += 1
    events.push({
      seq,
      type: 'tool/result',
      data: { message: { toolCallId: `c${seq - 1}`, isError: false, content: [{ type: 'text', text: 'ok' }] } },
    })
    seq += 1
    events.push({ seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: report }] } } })
    status = 'idle'
    for (const resolve of waiters.splice(0)) resolve()
  }

  const agent = {
    session: { snapshotEvents: () => events },
    model: { select: async choice => selected.push(choice) },
    followup: async message => {
      sent.push(message)
      status = 'running'
      if (autoIdle) queueMicrotask(() => { if (status === 'running') finish() })
    },
    whenIdle() {
      if (status === 'idle') return Promise.resolve()
      return new Promise(resolve => waiters.push(resolve))
    },
    cancel() {
      canceled = true
      status = 'idle'
      for (const resolve of waiters.splice(0)) resolve()
    },
    finish,
  }

  return {
    agent,
    sent,
    selected,
    events,
    get status() { return status },
    get canceled() { return canceled },
    finish,
  }
}

export function makeSessions(workerOptions = {}) {
  const agents = new Map()
  const created = []
  const renamed = []
  return {
    created,
    renamed,
    async create(request) {
      const worker = makeWorker(workerOptions)
      agents.set(request.sessionId, worker)
      created.push({ request, worker })
      return { sessionId: request.sessionId }
    },
    async resolveAgent(id) {
      return agents.has(id) ? { agent: agents.get(id).agent } : { error: { code: 'session/not-found' } }
    },
    async rename(request) {
      renamed.push(request)
    },
  }
}

export function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'superfusion-orch-'))
  const store = new StateStore(join(dir, 'state.json'))
  store.load()
  store.update(state => {
    state.settings.lead = { provider: 'lead', model: 'strong' }
    state.settings.worker = { provider: 'side', model: 'cheap' }
    state.settings.maxRework = options.maxRework ?? 2
    if (options.state) options.state(state)
  })
  const clock = { value: 1_000 }
  // The orchestrator unrefs its poll timer so a plugin can exit cleanly; keep the
  // test event loop alive until cleanup so real-clock tests can settle.
  const keepalive = setInterval(() => {}, 1_000)
  let id = 0
  const llm = makeLlm(options.responses ?? [])
  const sessions = makeSessions(options.worker ?? {})
  const orchestrator = new Orchestrator({
    store,
    getLlm: () => llm,
    getSessions: () => sessions,
    getAgents: () => undefined,
    now: options.realClock ? () => Date.now() : () => clock.value,
    idFactory: prefix => `${prefix}-${++id}`,
    workerTimeoutMs: options.workerTimeoutMs ?? 100,
    workerPollMs: options.workerPollMs ?? 5,
  })
  return {
    dir,
    store,
    llm,
    sessions,
    orchestrator,
    clock,
    cleanup: () => {
      clearInterval(keepalive)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export async function waitFor(fn, timeoutMs = 1_000) {
  const started = Date.now()
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

export const acceptEval = { decision: 'accept', title: '任务', brief: '完成它' }
export const acceptReview = { decision: 'accept', summary: '都做完了' }
