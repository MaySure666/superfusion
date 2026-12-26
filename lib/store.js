import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

export const STATE_VERSION = 2
export const STATE_FORMAT = 'superfusion-state'
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024
export const DEFAULT_MEMBER_ID = 'm-main'

export const DEFAULT_STATE = Object.freeze({
  version: STATE_VERSION,
  settings: {
    lead: null,
    worker: null,
    maxRework: 2,
    activeMemberId: DEFAULT_MEMBER_ID,
    guideEnabled: true,
  },
  members: [],
  schedulesPaused: false,
  schedules: [],
  tasks: [],
  ui: {
    selectedTaskId: null,
    selectedScheduleId: null,
    pendingDeleteScheduleId: null,
    selectedMemberId: null,
    expandedProvider: '',
    assignTarget: 'lead',
    taskFilterMemberId: '',
    scheduleMemberId: '',
  },
  events: [],
})

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const str = value => typeof value === 'string' ? value.trim() : ''

export function routeOf(value) {
  if (!isObject(value)) return null
  const provider = str(value.provider)
  const model = str(value.model)
  if (!provider || !model) return null
  return { provider, model }
}

function textOf(value, max = 2000) {
  const text = str(value)
  return text.length > max ? text.slice(0, max) : text
}

function idOf(value, prefix) {
  const id = str(value)
  return id.length > 0 && id.length <= 80 ? id : prefix
}

function defaultMember(settings) {
  return {
    id: DEFAULT_MEMBER_ID,
    name: '总控',
    role: '默认统筹与执行',
    lead: routeOf(settings?.lead),
    worker: routeOf(settings?.worker),
    workspace: '',
    systemHint: '',
    maxRework: 2,
    builtin: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

export function normalizeMember(raw, fallback = null) {
  if (!isObject(raw)) return fallback ?? defaultMember(null)
  const rework = Number(raw.maxRework ?? fallback?.maxRework ?? 2)
  return {
    id: idOf(raw.id, fallback?.id ?? DEFAULT_MEMBER_ID),
    name: textOf(raw.name || fallback?.name || '未命名成员', 40),
    role: textOf(raw.role ?? fallback?.role ?? '', 120),
    lead: routeOf(raw.lead) ?? routeOf(fallback?.lead),
    worker: routeOf(raw.worker) ?? routeOf(fallback?.worker),
    workspace: textOf(raw.workspace ?? fallback?.workspace ?? '', 500),
    systemHint: textOf(raw.systemHint ?? fallback?.systemHint ?? '', 600),
    maxRework: Number.isFinite(rework) ? Math.min(3, Math.max(1, Math.round(rework))) : 2,
    builtin: raw.builtin === true,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
  }
}

export function normalizeState(raw) {
  const state = structuredClone(DEFAULT_STATE)
  if (!isObject(raw)) {
    state.members = [defaultMember(null)]
    return state
  }
  state.version = STATE_VERSION
  if (isObject(raw.settings)) {
    state.settings.lead = routeOf(raw.settings.lead)
    state.settings.worker = routeOf(raw.settings.worker)
    const rework = Number(raw.settings.maxRework)
    state.settings.maxRework = Number.isFinite(rework) ? Math.min(3, Math.max(1, Math.round(rework))) : 2
    state.settings.guideEnabled = raw.settings.guideEnabled !== false
  }

  const members = Array.isArray(raw.members)
    ? raw.members.filter(isObject).map(item => normalizeMember(item)).filter(item => item.id)
    : []
  const seen = new Set()
  const unique = []
  for (const member of members) {
    if (seen.has(member.id)) continue
    seen.add(member.id)
    unique.push(member)
  }
  if (unique.length === 0) {
    unique.push(defaultMember(state.settings))
  }
  state.members = unique.slice(0, 16).map(member => (
    member.builtin ? { ...member, maxRework: state.settings.maxRework } : member
  ))
  const active = str(raw.settings?.activeMemberId)
  state.settings.activeMemberId = state.members.some(member => member.id === active)
    ? active
    : state.members[0].id

  state.schedulesPaused = raw.schedulesPaused === true
  state.schedules = Array.isArray(raw.schedules) ? raw.schedules.filter(isObject).map(schedule => {
    const memberId = str(schedule.memberId)
    return {
      ...schedule,
      memberId: state.members.some(member => member.id === memberId) ? memberId : state.settings.activeMemberId,
    }
  }) : []
  state.tasks = Array.isArray(raw.tasks) ? raw.tasks.filter(isObject).map(task => {
    const memberId = str(task.memberId)
    const resolved = state.members.find(member => member.id === memberId)
      ?? state.members.find(member => member.id === state.settings.activeMemberId)
      ?? state.members[0]
    return {
      ...task,
      memberId: resolved.id,
      memberName: textOf(task.memberName || resolved.name, 40),
      memberRole: textOf(task.memberRole || resolved.role, 120),
      guideQuestions: Array.isArray(task.guideQuestions) ? task.guideQuestions.filter(isObject).slice(0, 3) : [],
      guideAnswers: Array.isArray(task.guideAnswers) ? task.guideAnswers.filter(isObject).slice(0, 3) : [],
      thread: Array.isArray(task.thread) ? task.thread.filter(isObject).slice(-40) : [],
    }
  }) : []
  state.events = Array.isArray(raw.events) ? raw.events.filter(isObject) : []
  if (isObject(raw.ui)) {
    state.ui.selectedTaskId = typeof raw.ui.selectedTaskId === 'string' ? raw.ui.selectedTaskId : null
    state.ui.selectedScheduleId = typeof raw.ui.selectedScheduleId === 'string' ? raw.ui.selectedScheduleId : null
    state.ui.pendingDeleteScheduleId = typeof raw.ui.pendingDeleteScheduleId === 'string' ? raw.ui.pendingDeleteScheduleId : null
    state.ui.selectedMemberId = typeof raw.ui.selectedMemberId === 'string' ? raw.ui.selectedMemberId : null
    state.ui.expandedProvider = typeof raw.ui.expandedProvider === 'string' ? raw.ui.expandedProvider : ''
    state.ui.assignTarget = raw.ui.assignTarget === 'worker' ? 'worker' : 'lead'
    state.ui.taskFilterMemberId = typeof raw.ui.taskFilterMemberId === 'string' ? raw.ui.taskFilterMemberId : ''
    state.ui.scheduleMemberId = typeof raw.ui.scheduleMemberId === 'string' ? raw.ui.scheduleMemberId : state.settings.activeMemberId
  } else {
    state.ui.scheduleMemberId = state.settings.activeMemberId
  }
  return state
}

export function exportPayload(state) {
  return {
    format: STATE_FORMAT,
    schema: STATE_VERSION,
    exportedAt: new Date().toISOString(),
    state: normalizeState(state),
  }
}

export function parseImport(text) {
  const raw = String(text ?? '').trim()
  if (!raw) throw new Error('先填写要导入的内容或文件路径')
  if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_BYTES) throw new Error('导入内容超过 2 MiB')
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    throw new Error('导入内容不是合法的 JSON')
  }
  if (!isObject(payload)) throw new Error('导入内容格式不对')
  if (payload.format === STATE_FORMAT || payload.state) {
    if (payload.format !== STATE_FORMAT) throw new Error('这不是超融的状态备份文件')
    const schema = Number(payload.schema ?? 1)
    if (!Number.isFinite(schema) || schema < 1 || schema > STATE_VERSION) {
      throw new Error('不支持的备份版本')
    }
    if (!isObject(payload.state)) throw new Error('备份文件里缺少状态数据')
    return normalizeState(payload.state)
  }
  if (!Array.isArray(payload.tasks) && !Array.isArray(payload.members) && !isObject(payload.settings)) {
    throw new Error('导入内容不是超融的状态数据')
  }
  return normalizeState(payload)
}

export class StateStore {
  constructor(filePath) {
    this.filePath = filePath
    this.state = normalizeState(null)
    this.loadError = undefined
  }

  load() {
    this.loadError = undefined
    if (!existsSync(this.filePath)) {
      this.state = normalizeState(null)
      return this.state
    }
    try {
      this.state = normalizeState(JSON.parse(readFileSync(this.filePath, 'utf8')))
    } catch (error) {
      const backup = `${this.filePath}.bad-${Date.now()}`
      try {
        renameSync(this.filePath, backup)
        this.loadError = `状态文件损坏，已保留备份：${backup}`
      } catch {
        this.loadError = `状态文件损坏，无法读取：${String(error?.message ?? error)}`
      }
      this.state = normalizeState(null)
    }
    return this.state
  }

  prune() {
    this.state.tasks = this.state.tasks.slice(-30)
    this.state.events = this.state.events.slice(-100)
    for (const task of this.state.tasks) {
      if (Array.isArray(task.thread)) task.thread = task.thread.slice(-40)
    }
  }

  save() {
    this.prune()
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const temp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, this.filePath)
    chmodSync(this.filePath, 0o600)
  }

  update(fn) {
    const next = fn(this.state)
    this.state = normalizeState(next ?? this.state)
    this.save()
    return this.state
  }

  backup(tag = 'bak') {
    if (!existsSync(this.filePath)) return null
    const dest = `${this.filePath}.${tag}-${Date.now()}`
    copyFileSync(this.filePath, dest)
    chmodSync(dest, 0o600)
    return dest
  }

  exportToFile() {
    const dir = join(dirname(this.filePath), 'exports')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `state-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    const body = `${JSON.stringify(exportPayload(this.state), null, 2)}\n`
    writeFileSync(file, body, { mode: 0o600 })
    chmodSync(file, 0o600)
    return file
  }

  importFromText(text) {
    const next = parseImport(text)
    const backup = this.backup('bak')
    this.state = next
    this.save()
    return { state: this.state, backup }
  }

  importFromFile(path) {
    const target = str(path)
    if (!target) throw new Error('请填写备份文件路径')
    if (target.length > 1000) throw new Error('路径太长')
    const size = statSync(target).size
    if (size > MAX_IMPORT_BYTES) throw new Error('备份文件超过 2 MiB')
    return this.importFromText(readFileSync(target, 'utf8'))
  }
}
