import { randomUUID } from 'node:crypto'
import { runGuide } from './guide.js'
import { collectText } from './llm.js'
import {
  activeMember,
  appendThread,
  createMember,
  deleteMember,
  memberOf,
  routesOf,
  threadEntry,
  updateMember,
} from './members.js'
import {
  buildEvalPrompt,
  buildReviewPrompt,
  buildWorkerBrief,
  parseEvalDecision,
  parseReviewDecision,
} from './prompts.js'
import { advanceOverdue, dueSchedules, nextRunAt } from './scheduler.js'
import { ensureWorkerSession, readWorkerResult, sendWorkerPrompt } from './sessions.js'
import { formatTitle, truncate } from './util.js'

const QUEUE_LIMIT = 5
const OPEN_STATUSES = new Set([
  'queued', 'evaluating', 'guiding', 'running', 'reviewing', 'needs_human', 'needs_approval', 'interrupted',
])
const ROUTER_SYSTEM = '你是“超融”的 Lead。你没有工具，只做文字研判和审查。严格按要求的 JSON 格式回答，不执行命令，不读写文件。'

class StoppedError extends Error {
  constructor() {
    super('任务已停止')
    this.name = 'StoppedError'
  }
}

class WorkerTimeoutError extends Error {
  constructor() {
    super('Worker 超时')
    this.name = 'WorkerTimeoutError'
  }
}

export class Orchestrator {
  constructor({
    store,
    getLlm,
    getSessions,
    getAgents,
    getUserQuestions = () => undefined,
    onChange = () => {},
    now = () => Date.now(),
    idFactory = prefix => `${prefix}-${randomUUID().slice(0, 8)}`,
    workerTimeoutMs = 20 * 60 * 1000,
    workerPollMs = 500,
  }) {
    this.store = store
    this.getLlm = getLlm
    this.getSessions = getSessions
    this.getAgents = getAgents
    this.getUserQuestions = getUserQuestions
    this.onChange = onChange
    this.now = now
    this.idFactory = idFactory
    this.workerTimeoutMs = workerTimeoutMs
    this.workerPollMs = workerPollMs
    this.pumpPromise = null
    this.active = null
    this.pendingApprovals = new Map()
  }

  get state() {
    return this.store.state
  }

  getTask(taskId) {
    return this.state.tasks.find(task => task.id === taskId)
  }

  async waitIdle() {
    for (;;) {
      const current = this.pumpPromise
      if (!current) {
        if (!this.state.tasks.some(task => task.status === 'queued')) return
        void this.pump()
        continue
      }
      await current.catch(() => {})
    }
  }

  pump() {
    if (this.pumpPromise) return this.pumpPromise
    this.pumpPromise = Promise.resolve().then(async () => {
      try {
        for (;;) {
          const task = this.#pickQueued()
          if (!task) break
          await this.#processTask(task.id)
        }
      } finally {
        this.pumpPromise = null
      }
      if (this.#pickQueued()) void this.pump()
    })
    return this.pumpPromise
  }

  recover() {
    this.store.update(state => {
      for (const task of state.tasks) {
        if (['evaluating', 'guiding', 'running', 'reviewing'].includes(task.status)) {
          task.status = 'interrupted'
          task.waitingApproval = false
          task.nextAction = null
          task.error = '引擎重启，任务中断'
          task.updatedAt = this.now()
        } else if (task.status === 'queued' && task.source?.kind === 'schedule') {
          task.status = 'done'
          task.outcome = 'skipped'
          task.resultSummary = '引擎重启，定时触发未执行'
          task.updatedAt = this.now()
          state.events.push({
            at: this.now(),
            kind: 'schedule-recovered-skip',
            taskId: task.id,
            message: '引擎重启，丢弃重启前的定时排队',
          })
        }
      }
    })
    this.onChange()
  }

  saveSettings(input) {
    const lead = input?.lead
    const worker = input?.worker
    if (!this.#validRoute(lead) || !this.#validRoute(worker)) {
      return { ok: false, error: '先选好 Lead 和 Sidekick 模型' }
    }
    const rework = Number(input?.maxRework ?? this.state.settings.maxRework ?? 2)
    const maxRework = Number.isFinite(rework) ? Math.min(3, Math.max(1, Math.round(rework))) : 2
    const member = activeMember(this.state)
    this.#mutate(state => {
      state.settings.lead = { provider: lead.provider, model: lead.model }
      state.settings.worker = { provider: worker.provider, model: worker.model }
      state.settings.maxRework = maxRework
      const current = activeMember(state)
      if (current) {
        current.lead = { provider: lead.provider, model: lead.model }
        current.worker = { provider: worker.provider, model: worker.model }
        if (current.builtin) current.maxRework = maxRework
      }
    })
    this.#log('settings', `${member?.name ?? '当前成员'} 的模型设置已保存`)
    return { ok: true }
  }

  setRoute(role, route) {
    if (role !== 'lead' && role !== 'worker') return { ok: false, error: '不支持的角色' }
    if (!this.#validRoute(route)) return { ok: false, error: '模型线路无效' }
    const member = activeMember(this.state)
    this.#mutate(state => {
      state.settings[role] = { provider: route.provider, model: route.model }
      const current = activeMember(state)
      if (current) current[role] = { provider: route.provider, model: route.model }
    })
    this.#log('settings', `${member?.name ?? '当前成员'} 的 ${role === 'lead' ? 'Lead' : 'Sidekick'} 已保存`)
    return { ok: true }
  }

  setGuideEnabled(enabled) {
    this.#mutate(state => {
      state.settings.guideEnabled = enabled === true || enabled === 'on'
    })
    return { ok: true }
  }

  setUi(patch) {
    this.#mutate(state => {
      for (const [key, value] of Object.entries(patch ?? {})) {
        if (Object.hasOwn(state.ui, key) && (typeof value === 'string' || value === null)) {
          state.ui[key] = value
        }
      }
    })
    return { ok: true }
  }

  setActiveMember(id) {
    const member = memberOf(this.state, id)
    if (!member || member.id !== id) return { ok: false, error: '成员不存在' }
    this.#mutate(state => {
      state.settings.activeMemberId = id
      state.ui.scheduleMemberId = id
    })
    this.#log('member-active', `当前成员：${member.name}`)
    return { ok: true }
  }

  addMember(input) {
    const result = createMember(this.state, input, this.idFactory, this.now())
    if (!result.ok) return result
    this.#mutate(state => {
      state.members.push(result.member)
      state.ui.selectedMemberId = result.member.id
      state.settings.activeMemberId = result.member.id
      state.ui.scheduleMemberId = result.member.id
    })
    this.#log('member-new', `新增成员：${result.member.name}`)
    return { ok: true, member: result.member }
  }

  editMember(id, input) {
    const result = updateMember(this.state, id, input, this.now(), route => this.#validRoute(route))
    if (!result.ok) return result
    this.#mutate(state => {
      const index = state.members.findIndex(item => item.id === id)
      if (index >= 0) state.members[index] = result.member
    })
    this.#log('member-edit', `更新成员：${result.member.name}`)
    return { ok: true, member: result.member }
  }

  removeMember(id) {
    const result = deleteMember(this.state, id)
    if (!result.ok) return result
    const fallback = this.state.members.find(item => item.id !== id)
    this.#mutate(state => {
      state.members = state.members.filter(item => item.id !== id)
      if (state.settings.activeMemberId === id) state.settings.activeMemberId = fallback.id
      if (state.ui.selectedMemberId === id) state.ui.selectedMemberId = null
      if (state.ui.taskFilterMemberId === id) state.ui.taskFilterMemberId = ''
      if (state.ui.scheduleMemberId === id) state.ui.scheduleMemberId = fallback.id
      for (const schedule of state.schedules) {
        if (schedule.memberId === id) schedule.memberId = fallback.id
      }
      for (const task of state.tasks) {
        if (task.memberId === id) task.memberId = fallback.id
      }
    })
    this.#log('member-deleted', `删除成员：${fallback.name} 接管相关任务`)
    return { ok: true }
  }

  assignTaskMember(taskId, toMemberId) {
    const task = this.getTask(taskId)
    const target = memberOf(this.state, toMemberId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (!target || target.id !== toMemberId) return { ok: false, error: '成员不存在' }
    if (task.memberId === target.id) return { ok: false, error: '任务已经属于这位成员' }
    const routes = routesOf(this.state, target)
    this.#mutate(state => {
      const item = state.tasks.find(entry => entry.id === taskId)
      if (!item) return
      item.thread = appendThread(item, threadEntry({
        at: this.now(), kind: 'assign', from: item.memberName, to: target.name,
        text: '指派给新成员（保留当前执行阶段）',
      }))
      Object.assign(item, {
        memberId: target.id,
        memberName: target.name,
        memberRole: target.role,
        leadRoute: routes.lead,
        workerRoute: routes.worker,
        updatedAt: this.now(),
      })
    })
    this.#log('task-assigned', `${target.name} 接手，未重跑`, { taskId })
    return { ok: true }
  }

  handoffTask(taskId, toMemberId, note = '') {
    const task = this.getTask(taskId)
    const target = memberOf(this.state, toMemberId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (!target || target.id !== toMemberId) return { ok: false, error: '成员不存在' }
    if (['done', 'stopped'].includes(task.status)) return { ok: false, error: '已结束的任务不能交接' }
    if (task.memberId === target.id) return { ok: false, error: '任务已经属于这位成员' }
    const routes = routesOf(this.state, target)
    const text = String(note ?? '').trim()
    if (this.active?.taskId === taskId) {
      this.active.controller.abort()
      try {
        this.active.agent?.cancel?.({ kind: 'user' })
      } catch {
        // Already settled.
      }
    }
    this.#mutate(state => {
      const item = state.tasks.find(entry => entry.id === taskId)
      if (!item) return
      item.thread = appendThread(item, threadEntry({
        at: this.now(), kind: 'handoff', from: item.memberName, to: target.name,
        text: text || `从 ${item.memberName} 交接给 ${target.name}`,
      }))
      const notes = text ? [...(item.userNotes ?? []), `交接给 ${target.name}：${truncate(text, 2000)}`] : (item.userNotes ?? [])
      Object.assign(item, {
        memberId: target.id,
        memberName: target.name,
        memberRole: target.role,
        leadRoute: routes.lead,
        workerRoute: routes.worker,
        status: 'queued',
        stage: 'eval',
        nextAction: 'eval',
        workerSessionId: null,
        workerStartSeq: null,
        workerInstruction: null,
        guideDone: false,
        guideStatus: null,
        guideQuestions: [],
        guideAnswers: [],
        guideSummary: null,
        question: null,
        error: null,
        outcome: null,
        waitingApproval: false,
        userNotes: notes,
        updatedAt: this.now(),
      })
    })
    this.#log('task-handoff', `交接给 ${target.name}`, { taskId })
    void this.pump()
    return { ok: true }
  }

  exportState() {
    try {
      return { ok: true, path: this.store.exportToFile() }
    } catch (error) {
      return { ok: false, error: `导出失败：${error?.message ?? error}` }
    }
  }

  importState({ path, text } = {}) {
    try {
      const result = path ? this.store.importFromFile(path) : this.store.importFromText(text)
      this.onChange()
      this.#log('state-imported', result.backup ? '已导入状态备份' : '已导入状态')
      return { ok: true, backup: result.backup }
    } catch (error) {
      return { ok: false, error: `导入失败：${error?.message ?? error}` }
    }
  }

  enqueueManual({ text, workspace, memberId, pump = true } = {}) {
    const value = String(text ?? '').trim()
    if (!value) return { ok: false, error: '请先写下任务' }
    if (value.length > 8000) return { ok: false, error: '任务太长，请精简到 8000 字以内' }
    const member = memberId ? memberOf(this.state, memberId) : activeMember(this.state)
    const routes = routesOf(this.state, member)
    if (!routes.lead || !routes.worker) {
      return { ok: false, error: '先为当前成员选择 Lead 和 Sidekick 模型' }
    }
    if (this.#queuedCount() >= QUEUE_LIMIT) return { ok: false, error: '队列已满，请稍后再试' }
    const task = this.#makeTask({
      text: value,
      workspace,
      member,
      routes,
      source: { kind: 'manual' },
      recordOnly: false,
    })
    this.#mutate(state => {
      state.tasks.push(task)
      state.events.push({
        at: this.now(), kind: 'task-new', taskId: task.id,
        message: `手动任务 · ${member?.name ?? '总控'}`,
      })
    })
    if (pump) void this.pump()
    return { ok: true, task }
  }

  addSchedule(input) {
    const name = String(input?.name ?? '').trim()
    const prompt = String(input?.prompt ?? '').trim()
    const interval = Number(input?.intervalMinutes)
    if (!name) return { ok: false, error: '请填写计划名称' }
    if (!prompt) return { ok: false, error: '请填写计划任务' }
    if (!Number.isFinite(interval) || interval < 5 || interval > 10080) {
      return { ok: false, error: '间隔要在 5 到 10080 分钟之间' }
    }
    const mode = input?.mode === 'execute' ? 'execute' : 'record'
    const wantedMember = String(input?.memberId ?? this.state.ui.scheduleMemberId ?? this.state.settings.activeMemberId).trim()
    const member = memberOf(this.state, wantedMember)
    if (!member || member.id !== wantedMember) return { ok: false, error: '成员不存在' }
    const routes = routesOf(this.state, member)
    if (!routes.lead || !routes.worker) return { ok: false, error: '先为这位成员选好 Lead 和 Sidekick 模型' }
    const workspace = String(input?.workspace ?? '').trim() || routes.workspace || process.cwd()
    const minutes = Math.round(interval)
    const schedule = {
      id: this.idFactory('s'),
      name: truncate(name, 80),
      prompt: truncate(prompt, 8000),
      intervalMinutes: minutes,
      mode,
      memberId: member.id,
      workspace,
      enabled: true,
      nextRunAt: nextRunAt(this.now(), minutes),
      lastRunAt: null,
      lastTaskId: null,
      createdAt: this.now(),
    }
    this.#mutate(state => {
      state.schedules.push(schedule)
      state.events.push({ at: this.now(), kind: 'schedule-new', scheduleId: schedule.id, message: schedule.name })
    })
    return { ok: true, schedule }
  }

  toggleSchedule(id) {
    const schedule = this.state.schedules.find(item => item.id === id)
    if (!schedule) return { ok: false, error: '计划不存在' }
    this.#mutate(state => {
      const item = state.schedules.find(entry => entry.id === id)
      if (!item) return
      item.enabled = !item.enabled
      if (item.enabled) item.nextRunAt = nextRunAt(this.now(), item.intervalMinutes)
      state.events.push({
        at: this.now(),
        kind: item.enabled ? 'schedule-enabled' : 'schedule-paused',
        scheduleId: id,
        message: item.enabled ? '计划已启用' : '计划已暂停',
      })
    })
    return { ok: true }
  }

  assignScheduleMember(id, memberId) {
    const schedule = this.state.schedules.find(item => item.id === id)
    const member = memberOf(this.state, memberId)
    if (!schedule) return { ok: false, error: '计划不存在' }
    if (!member || member.id !== memberId) return { ok: false, error: '成员不存在' }
    this.#mutate(state => {
      const item = state.schedules.find(entry => entry.id === id)
      if (item) item.memberId = member.id
    })
    this.#log('schedule-member', `${schedule.name} 指派给 ${member.name}`, { scheduleId: id })
    return { ok: true }
  }

  toggleSchedulesPaused() {
    this.#mutate(state => {
      state.schedulesPaused = !state.schedulesPaused
      state.events.push({
        at: this.now(),
        kind: 'schedules-paused',
        message: state.schedulesPaused ? '全部定时任务已暂停' : '全部定时任务已恢复',
      })
    })
    return { ok: true }
  }

  runScheduleNow(id) {
    const schedule = this.state.schedules.find(item => item.id === id)
    if (!schedule) return { ok: false, error: '计划不存在' }
    const member = memberOf(this.state, schedule.memberId) ?? activeMember(this.state)
    const routes = routesOf(this.state, member)
    if (!routes.lead || !routes.worker) {
      return { ok: false, error: '先为这位成员选好 Lead 和 Sidekick 模型' }
    }
    if (this.#queuedCount() >= QUEUE_LIMIT) return { ok: false, error: '队列已满，请稍后再试' }
    const task = this.#makeTask({
      text: schedule.prompt,
      workspace: schedule.workspace,
      memberId: member.id,
      routes,
      source: { kind: 'schedule', scheduleId: schedule.id, scheduleName: schedule.name },
      recordOnly: schedule.mode === 'record',
    })
    this.#mutate(state => {
      state.tasks.push(task)
      const item = state.schedules.find(entry => entry.id === id)
      if (item) {
        item.lastRunAt = this.now()
        item.lastTaskId = task.id
      }
      state.events.push({
        at: this.now(),
        kind: 'schedule-run-now',
        scheduleId: id,
        taskId: task.id,
        message: '立即运行计划',
      })
    })
    void this.pump()
    return { ok: true, task }
  }

  deleteSchedule(id) {
    const exists = this.state.schedules.some(item => item.id === id)
    if (!exists) return { ok: false, error: '计划不存在' }
    this.#mutate(state => {
      state.schedules = state.schedules.filter(item => item.id !== id)
      if (state.ui.selectedScheduleId === id) state.ui.selectedScheduleId = null
      if (state.ui.pendingDeleteScheduleId === id) state.ui.pendingDeleteScheduleId = null
      state.events.push({ at: this.now(), kind: 'schedule-deleted', scheduleId: id, message: '计划已删除' })
    })
    return { ok: true }
  }

  requestDeleteSchedule(id) {
    if (!this.state.schedules.some(item => item.id === id)) return { ok: false, error: '计划不存在' }
    this.#mutate(state => {
      state.ui.selectedScheduleId = id
      state.ui.pendingDeleteScheduleId = id
    })
    return { ok: true }
  }

  selectTask(id) {
    this.#mutate(state => {
      state.ui.selectedTaskId = id || null
    })
    return { ok: true }
  }

  selectSchedule(id) {
    this.#mutate(state => {
      state.ui.selectedScheduleId = id || null
      state.ui.pendingDeleteScheduleId = null
    })
    return { ok: true }
  }

  tickSchedules({ pump = true } = {}) {
    const due = dueSchedules(this.state.schedules, this.now(), this.state.schedulesPaused)
    const created = []
    if (due.length === 0) return { created }
    this.#mutate(state => {
      for (const schedule of due) {
        const id = schedule.id
        const open = state.tasks.some(task =>
          task.source?.kind === 'schedule'
          && task.source.scheduleId === id
          && OPEN_STATUSES.has(task.status))
        if (open) {
          schedule.nextRunAt = advanceOverdue(schedule.nextRunAt, this.now(), schedule.intervalMinutes)
          state.events.push({
            at: this.now(),
            kind: 'schedule-coalesced',
            scheduleId: id,
            message: '同一计划已有未结束任务，这次到点合并跳过',
          })
          continue
        }
        if (state.tasks.filter(task => task.status === 'queued').length >= QUEUE_LIMIT) {
          schedule.nextRunAt = advanceOverdue(schedule.nextRunAt, this.now(), schedule.intervalMinutes)
          state.events.push({
            at: this.now(),
            kind: 'schedule-skipped',
            scheduleId: id,
            message: '队列已满，这次到点跳过',
          })
          continue
        }
        const member = memberOf(state, schedule.memberId) ?? activeMember(state)
        const routes = routesOf(state, member)
        if (!routes.lead || !routes.worker) {
          schedule.nextRunAt = advanceOverdue(schedule.nextRunAt, this.now(), schedule.intervalMinutes)
          state.events.push({
            at: this.now(),
            kind: 'schedule-skipped',
            scheduleId: id,
            message: `${member?.name ?? '成员'} 尚未配齐模型，这次到点跳过`,
          })
          continue
        }
        const task = this.#makeTask({
          text: schedule.prompt,
          workspace: schedule.workspace,
          memberId: member.id,
          routes,
          source: { kind: 'schedule', scheduleId: id, scheduleName: schedule.name },
          recordOnly: schedule.mode === 'record',
        })
        state.tasks.push(task)
        schedule.lastRunAt = this.now()
        schedule.nextRunAt = advanceOverdue(schedule.nextRunAt, this.now(), schedule.intervalMinutes)
        schedule.lastTaskId = task.id
        state.events.push({
          at: this.now(),
          kind: 'schedule-enqueued',
          scheduleId: id,
          taskId: task.id,
          message: '定时触发',
        })
        created.push(task.id)
      }
    })
    if (pump) void this.pump()
    return { created }
  }

  approve(taskId) {
    const task = this.getTask(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status !== 'needs_approval') return { ok: false, error: '这个任务不在待批准状态' }
    this.#updateTask(taskId, {
      status: 'queued',
      stage: 'worker',
      nextAction: 'worker',
      workerInstruction: '用户已批准执行，请完成原任务。',
      error: null,
      question: null,
      waitingApproval: false,
    })
    this.#log('task-approved', '用户批准执行', { taskId })
    void this.pump()
    return { ok: true }
  }

  ignore(taskId) {
    const task = this.getTask(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status !== 'needs_approval') return { ok: false, error: '只有待批准的任务可以忽略' }
    this.#updateTask(taskId, {
      status: 'done',
      outcome: 'ignored',
      resultSummary: task.reason || '已忽略',
      question: null,
      waitingApproval: false,
      nextAction: null,
    })
    this.#log('task-ignored', '用户忽略了待批准任务', { taskId })
    return { ok: true }
  }

  stop(taskId) {
    const task = this.getTask(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (['done', 'failed', 'stopped'].includes(task.status)) {
      return { ok: false, error: '任务已经结束' }
    }
    if (this.active?.taskId === taskId) {
      this.active.controller.abort()
      try {
        this.active.agent?.cancel?.({ kind: 'user' })
      } catch {
        // The worker may already be settling.
      }
    }
    this.#updateTask(taskId, {
      status: 'stopped',
      outcome: 'stopped',
      resultSummary: '已停止',
      error: null,
      question: null,
      waitingApproval: false,
      nextAction: null,
    })
    this.#log('task-stopped', '任务已停止', { taskId })
    return { ok: true }
  }

  retry(taskId) {
    const task = this.getTask(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (!['failed', 'interrupted', 'stopped'].includes(task.status)) {
      return { ok: false, error: '只有失败、中断或停止的任务可以重试' }
    }
    const nextAction = task.stage === 'eval' ? 'eval' : task.stage === 'review' ? 'review' : 'worker'
    this.#updateTask(taskId, {
      status: 'queued',
      nextAction,
      workerInstruction: nextAction === 'worker' ? '上次没有完成，请从当前状态继续完成原任务。' : task.workerInstruction,
      error: null,
      question: null,
      waitingApproval: false,
      outcome: null,
    })
    this.#log('task-retry', '用户重试', { taskId })
    void this.pump()
    return { ok: true }
  }

  submitHumanNote(taskId, mode, noteValue = '') {
    const task = this.getTask(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (!['needs_human', 'interrupted', 'failed', 'stopped'].includes(task.status)) {
      return { ok: false, error: '这个任务现在不需要补充' }
    }
    const note = String(noteValue ?? '').trim()
    if (!['eval', 'review', 'rework', 'worker'].includes(mode)) {
      return { ok: false, error: '不支持的继续方式' }
    }
    const allowed = task.stage === 'eval'
      ? ['eval']
      : task.stage === 'review'
        ? ['review', 'rework']
        : ['worker']
    if (!allowed.includes(mode)) return { ok: false, error: '这个阶段不能用这种方式继续' }
    if (mode === 'eval' && !note) return { ok: false, error: '请先写下补充' }
    const notes = [...(task.userNotes ?? [])]
    if (note) notes.push(truncate(note, 4000))
    const patch = {
      userNotes: notes,
      error: null,
      question: null,
      waitingApproval: false,
      outcome: null,
      ...(note ? { thread: appendThread(task, threadEntry({
        at: this.now(), kind: 'note', from: '用户', to: task.memberName ?? '总控', text: note,
      })) } : {}),
    }
    if (mode === 'eval') {
      Object.assign(patch, { status: 'queued', stage: 'eval', nextAction: 'eval' })
    } else if (mode === 'review') {
      Object.assign(patch, { status: 'queued', stage: 'review', nextAction: 'review' })
    } else if (mode === 'rework') {
      const maxRework = routesOf(this.state, memberOf(this.state, task.memberId) ?? activeMember(this.state)).maxRework
      const beyond = (task.reworkCount ?? 0) >= maxRework
      Object.assign(patch, {
        status: 'queued',
        stage: 'worker',
        nextAction: 'worker',
        workerInstruction: note || task.review?.feedback || '请按审查意见继续修改。',
        userOverrides: (task.userOverrides ?? 0) + (beyond ? 1 : 0),
      })
    } else {
      Object.assign(patch, {
        status: 'queued',
        stage: 'worker',
        nextAction: 'worker',
        workerInstruction: note || '从当前状态继续完成原任务。',
      })
    }
    this.#updateTask(taskId, patch)
    this.#log('task-resume', `继续任务（${mode}）`, { taskId })
    void this.pump()
    return { ok: true }
  }

  acceptResult(taskId) {
    const task = this.getTask(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status !== 'needs_human' || task.stage !== 'review') {
      return { ok: false, error: '只有审查阶段等待决定的任务可以接受' }
    }
    if (!task.workerReport) return { ok: false, error: '还没有 Worker 报告可以接受' }
    this.#updateTask(taskId, {
      status: 'done',
      outcome: 'user_accepted',
      verified: false,
      resultSummary: task.workerReport,
      question: null,
      waitingApproval: false,
      nextAction: null,
      error: null,
    })
    this.#log('task-user-accepted', '用户接受当前结果（未完成自动验证）', { taskId })
    return { ok: true }
  }

  onSessionEvent(sessionId, event) {
    if (!sessionId || !event) return
    const task = this.state.tasks.find(item => item.workerSessionId === sessionId)
    if (!task || task.status !== 'running') return
    let ids = this.pendingApprovals.get(task.id)
    if (!ids) {
      ids = new Set()
      this.pendingApprovals.set(task.id, ids)
    }
    if (event.type === 'approval/asked' && event.data?.id) {
      ids.add(event.data.id)
    } else if (event.type === 'approval/decided' && event.data?.id) {
      ids.delete(event.data.id)
    } else {
      return
    }
    const waiting = ids.size > 0
    if (Boolean(task.waitingApproval) === waiting) return
    this.#updateTask(task.id, { waitingApproval: waiting })
  }

  #makeTask({ text, workspace, source, recordOnly, memberId, routes }) {
    const now = this.now()
    const member = memberOf(this.state, memberId ?? this.state.settings.activeMemberId) ?? activeMember(this.state)
    const effective = routes ?? routesOf(this.state, member)
    return {
      id: this.idFactory('t'),
      title: formatTitle(text, 60),
      text,
      source,
      memberId: member?.id ?? null,
      memberName: member?.name ?? '总控',
      memberRole: member?.role ?? '',
      workspace: String(workspace ?? '').trim() || effective.workspace || process.cwd(),
      status: 'queued',
      stage: 'eval',
      createdAt: now,
      updatedAt: now,
      recordOnly,
      leadRoute: effective.lead ? { ...effective.lead } : null,
      workerRoute: effective.worker ? { ...effective.worker } : null,
      guideStatus: null,
      guideDone: false,
      guideQuestions: [],
      guideAnswers: [],
      guideSummary: null,
      thread: [threadEntry({
        at: now, kind: 'created', from: member?.name ?? '总控', to: member?.name ?? '总控',
        text: source?.kind === 'schedule' ? `定时计划：${source.scheduleName || ''}` : '手动任务',
      })],
      decision: null,
      reason: null,
      brief: null,
      answer: null,
      question: null,
      report: null,
      workerReport: null,
      workerEvidence: [],
      review: null,
      reviewDecision: null,
      reviewRaw: null,
      evalRaw: null,
      error: null,
      outcome: null,
      resultSummary: null,
      workerSessionId: null,
      workerStartSeq: null,
      workerInstruction: null,
      nextAction: null,
      waitingApproval: false,
      reworkCount: 0,
      userOverrides: 0,
      userNotes: [],
      attempts: [],
    }
  }

  #validRoute(route) {
    return Boolean(route && typeof route.provider === 'string' && route.provider
      && typeof route.model === 'string' && route.model)
  }

  #queuedCount() {
    return this.state.tasks.filter(task => task.status === 'queued').length
  }

  #pickQueued() {
    const queued = this.state.tasks.filter(task => task.status === 'queued')
    if (queued.length === 0) return null
    queued.sort((a, b) => {
      const priority = (a.source?.kind === 'manual' ? 0 : 1) - (b.source?.kind === 'manual' ? 0 : 1)
      if (priority !== 0) return priority
      return (a.createdAt ?? 0) - (b.createdAt ?? 0)
    })
    return queued[0]
  }

  #mutate(fn) {
    this.store.update(fn)
    this.onChange()
  }

  #updateTask(taskId, patch) {
    this.#mutate(state => {
      const task = state.tasks.find(item => item.id === taskId)
      if (!task) return
      Object.assign(task, patch, { updatedAt: this.now() })
    })
  }

  #log(kind, message, extra = {}) {
    this.#mutate(state => {
      state.events.push({ at: this.now(), kind, message: truncate(message, 200), ...extra })
    })
  }

  async #processTask(taskId) {
    if (!this.getTask(taskId)) return
    const controller = new AbortController()
    this.active = { taskId, controller, agent: null }
    this.pendingApprovals.set(taskId, new Set())
    try {
      const task = this.getTask(taskId)
      if (!task) return
      const routes = routesOf(this.state, memberOf(this.state, task.memberId) ?? activeMember(this.state))
      if (!routes.lead || !routes.worker) throw new Error('还没有选好 Lead 和 Sidekick 模型')
      const mode = task.nextAction ?? null
      this.#updateTask(taskId, { nextAction: null })
      if (mode === 'review') {
        this.#updateTask(taskId, { status: 'reviewing', stage: 'review', waitingApproval: false, error: null })
        await this.#workerAndReview(taskId, controller.signal, { skipWorker: true })
      } else if (mode === 'worker') {
        const instruction = task.workerInstruction || '从当前状态继续完成原任务'
        this.#updateTask(taskId, { workerInstruction: null })
        await this.#workerAndReview(taskId, controller.signal, { instruction })
      } else {
        await this.#runEvalAndContinue(taskId, controller.signal)
      }
    } catch (error) {
      this.#handleProcessError(taskId, error, controller.signal)
    } finally {
      this.active = null
      this.pendingApprovals.delete(taskId)
    }
  }

  #handleProcessError(taskId, error, signal) {
    const task = this.getTask(taskId)
    if (!task) return
    if (error instanceof StoppedError || signal.aborted) {
      if (task.status !== 'stopped') {
        this.#updateTask(taskId, {
          status: 'stopped',
          outcome: 'stopped',
          resultSummary: '已停止',
          waitingApproval: false,
          nextAction: null,
          error: null,
        })
      }
      try {
        this.active?.agent?.cancel?.({ kind: 'user' })
      } catch {
        // Already settled.
      }
      return
    }
    if (error instanceof WorkerTimeoutError) {
      try {
        this.active?.agent?.cancel?.({ kind: 'user' })
      } catch {
        // Already settled.
      }
      const minutes = Math.max(1, Math.round(this.workerTimeoutMs / 60_000))
      this.#updateTask(taskId, {
        status: 'needs_human',
        stage: 'worker',
        question: `Worker 超过 ${minutes} 分钟没有完成，已停止这一轮；可以点“继续”接着做。`,
        waitingApproval: false,
        nextAction: null,
        error: null,
      })
      this.#log('worker-timeout', 'Worker 超时', { taskId })
      return
    }
    if (task.status === 'stopped') return
    const message = error instanceof Error ? error.message : String(error)
    if (task.stage === 'review') {
      this.#updateTask(taskId, {
        status: 'needs_human',
        stage: 'review',
        question: `审查没有完成：${message}。可以再让 Lead 审一次，或接受当前结果。`,
        waitingApproval: false,
        nextAction: null,
        error: null,
      })
      this.#log('review-error', message, { taskId })
    } else {
      this.#updateTask(taskId, {
        status: 'failed',
        error: `没有完成：${message}`,
        waitingApproval: false,
        nextAction: null,
        outcome: null,
      })
      this.#log('task-failed', message, { taskId })
    }
  }

  async #callRouter(taskId, kind, signal) {
    const task = this.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    const member = memberOf(this.state, task.memberId) ?? activeMember(this.state)
    const routes = routesOf(this.state, member)
    const route = task.leadRoute ?? routes.lead
    if (!this.#validRoute(route)) throw new Error('先选择 Lead 模型')
    const llm = this.getLlm?.()
    if (!llm || typeof llm.stream !== 'function') throw new Error('引擎没有可用的模型服务')
    const prompt = kind === 'eval'
      ? buildEvalPrompt({ task, notes: task.userNotes ?? [], workspace: task.workspace, member })
      : buildReviewPrompt({
        task,
        notes: task.userNotes ?? [],
        report: task.workerReport ?? '',
        evidence: task.workerEvidence ?? [],
        reworkCount: task.reworkCount ?? 0,
        maxRework: routes.maxRework,
        member,
      })
    this.#updateTask(taskId, kind === 'eval'
      ? { evalPrompt: truncate(prompt, 12000) }
      : { reviewPrompt: truncate(prompt, 12000) })
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: ROUTER_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    })
    const raw = await collectText(stream)
    this.#updateTask(taskId, kind === 'eval'
      ? { evalRaw: truncate(raw, 12000) }
      : { reviewRaw: truncate(raw, 12000) })
    return raw
  }

  async #runEvalAndContinue(taskId, signal) {
    this.#updateTask(taskId, {
      status: 'evaluating',
      stage: 'eval',
      waitingApproval: false,
      error: null,
      question: null,
    })
    const raw = await this.#callRouter(taskId, 'eval', signal)
    let decision
    try {
      decision = parseEvalDecision(raw)
    } catch (error) {
      this.#updateTask(taskId, {
        status: 'failed',
        stage: 'eval',
        error: `Lead 返回的格式看不懂：${error.message}`,
        waitingApproval: false,
        nextAction: null,
      })
      this.#log('eval-format-error', error.message, { taskId })
      return
    }
    if (signal.aborted) throw new StoppedError()
    const current = this.getTask(taskId)
    if (!current) return
    this.#updateTask(taskId, {
      decision: decision.decision,
      reason: decision.reason ?? null,
      title: decision.title ? formatTitle(decision.title, 60) : current.title,
      brief: decision.brief ?? current.brief ?? null,
      answer: decision.answer ?? null,
      question: decision.question ?? null,
      outcome: null,
      error: null,
    })
    if (decision.decision === 'answer') {
      this.#updateTask(taskId, {
        status: 'done',
        outcome: 'answered',
        resultSummary: decision.answer,
        question: null,
        waitingApproval: false,
        nextAction: null,
      })
      this.#log('task-answered', 'Lead 直接回答', { taskId })
      return
    }
    if (decision.decision === 'ignore') {
      this.#updateTask(taskId, {
        status: 'done',
        outcome: 'ignored',
        resultSummary: decision.reason || '已忽略',
        question: null,
        waitingApproval: false,
        nextAction: null,
      })
      this.#log('task-ignored', 'Lead 判断无需执行', { taskId })
      return
    }
    if (decision.decision === 'clarify') {
      this.#updateTask(taskId, {
        status: 'needs_human',
        stage: 'eval',
        question: decision.question,
        waitingApproval: false,
        nextAction: null,
      })
      this.#log('task-clarify', decision.question, { taskId })
      return
    }
    if (this.state.settings.guideEnabled !== false && !current.guideDone) {
      await this.#runGuide(taskId, signal)
    }
    if (current.recordOnly) {
      this.#updateTask(taskId, {
        status: 'needs_approval',
        stage: 'approval',
        waitingApproval: false,
        nextAction: null,
        question: null,
      })
      this.#log('task-needs-approval', '仅记录模式，等待用户批准', { taskId })
      return
    }
    await this.#workerAndReview(taskId, signal, {})
  }

  async #runGuide(taskId, signal) {
    const task = this.getTask(taskId)
    if (!task) return
    const userQuestions = this.getUserQuestions?.()
    if (!userQuestions || typeof userQuestions.ask !== 'function') {
      this.#updateTask(taskId, { guideStatus: 'unavailable', guideDone: true, guideSummary: '宿主未提供原生提问卡片' })
      return
    }
    const member = memberOf(this.state, task.memberId) ?? activeMember(this.state)
    const routes = routesOf(this.state, member)
    this.#updateTask(taskId, {
      status: 'guiding',
      stage: 'guide',
      waitingApproval: false,
      error: null,
      question: null,
    })
    let agent = null
    try {
      const sessions = this.getSessions?.()
      if (sessions && routes.worker) {
        const ensured = await ensureWorkerSession({
          sessions,
          task,
          settings: { worker: routes.worker },
          cwd: task.workspace,
        })
        agent = ensured.agent
        if (task.workerSessionId !== ensured.sessionId) {
          this.#updateTask(taskId, { workerSessionId: ensured.sessionId })
        }
      }
    } catch {
      // Without a live anchor agent the native card cannot be shown; runGuide degrades.
    }
    if (signal.aborted) throw new StoppedError()
    const result = await runGuide({
      task,
      member,
      leadRoute: task.leadRoute ?? routes.lead,
      llm: this.getLlm?.(),
      userQuestions,
      agent,
      signal,
      now: this.now,
    })
    if (signal.aborted || result.status === 'stopped') throw new StoppedError()
    const current = this.getTask(taskId)
    if (!current) return
    const thread = appendThread(current, threadEntry({
      at: this.now(),
      kind: result.status === 'answered' ? 'guide' : 'guide-skip',
      from: '用户',
      to: member?.name ?? '总控',
      text: result.summary || result.reason || `开工前确认：${result.status}`,
    }))
    this.#mutate(state => {
      const item = state.tasks.find(entry => entry.id === taskId)
      if (!item) return
      Object.assign(item, {
        guideQuestions: result.questions ?? [],
        guideAnswers: result.answers ?? [],
        guideStatus: result.status,
        guideSummary: result.summary ?? null,
        guideDone: true,
        thread,
        updatedAt: this.now(),
      })
    })
    this.#log(`guide-${result.status}`, result.summary || result.reason || '开工前确认', { taskId })
  }

  async #workerAndReview(taskId, signal, { instruction = null, skipWorker = false } = {}) {
    let currentInstruction = instruction
    let skip = skipWorker
    for (;;) {
      if (!skip) await this.#runWorker(taskId, signal, currentInstruction)
      skip = false
      currentInstruction = null
      if (signal.aborted) throw new StoppedError()
      const beforeReview = this.getTask(taskId)
      if (!beforeReview) return
      let review
      try {
        const raw = await this.#callRouter(taskId, 'review', signal)
        review = parseReviewDecision(raw)
      } catch (error) {
        if (signal.aborted) throw new StoppedError()
        const message = error instanceof Error ? error.message : String(error)
        this.#updateTask(taskId, {
          status: 'needs_human',
          stage: 'review',
          question: `审查没有完成：${message}。可以再让 Lead 审一次，或接受当前结果。`,
          waitingApproval: false,
          nextAction: null,
          error: null,
        })
        this.#log('review-unavailable', message, { taskId })
        return
      }
      if (signal.aborted) throw new StoppedError()
      const reviewed = this.getTask(taskId)
      if (!reviewed) return
      this.#updateTask(taskId, {
        review,
        reviewDecision: review.decision,
        question: review.question ?? null,
        waitingApproval: false,
      })
      if (review.decision === 'accept') {
        this.#updateTask(taskId, {
          status: 'done',
          outcome: 'completed',
          verified: true,
          resultSummary: review.summary,
          question: null,
          waitingApproval: false,
          nextAction: null,
          error: null,
        })
        this.#log('task-done', review.summary, { taskId })
        return
      }
      if (review.decision === 'needs_human') {
        this.#updateTask(taskId, {
          status: 'needs_human',
          stage: 'review',
          question: review.question,
          waitingApproval: false,
          nextAction: null,
        })
        this.#log('task-needs-human', review.question, { taskId })
        return
      }
      const routes = routesOf(this.state, memberOf(this.state, reviewed.memberId) ?? activeMember(this.state))
      const maxRework = routes.maxRework
      const used = reviewed.reworkCount ?? 0
      if (used < maxRework) {
        const next = used + 1
        this.#updateTask(taskId, {
          status: 'running',
          stage: 'worker',
          review,
          reviewDecision: 'rework',
          reworkCount: next,
          question: null,
          waitingApproval: false,
          nextAction: null,
        })
        currentInstruction = review.feedback
        this.#log('task-rework', `返工 ${next}/${maxRework}：${review.feedback}`, { taskId })
        continue
      }
      this.#updateTask(taskId, {
        status: 'needs_human',
        stage: 'review',
        review,
        reviewDecision: 'rework',
        question: `已达到最多自动返工次数（${maxRework}）。最后一次审查意见：${review.feedback}。可以补充意见再返工一次，或接受当前结果。`,
        waitingApproval: false,
        nextAction: null,
      })
      this.#log('task-rework-limit', review.feedback, { taskId })
      return
    }
  }

  async #runWorker(taskId, signal, instruction) {
    const sessions = this.getSessions?.()
    if (!sessions) throw new Error('引擎没有可用的会话服务')
    let task = this.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    const member = memberOf(this.state, task.memberId) ?? activeMember(this.state)
    const routes = routesOf(this.state, member)
    const workerRoute = task.workerRoute ?? routes.worker
    if (!workerRoute) throw new Error('先选择 Sidekick 模型')
    const ensured = await ensureWorkerSession({ sessions, task, settings: { worker: workerRoute }, cwd: task.workspace })
    if (signal.aborted) {
      try {
        ensured.agent.cancel?.({ kind: 'user' })
      } catch {
        // Already settled.
      }
      throw new StoppedError()
    }
    const agent = ensured.agent
    const sessionId = ensured.sessionId
    const before = agent.session?.snapshotEvents?.() ?? []
    const fromSeq = before.length > 0 ? before[before.length - 1].seq : 0
    this.active.agent = agent
    this.pendingApprovals.set(taskId, new Set())
    const attempts = [...(task.attempts ?? []), {
      startedAt: this.now(),
      endedAt: null,
      sessionId,
      report: '',
    }]
    const attemptIndex = attempts.length - 1
    this.#updateTask(taskId, {
      status: 'running',
      stage: 'worker',
      workerSessionId: sessionId,
      workerStartSeq: fromSeq,
      waitingApproval: false,
      error: null,
      question: null,
      nextAction: null,
      workerInstruction: null,
      attempts,
    })
    task = this.getTask(taskId)
    const brief = buildWorkerBrief({
      task,
      brief: task.brief,
      workspace: task.workspace,
      mode: 'execute',
      instruction,
      member,
    })
    await sendWorkerPrompt(agent, brief)
    await this.#waitForWorker(taskId, agent, signal)
    if (signal.aborted) throw new StoppedError()
    const result = readWorkerResult(agent, fromSeq)
    const latest = this.getTask(taskId)
    if (!latest) return
    const latestAttempts = [...(latest.attempts ?? [])]
    if (latestAttempts[attemptIndex]) {
      latestAttempts[attemptIndex] = {
        ...latestAttempts[attemptIndex],
        endedAt: this.now(),
        report: result.report,
      }
    }
    this.#updateTask(taskId, {
      status: 'reviewing',
      stage: 'review',
      workerReport: result.report,
      workerEvidence: result.evidence,
      workerStartSeq: result.nextSeq,
      attempts: latestAttempts,
      waitingApproval: false,
      error: null,
    })
    this.pendingApprovals.set(taskId, new Set())
    this.#log('worker-finished', `Worker 报告 ${result.report.length} 字`, { taskId })
  }

  async #waitForWorker(taskId, agent, signal) {
    if (typeof agent.whenIdle !== 'function') throw new Error('Worker 会话不支持等待完成')
    const idle = Promise.resolve().then(() => agent.whenIdle()).then(() => 'idle')
    const aborted = new Promise((_, reject) => {
      if (signal.aborted) {
        reject(new StoppedError())
        return
      }
      signal.addEventListener('abort', () => reject(new StoppedError()), { once: true })
    })
    let deadline = this.now() + this.workerTimeoutMs
    let waitingSince = null
    for (;;) {
      if (signal.aborted) throw new StoppedError()
      const waiting = this.getTask(taskId)?.waitingApproval === true
      if (waiting) {
        if (waitingSince === null) waitingSince = this.now()
      } else if (waitingSince !== null) {
        deadline += this.now() - waitingSince
        waitingSince = null
      }
      if (!waiting && this.now() >= deadline) throw new WorkerTimeoutError()
      const tick = new Promise(resolve => {
        const timer = setTimeout(() => resolve('tick'), this.workerPollMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([idle, aborted, tick])
      if (outcome === 'idle') return
    }
  }
}
