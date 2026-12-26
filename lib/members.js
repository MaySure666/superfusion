import { truncate } from './util.js'
import { normalizeMember, routeOf } from './store.js'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function memberOf(state, id) {
  return (state?.members ?? []).find(member => member.id === id) ?? state?.members?.[0] ?? null
}

export function activeMember(state) {
  return memberOf(state, state?.settings?.activeMemberId) ?? memberOf(state, null)
}

/** Resolve the effective model pair for a member, falling back to global settings. */
export function routesOf(state, member) {
  const settings = state?.settings ?? {}
  return {
    lead: routeOf(member?.lead) ?? routeOf(settings.lead),
    worker: routeOf(member?.worker) ?? routeOf(settings.worker),
    maxRework: member?.maxRework !== undefined && member?.maxRework !== null && member?.maxRework !== ''
      && Number.isFinite(Number(member.maxRework))
      ? Math.max(1, Math.min(3, Number(member.maxRework)))
      : (settings.maxRework ?? 2),
    workspace: String(member?.workspace ?? '').trim(),
  }
}

export function threadEntry({ at, kind, from, to, text }) {
  return {
    at,
    kind: String(kind ?? 'note').slice(0, 24),
    from: truncate(from ?? '', 40),
    to: truncate(to ?? '', 40),
    text: truncate(text ?? '', 1000),
  }
}

export function appendThread(task, entry) {
  return [...(Array.isArray(task?.thread) ? task.thread : []), entry].slice(-40)
}

export function createMember(state, input, idFactory, now) {
  const name = String(input?.name ?? '').trim()
  if (!name) return { ok: false, error: '请填写成员名称' }
  if (name.length > 40) return { ok: false, error: '成员名称请精简到 40 字以内' }
  if ((state.members ?? []).length >= 16) return { ok: false, error: '最多支持 16 位成员' }
  const lead = routeOf(input?.lead)
  const worker = routeOf(input?.worker)
  const member = normalizeMember({
    id: idFactory('m'),
    name,
    role: String(input?.role ?? '').trim(),
    lead: lead ?? state.settings.lead,
    worker: worker ?? state.settings.worker,
    workspace: String(input?.workspace ?? '').trim(),
    systemHint: String(input?.systemHint ?? '').trim(),
    maxRework: input?.maxRework ?? state.settings.maxRework ?? 2,
    builtin: false,
    createdAt: now,
    updatedAt: now,
  })
  return { ok: true, member }
}

export function updateMember(state, id, input, now, validRoute) {
  const existing = memberOf(state, id)
  if (!existing || existing.id !== id) return { ok: false, error: '成员不存在' }
  const lead = input?.lead !== undefined ? (input.lead === '' ? null : routeOf(input.lead)) : existing.lead
  const worker = input?.worker !== undefined ? (input.worker === '' ? null : routeOf(input.worker)) : existing.worker
  if ((lead && !validRoute(lead)) || (worker && !validRoute(worker))) {
    return { ok: false, error: '模型线路无效' }
  }
  const name = input?.name !== undefined ? String(input.name).trim() : existing.name
  if (!name || name.length > 40) return { ok: false, error: '成员名称需要 1 到 40 字' }
  const rework = input?.maxRework !== undefined ? Number(input.maxRework) : existing.maxRework
  const maxRework = Number.isFinite(rework) && rework >= 1 && rework <= 3 ? Math.round(rework) : existing.maxRework
  return {
    ok: true,
    member: {
      ...existing,
      name,
      role: input?.role !== undefined ? truncate(input.role, 120) : existing.role,
      lead,
      worker,
      workspace: input?.workspace !== undefined ? truncate(input.workspace, 500) : existing.workspace,
      systemHint: input?.systemHint !== undefined ? truncate(input.systemHint, 600) : existing.systemHint,
      maxRework,
      updatedAt: now,
    },
  }
}

export function deleteMember(state, id) {
  if (state.members.length <= 1) return { ok: false, error: '至少保留一位成员' }
  const existing = memberOf(state, id)
  if (!existing || existing.id !== id) return { ok: false, error: '成员不存在' }
  return { ok: true }
}

export function memberStats(state, memberId) {
  const tasks = state.tasks ?? []
  return {
    total: tasks.filter(task => task.memberId === memberId).length,
    active: tasks.filter(task => ['queued', 'evaluating', 'guiding', 'running', 'reviewing'].includes(task.status) && task.memberId === memberId).length,
    needs: tasks.filter(task => ['needs_approval', 'needs_human', 'failed', 'interrupted'].includes(task.status) && task.memberId === memberId).length,
    schedules: (state.schedules ?? []).filter(schedule => schedule.memberId === memberId).length,
  }
}

export function isObjectInput(value) {
  return isObject(value)
}
