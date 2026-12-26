import { encodeRoute, truncate } from './util.js'
import { memberOf, memberStats, routesOf } from './members.js'

export const PANEL_ACTION_IDS = [
  'openTask',
  'openSchedule',
  'openMember',
  'approveTask',
  'ignoreTask',
  'stopTask',
  'retryTask',
  'acceptResult',
  'copyResult',
  'insertResult',
  'copySession',
  'submitHuman',
  'startTask',
  'addSchedule',
  'saveSettings',
  'toggleSchedule',
  'runScheduleNow',
  'requestDeleteSchedule',
  'deleteSchedule',
  'toggleSchedulesPaused',
  'pickLead',
  'pickWorker',
  'toggleChannel',
  'assignTarget',
  'pickMemberModel',
  'setActiveMember',
  'addMember',
  'editMember',
  'removeMember',
  'handoffToMember',
  'assignTaskMember',
  'pickTaskMember',
  'pickScheduleMember',
  'assignScheduleMember',
  'setGuideEnabled',
  'exportState',
  'importState',
]

const NEEDS = new Set(['needs_approval', 'needs_human', 'failed', 'interrupted'])
const ACTIVE = new Set(['queued', 'evaluating', 'guiding', 'running', 'reviewing'])
const RECENT = new Set(['done', 'stopped'])
const DATA_BUDGET_BYTES = 31 * 1024
const TRIM_ORDER = [
  ['detailResult', 1200],
  ['detailReport', 1000],
  ['detailBrief', 800],
  ['detailReview', 800],
  ['detailThread', 600],
  ['detailGuide', 400],
  ['detailError', 400],
  ['dataPath', 160],
  ['settingsHint', 160],
  ['statusLine', 160],
]

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function clipBytes(text, maxBytes) {
  const value = String(text ?? '')
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let out = ''
  let used = 0
  for (const char of value) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size + 3 > maxBytes) break
    out += char
    used += size
  }
  return `${out}…`
}

function enforceDataBudget(snapshot, limit = DATA_BUDGET_BYTES) {
  let scale = 1
  for (let round = 0; round < 8 && jsonBytes(snapshot) >= limit; round += 1) {
    for (const [key, cap] of TRIM_ORDER) {
      if (typeof snapshot[key] === 'string') {
        snapshot[key] = clipBytes(snapshot[key], Math.max(80, Math.floor(cap * scale)))
      }
    }
    for (const key of [
      'leadItems', 'workerItems', 'channelModelItems', 'modelOptions',
      'needsYouItems', 'activeItems', 'recentItems', 'channelItems',
    ]) {
      if (Array.isArray(snapshot[key]) && snapshot[key].length > 4) {
        snapshot[key] = snapshot[key].slice(0, Math.max(4, Math.floor(snapshot[key].length * 0.6)))
      }
    }
    scale *= 0.6
  }
  return snapshot
}

function isoTime(ms) {
  if (!Number.isFinite(ms)) return '—'
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    })
  } catch {
    return '—'
  }
}

function routeLabel(route, models) {
  if (!route) return '未选择'
  const value = encodeRoute(route)
  const found = Array.isArray(models) ? models.find(item => item?.value === value) : undefined
  if (found?.label) return found.label
  return `${route.provider} / ${route.model}`
}

function sourceLabel(task) {
  if (task.source?.kind === 'schedule') {
    return `定时：${task.source.scheduleName || task.source.scheduleId || '未命名'}`
  }
  return '手动'
}

function outcomeLabel(task) {
  switch (task.outcome) {
    case 'completed': return '完成（Lead 审查通过）'
    case 'user_accepted': return '用户接受（未完成自动验证）'
    case 'answered': return 'Lead 直接回答'
    case 'ignored': return '已忽略'
    case 'skipped': return '已跳过'
    default: return '完成'
  }
}

function statusLabel(task) {
  if (!task) return '未选择任务'
  if (task.status === 'done') return outcomeLabel(task)
  if (task.status === 'needs_approval') return '待你批准'
  if (task.status === 'needs_human') return task.stage === 'eval' ? '需要你补充' : '需要你处理'
  if (task.status === 'guiding') return '等待开工前提问'
  if (task.status === 'running') return task.waitingApproval ? 'Sidekick 执行中 · 等待你批准' : 'Sidekick 执行中'
  if (task.status === 'reviewing') return 'Lead 审查中'
  if (task.status === 'evaluating') return 'Lead 研判中'
  if (task.status === 'queued') return '排队中'
  if (task.status === 'failed') return '失败'
  if (task.status === 'stopped') return '已停止'
  if (task.status === 'interrupted') return '已中断'
  return task.status || '未知状态'
}

function statusTone(task) {
  if (!task) return 'muted'
  if (task.status === 'done') {
    return ['completed', 'answered'].includes(task.outcome) ? 'good'
      : task.outcome === 'user_accepted' ? 'info' : 'muted'
  }
  if (task.status === 'needs_approval' || task.status === 'needs_human') return 'warn'
  if (task.status === 'failed') return 'bad'
  if (ACTIVE.has(task.status)) return 'info'
  return 'muted'
}

function needsPreview(task) {
  if (task.status === 'needs_approval') return '看简报后批准，或忽略'
  if (task.status === 'needs_human') return task.question || '需要你决定'
  if (task.status === 'interrupted') return '引擎重启中断，可继续'
  if (task.status === 'failed') return task.error || '可重试'
  return ''
}

function needsTone(task) {
  if (task.status === 'failed') return 'bad'
  if (task.status === 'interrupted') return 'info'
  return 'warn'
}

function taskItem(task) {
  return {
    title: truncate(task.title || task.text || '未命名任务', 60),
    subtitle: truncate(`${task.memberName ? `${task.memberName} · ` : ''}${needsPreview(task)}`, 100),
    trailing: truncate(statusLabel(task), 16),
    tone: needsTone(task),
    action: { id: 'openTask', args: { taskId: task.id } },
  }
}

function activeItem(task) {
  const subtitle = task.status === 'running' && task.waitingApproval
    ? 'Worker 正在等待你在 App 里批准'
    : task.status === 'guiding'
      ? '开工前提问卡片已发出，等待你确认'
      : truncate(taskBriefLine(task), 100)
  return {
    title: truncate(task.title || '未命名任务', 60),
    subtitle: subtitle || '进行中',
    trailing: truncate(statusLabel(task), 16),
    tone: 'info',
    action: { id: 'openTask', args: { taskId: task.id } },
  }
}

function recentItem(task) {
  const detail = task.resultSummary || task.error || ''
  return {
    title: truncate(task.title || task.text || '未命名任务', 60),
    subtitle: truncate(`${task.memberName ? `${task.memberName} · ` : ''}${detail}`, 100),
    trailing: truncate(statusLabel(task), 16),
    tone: statusTone(task),
    action: { id: 'openTask', args: { taskId: task.id } },
  }
}

function placeholder(text, icon = 'info') {
  return [{ title: text, subtitle: '', trailing: '', icon, tone: 'muted' }]
}

function taskBriefLine(task) {
  if (task.status === 'guiding') return '等待开工前提问卡片'
  if (task.status === 'evaluating') return 'Lead 正在研判需求'
  if (task.status === 'reviewing') return 'Lead 正在审查 Worker 的报告'
  if (task.status === 'queued') return '排队等待执行'
  if (task.brief) return task.brief
  if (task.text) return task.text
  return ''
}

function stepsOf(task) {
  if (!task) return []
  const evalStatus = task.decision
    ? 'done'
    : task.status === 'failed' && task.stage === 'eval'
      ? 'failed'
      : (task.status === 'needs_human' && task.stage === 'eval') || task.status === 'evaluating'
        ? 'current'
        : 'todo'
  const workerStatus = task.workerReport
    ? 'done'
    : task.status === 'failed' && task.stage === 'worker'
      ? 'failed'
      : task.status === 'running' || (task.status === 'needs_human' && task.stage === 'worker')
        ? 'current'
        : 'todo'
  const reviewStatus = task.outcome === 'completed'
    ? 'done'
    : task.outcome === 'user_accepted'
      ? 'current'
      : task.reviewDecision === 'rework'
        ? 'failed'
        : task.status === 'reviewing' || (task.status === 'needs_human' && task.stage === 'review')
          ? 'current'
          : 'todo'
  return [
    { label: 'Lead 研判', status: evalStatus },
    { label: '开工前确认', status: task.guideDone ? (task.guideStatus === 'answered' ? 'done' : 'todo') : task.status === 'guiding' ? 'current' : 'todo' },
    { label: 'Sidekick 执行', status: workerStatus },
    { label: 'Lead 审查', status: reviewStatus },
  ]
}

function reviewText(task) {
  if (!task) return '—'
  if (task.review) {
    if (task.reviewDecision === 'accept') return task.review.summary || '—'
    if (task.reviewDecision === 'rework') return task.review.feedback || '—'
    return task.review.question || task.review.summary || '—'
  }
  if (task.reviewRaw) return `审查原文：${task.reviewRaw}`
  return '—'
}

function detailActions(task) {
  if (!task) return []
  const items = []
  const add = (label, id, icon, style) => {
    if (items.length >= 4) return
    items.push({
      label,
      icon,
      ...(style ? { style } : {}),
      action: { id, args: { taskId: task.id } },
    })
  }
  if (task.status === 'needs_approval') {
    add('批准执行', 'approveTask', 'play', 'primary')
    add('忽略', 'ignoreTask', 'remove')
  } else if (task.status === 'needs_human') {
    if (task.stage === 'review' && task.workerReport) add('接受当前结果', 'acceptResult', 'check')
    add('停止', 'stopTask', 'stop')
  } else if (['failed', 'interrupted', 'stopped'].includes(task.status)) {
    add(task.status === 'interrupted' ? '继续' : '重试', 'retryTask', 'refresh', 'primary')
  } else if (ACTIVE.has(task.status)) {
    add('停止', 'stopTask', 'stop')
  } else if (task.status === 'done') {
    if (task.resultSummary || task.answer) {
      add('复制结果', 'copyResult', 'copy')
      add('放进输入框', 'insertResult', 'edit')
    }
  }
  if (task.workerSessionId && items.length < 4) add('复制会话 id', 'copySession', 'copy')
  return items
}

function noteOptions(task) {
  if (!task) {
    return { options: [{ label: '先选择任务', value: 'none' }], hint: '点上面的任务查看详情。' }
  }
  if (task.status === 'needs_approval') {
    return { options: [{ label: '先用上面的按钮批准或忽略', value: 'none' }], hint: '待批准任务不需要补充。' }
  }
  if (task.status === 'guiding') {
    return { options: [{ label: '等待提问卡片回答', value: 'none' }], hint: '在 dsh-go 的原生提问卡片里选择或跳过。' }
  }
  if (task.status === 'needs_human') {
    if (task.stage === 'eval') {
      return {
        options: [{ label: '提交补充并重新研判', value: 'eval' }],
        hint: '写下 Lead 追问的答案。',
      }
    }
    if (task.stage === 'review') {
      return {
        options: [
          { label: '再让 Lead 审一次', value: 'review' },
          { label: '补充意见再返工一次', value: 'rework' },
        ],
        hint: '可以直接再审，或写下返工意见；也可以接受当前结果。',
      }
    }
    return {
      options: [{ label: '继续执行', value: 'worker' }],
      hint: '可补充一句说明再继续。',
    }
  }
  if (['failed', 'interrupted', 'stopped'].includes(task.status)) {
    const mode = task.stage === 'eval' ? 'eval' : task.stage === 'review' ? 'review' : 'worker'
    return {
      options: [{ label: '带补充继续', value: mode }],
      hint: '也可以直接用上面的“继续/重试”按钮。',
    }
  }
  return {
    options: [{ label: '当前不需要补充', value: 'none' }],
    hint: '任务运行中或已经结束。',
  }
}

function detailMeta(task, models, settings) {
  if (!task) return []
  const rows = [
    ['成员', task.memberName || '总控'],
    ['来源', sourceLabel(task)],
    ['工作目录', task.workspace || '—'],
    ['Lead', routeLabel(task.leadRoute ?? settings?.lead ?? null, models)],
    ['Sidekick', routeLabel(task.workerRoute ?? settings?.worker ?? null, models)],
    ['开始', isoTime(task.createdAt)],
  ]
  if (task.waitingApproval) rows.push(['审批', '等待你在 App 里批准'])
  if (task.workerSessionId) rows.push(['执行会话', task.workerSessionId])
  return rows.map(([label, value]) => [label, truncate(value, 120)])
}

function guideText(task) {
  if (!task || !task.guideDone) return '—'
  return truncate(task.guideSummary || task.guideStatus || '—', 800)
}

function threadText(task) {
  if (!task || !Array.isArray(task.thread) || task.thread.length === 0) return '—'
  return truncate(task.thread.slice(-8).map(entry =>
    `${isoTime(entry.at)} ${entry.from || '成员'}→${entry.to || '成员'}：${entry.text}`).join('\n'), 1400)
}

function scheduleModeLabel(schedule) {
  return schedule.mode === 'execute' ? '允许执行' : '仅记录，先批准'
}

function scheduleItem(schedule, members) {
  const member = memberOf({ members }, schedule.memberId)
  return {
    title: truncate(schedule.name || '未命名计划', 60),
    subtitle: `${member?.name || '总控'} · ${scheduleModeLabel(schedule)} · 下次 ${isoTime(schedule.nextRunAt)}`,
    trailing: schedule.enabled ? '启用' : '暂停',
    tone: schedule.enabled ? 'info' : 'muted',
    action: { id: 'openSchedule', args: { scheduleId: schedule.id } },
  }
}

function scheduleDetail(schedule, pendingDelete, state) {
  if (!schedule) {
    return {
      title: '未选择计划',
      meta: [],
      actions: [],
      hint: '点上面的计划查看详情。',
    }
  }
  const members = Array.isArray(state?.members) ? state.members : []
  const member = memberOf({ members }, schedule.memberId)
  const actions = [
    {
      label: schedule.enabled ? '暂停计划' : '启用计划',
      icon: schedule.enabled ? 'pause' : 'play',
      action: { id: 'toggleSchedule', args: { scheduleId: schedule.id } },
    },
    {
      label: '立即运行',
      icon: 'play',
      style: 'primary',
      action: { id: 'runScheduleNow', args: { scheduleId: schedule.id } },
    },
    {
      label: pendingDelete ? '确认删除' : '删除计划',
      icon: 'delete',
      action: {
        id: pendingDelete ? 'deleteSchedule' : 'requestDeleteSchedule',
        args: { scheduleId: schedule.id },
      },
    },
  ]
  if (members.length > 1) {
    const next = members.find(item => item.id !== schedule.memberId)
    if (next) {
      actions.push({
        label: `改派给 ${truncate(next.name, 8)}`,
        icon: 'team',
        action: { id: 'assignScheduleMember', args: { scheduleId: schedule.id, memberId: next.id } },
      })
    }
  }
  return {
    title: truncate(schedule.name || '未命名计划', 60),
    meta: [
      ['成员', member?.name || '总控'],
      ['模式', scheduleModeLabel(schedule)],
      ['间隔', `${schedule.intervalMinutes} 分钟`],
      ['工作目录', truncate(schedule.workspace || '—', 120)],
      ['下次', isoTime(schedule.nextRunAt)],
      ['上次', schedule.lastRunAt ? isoTime(schedule.lastRunAt) : '—'],
    ],
    actions,
    hint: pendingDelete ? '再点一次“确认删除”才会删除这个计划。' : '删除计划不会删除已经创建的 Worker 会话。',
  }
}

function modelItems(models, selectedRoute, actionId, roleLabel) {
  if (!Array.isArray(models) || models.length === 0) return placeholder('还没有可用模型', 'model')
  const selected = selectedRoute ? encodeRoute(selectedRoute) : ''
  return models.slice(0, 24).map(model => ({
    title: truncate(model.label, 60),
    subtitle: truncate(`点一下设为 ${roleLabel} · ${model.value}`, 100),
    trailing: selected && model.value === selected ? '当前' : '',
    tone: selected && model.value === selected ? 'good' : 'muted',
    icon: selected && model.value === selected ? 'check' : 'model',
    action: { id: actionId, args: { route: model.value } },
  }))
}

function memberOptions(members) {
  return (members ?? []).slice(0, 8).map(member => ({ label: truncate(member.name, 24), value: member.id }))
}

function memberItems(state, models) {
  return (state.members ?? []).slice(0, 16).map(member => {
    const routes = routesOf(state, member)
    const stats = memberStats(state, member.id)
    const lead = routeLabel(routes.lead, models)
    const worker = routeLabel(routes.worker, models)
    return {
      title: truncate(`${member.name}${member.id === state.settings.activeMemberId ? ' · 当前' : ''}`, 50),
      subtitle: truncate(`${member.role || '未写职责'} · Lead ${lead} / Sidekick ${worker}`, 100),
      trailing: `${stats.active} 进行 · ${stats.needs} 待办`,
      tone: member.id === state.settings.activeMemberId ? 'good' : 'muted',
      icon: member.id === state.settings.activeMemberId ? 'check' : 'team',
      action: { id: 'openMember', args: { memberId: member.id } },
    }
  })
}

function memberDetail(state, models) {
  const members = Array.isArray(state?.members) ? state.members : []
  const tasks = Array.isArray(state?.tasks) ? state.tasks : []
  const ui = state?.ui ?? {}
  const settings = state?.settings ?? {}
  const selected = memberOf({ members }, ui.selectedMemberId) ?? memberOf({ members }, settings.activeMemberId)
  if (!selected) return { title: '未选择成员', meta: [], actions: [], hint: '点上面的成员查看详情。', routes: '—' }
  const routes = routesOf({ members, settings }, selected)
  const stats = memberStats({ members, tasks, schedules: state?.schedules ?? [] }, selected.id)
  const actions = []
  if (selected.id !== settings.activeMemberId) {
    actions.push({
      label: '设为当前成员', icon: 'check', style: 'primary',
      action: { id: 'setActiveMember', args: { memberId: selected.id } },
    })
  }
  if (ui.selectedTaskId && tasks.some(task => task.id === ui.selectedTaskId && task.memberId !== selected.id)) {
    actions.push({
      label: '改派选中任务', icon: 'team',
      action: { id: 'assignTaskMember', args: { memberId: selected.id, taskId: ui.selectedTaskId } },
    })
  }
  if (members.length > 1) {
    actions.push({
      label: '删除成员', icon: 'delete',
      action: { id: 'removeMember', args: { memberId: selected.id } },
    })
  }
  return {
    title: truncate(selected.name, 60),
    meta: [
      ['职责', selected.role || '—'],
      ['进行中', `${stats.active} 个`],
      ['待处理', `${stats.needs} 个`],
      ['定时计划', `${stats.schedules} 个`],
      ['工作目录', selected.workspace || '跟随当前目录'],
    ],
    actions,
    routes: `Lead：${routeLabel(routes.lead, models)} · Sidekick：${routeLabel(routes.worker, models)}`,
    hint: '在“设置”页展开渠道为当前成员选模型；交接会在任务详情保留完整记录。',
  }
}

function channelItems(channels, state, models) {
  if (!Array.isArray(channels) || channels.length === 0) return placeholder('还没有可用渠道', 'model')
  const active = memberOf(state, state.settings.activeMemberId)
  const routes = routesOf(state, active)
  const leadValue = routes.lead ? encodeRoute(routes.lead) : ''
  const workerValue = routes.worker ? encodeRoute(routes.worker) : ''
  return channels.map(channel => {
    const expanded = channel.provider === state.ui.expandedProvider
    const marks = []
    if (channel.models.some(model => model.value === leadValue)) marks.push('Lead')
    if (channel.models.some(model => model.value === workerValue)) marks.push('Sidekick')
    return {
      title: truncate(channel.name, 60),
      subtitle: `${channel.count} 个模型 · 点一下${expanded ? '收起' : '展开'}`,
      trailing: expanded ? '展开中' : marks.join('/') || '收起',
      tone: expanded || marks.length > 0 ? 'good' : 'muted',
      icon: expanded ? 'collapse' : 'expand',
      action: { id: 'toggleChannel', args: { provider: channel.provider } },
    }
  })
}

function channelModelItems(channels, state) {
  const expanded = (channels ?? []).find(channel => channel.provider === state.ui.expandedProvider)
  if (!expanded) return placeholder('点上面的渠道展开模型', 'model')
  const active = memberOf(state, state.settings.activeMemberId)
  const routes = routesOf(state, active)
  const leadValue = routes.lead ? encodeRoute(routes.lead) : ''
  const workerValue = routes.worker ? encodeRoute(routes.worker) : ''
  const target = state.ui.assignTarget === 'worker' ? 'Sidekick' : 'Lead'
  return expanded.models.slice(0, 24).map(model => {
    const marks = []
    if (model.value === leadValue) marks.push('Lead')
    if (model.value === workerValue) marks.push('Sidekick')
    return {
      title: truncate(model.label, 60),
      subtitle: truncate(`设为 ${active?.name ?? '当前成员'} 的 ${target} · ${model.value}`, 100),
      trailing: marks.join('/') || '',
      tone: marks.length > 0 ? 'good' : 'muted',
      icon: marks.length > 0 ? 'check' : 'model',
      action: { id: 'pickMemberModel', args: { route: model.value } },
    }
  })
}

export function buildSnapshot({
  state,
  cwd = '',
  models = [],
  channels = [],
  engineReady = true,
  loadError = undefined,
  dataPath = '',
  now = Date.now(),
}) {
  const tasks = Array.isArray(state?.tasks) ? state.tasks : []
  const schedules = Array.isArray(state?.schedules) ? state.schedules : []
  const members = Array.isArray(state?.members) ? state.members : []
  const settings = state?.settings ?? {}
  const ui = state?.ui ?? {}
  const active = memberOf({ members, settings }, settings.activeMemberId)
  const selectedTask = tasks.find(task => task.id === ui.selectedTaskId) ?? null
  const selectedSchedule = schedules.find(item => item.id === ui.selectedScheduleId) ?? null
  const needs = tasks.filter(task => NEEDS.has(task.status))
    .sort((a, b) => {
      const rank = { needs_approval: 0, needs_human: 1, interrupted: 2, failed: 3 }
      return (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
  const activeTasks = tasks.filter(task => ACTIVE.has(task.status))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const recent = tasks.filter(task => RECENT.has(task.status))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, 5)
  const routes = routesOf({ members, settings }, active)
  const configured = Boolean(routes.lead && routes.worker)
  const leadLabel = routeLabel(routes.lead, models)
  const workerLabel = routeLabel(routes.worker, models)
  let topTone = 'warn'
  let statusLine
  if (!engineReady) {
    statusLine = '引擎的模型或会话服务还没准备好，稍后再试。'
  } else if (!configured) {
    statusLine = models.length === 0
      ? '先选择 Lead 和 Sidekick 模型；现在还没有可用线路。'
      : '先选择 Lead 和 Sidekick 模型。'
  } else {
    const parts = [`${active?.name ?? '总控'} · Lead：${leadLabel}`, `Sidekick：${workerLabel}`]
    if (members.length > 1) parts.push(`${members.length} 位成员`)
    if (activeTasks.length > 0) parts.push(`${activeTasks.length} 个进行中`)
    if (needs.length > 0) parts.push(`${needs.length} 个待处理`)
    if (state.schedulesPaused) parts.push('定时已暂停')
    statusLine = parts.join(' · ')
    topTone = needs.length > 0 || state.schedulesPaused ? 'warn' : activeTasks.length > 0 ? 'info' : 'good'
  }
  if (loadError) statusLine = `${statusLine} · ${loadError}`
  const note = noteOptions(selectedTask)
  const detail = selectedTask
    ? {
      title: truncate(selectedTask.title || selectedTask.text || '任务详情', 80),
      status: statusLabel(selectedTask),
      tone: statusTone(selectedTask),
      steps: stepsOf(selectedTask),
      meta: detailMeta(selectedTask, models, settings),
      brief: truncate(selectedTask.brief || '—', 2000),
      guide: guideText(selectedTask),
      report: truncate(selectedTask.workerReport || '—', 2500),
      review: truncate(reviewText(selectedTask), 2000),
      result: truncate(selectedTask.resultSummary || selectedTask.answer || '—', 3000),
      thread: threadText(selectedTask),
      error: truncate(
        selectedTask.waitingApproval
          ? 'Worker 正在等待你在 App 里批准。'
          : selectedTask.question || selectedTask.error || '',
        1000,
      ),
      actions: detailActions(selectedTask),
    }
    : {
      title: '任务详情',
      status: '未选择任务',
      tone: 'muted',
      steps: [],
      meta: [],
      brief: '—',
      guide: '—',
      report: '—',
      review: '—',
      result: '—',
      thread: '—',
      error: '',
      actions: [],
    }
  const scheduleDetailView = scheduleDetail(selectedSchedule, ui.pendingDeleteScheduleId === selectedSchedule?.id, state)
  const sortedSchedules = [...schedules].sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0)).slice(0, 10)
  const memberDetailView = memberDetail(state, models)
  const options = memberOptions(members)
  const taskMemberChoice = options.some(item => item.value === ui.taskMemberChoice)
    ? ui.taskMemberChoice
    : (settings.activeMemberId || options[0]?.value || '')
  const scheduleMemberChoice = options.some(item => item.value === ui.scheduleMemberId)
    ? ui.scheduleMemberId
    : (settings.activeMemberId || options[0]?.value || '')
  return enforceDataBudget({
    statusLine: truncate(statusLine, 240),
    statusTone: topTone,
    leadLabel: `Lead 当前：${leadLabel}`,
    workerLabel: `Sidekick 当前：${workerLabel}`,
    leadItems: modelItems(models, routes.lead, 'pickLead', 'Lead'),
    workerItems: modelItems(models, routes.worker, 'pickWorker', 'Sidekick'),
    needsYouTitle: `需要你处理（${needs.length}）`,
    needsYouItems: needs.length > 0 ? needs.slice(0, 8).map(taskItem) : placeholder('没有待处理事项', 'check'),
    activeTitle: `进行中（${activeTasks.length}）`,
    activeItems: activeTasks.length > 0 ? activeTasks.slice(0, 8).map(activeItem) : placeholder('没有进行中的任务', 'clock'),
    recentTitle: '最近',
    recentItems: recent.length > 0 ? recent.map(recentItem) : placeholder('还没有完成任务', 'archive'),
    detailTitle: detail.title,
    detailStatus: detail.status,
    detailTone: detail.tone,
    detailSteps: detail.steps,
    detailMeta: detail.meta,
    detailBriefLabel: '简报',
    detailBrief: detail.brief,
    detailGuideLabel: '开工前确认',
    detailGuide: detail.guide,
    detailReportLabel: 'Worker 报告',
    detailReport: detail.report,
    detailReviewLabel: '审查',
    detailReview: detail.review,
    detailResultLabel: '结果',
    detailResult: detail.result,
    detailThreadLabel: '协作记录',
    detailThread: detail.thread,
    detailError: detail.error,
    detailActions: detail.actions,
    noteModeOptions: note.options,
    noteMode: note.options[0]?.value ?? 'none',
    note: '',
    noteHint: note.hint,
    taskText: '',
    taskCwd: '',
    memberOptions: options,
    taskMemberChoice,
    scheduleMemberChoice,
    handoffNote: '',
    memberStatus: `当前 ${members.length} 位成员 · 点成员档案可切换、改派或交接`,
    memberItems: memberItems(state, models),
    memberDetailTitle: memberDetailView.title,
    memberDetailMeta: memberDetailView.meta,
    memberDetailActions: memberDetailView.actions,
    memberDetailRoutes: memberDetailView.routes,
    memberDetailHint: memberDetailView.hint,
    memberName: '',
    memberRole: '',
    editMemberName: memberDetailView.title === '未选择成员' ? '' : memberDetailView.title,
    editMemberRole: memberDetailView.meta[0]?.[1] === '—' ? '' : (memberDetailView.meta[0]?.[1] ?? ''),
    editMemberWorkspace: '',
    editMemberHint: '',
    scheduleStatus: schedules.length === 0
      ? '还没有定时任务'
      : state.schedulesPaused
        ? `定时任务已暂停（${schedules.length} 个）`
        : `定时任务 ${schedules.length} 个 · 到点运行`,
    scheduleTone: schedules.length === 0 ? 'muted' : state.schedulesPaused ? 'warn' : 'info',
    scheduleGlobalActions: [{
      label: state.schedulesPaused ? '恢复全部定时' : '暂停全部定时',
      icon: state.schedulesPaused ? 'play' : 'pause',
      action: 'toggleSchedulesPaused',
    }],
    scheduleItems: sortedSchedules.length > 0
      ? sortedSchedules.map(item => scheduleItem(item, members))
      : placeholder('还没有定时任务', 'schedule'),
    scheduleDetailTitle: scheduleDetailView.title,
    scheduleDetailMeta: scheduleDetailView.meta,
    scheduleDetailActions: scheduleDetailView.actions,
    scheduleDetailHint: scheduleDetailView.hint,
    scheduleName: '',
    schedulePrompt: '',
    scheduleInterval: '60',
    scheduleMode: 'record',
    scheduleWorkspace: '',
    lead: routes.lead ? encodeRoute(routes.lead) : '',
    worker: routes.worker ? encodeRoute(routes.worker) : '',
    maxRework: settings.maxRework ?? 2,
    modelOptions: Array.isArray(models) ? models.slice(0, 24) : [],
    channelTitle: `渠道（${channels.length}）· 展开后选模型`,
    channelItems: channelItems(channels, { members, settings, ui }, models),
    channelSectionTitle: ui.expandedProvider
      ? `模型 · ${channels.find(item => item.provider === ui.expandedProvider)?.name || ui.expandedProvider}`
      : '模型 · 先展开渠道',
    channelModelItems: channelModelItems(channels, { members, settings, ui }),
    assignTarget: ui.assignTarget === 'worker' ? 'worker' : 'lead',
    guideEnabled: settings.guideEnabled !== false ? 'on' : 'off',
    guideHint: settings.guideEnabled !== false
      ? '开工前 Lead 会用 dsh-go 原生提问卡片问 2–3 个关键问题，可直接选择“直接开工”跳过。'
      : '已关闭开工前提问引导，Lead 研判后直接派 Worker。',
    importPath: '',
    dataPath: truncate(dataPath || '—', 260),
    settingsHint: truncate(
      loadError
        || (!engineReady
          ? '引擎的模型或会话服务还没准备好，暂时不能运行任务。'
          : models.length === 0
            ? '还没有可用的模型线路，请先在 DSH 的模型设置里配置。'
            : '渠道展开后点模型即设为当前成员角色；导出会写到插件目录的 exports 里。'),
      300,
    ),
    cwd,
    now: isoTime(now),
  })
}

export function buildPanelView() {
  return {
    v: 2,
    type: 'stack',
    title: '超融',
    accent: 'app',
    children: [
      {
        type: 'callout',
        text: { $: 'data.statusLine' },
        tone: { $: 'data.statusTone' },
      },
      {
        type: 'tabs',
        items: [
          {
            label: '任务',
            children: [
              {
                type: 'stack',
                children: [
                  { type: 'text', text: { $: 'data.needsYouTitle' }, style: { weight: 'bold' } },
                  { type: 'list', items: { $: 'data.needsYouItems' } },
                  { type: 'text', text: { $: 'data.activeTitle' }, style: { weight: 'bold' } },
                  { type: 'list', items: { $: 'data.activeItems' } },
                  {
                    type: 'stack',
                    label: '任务详情',
                    children: [
                      { type: 'text', text: { $: 'data.detailTitle' }, style: { size: 'title', weight: 'bold' } },
                      { type: 'text', text: { $: 'data.detailStatus' }, style: { weight: 'bold' } },
                      { type: 'steps', items: { $: 'data.detailSteps' } },
                      { type: 'keyValue', items: { $: 'data.detailMeta' } },
                      { type: 'text', text: { $: 'data.detailBriefLabel' }, style: { weight: 'bold' } },
                      { type: 'text', text: { $: 'data.detailBrief' } },
                      { type: 'text', text: { $: 'data.detailGuideLabel' }, style: { weight: 'bold' } },
                      { type: 'text', text: { $: 'data.detailGuide' } },
                      { type: 'text', text: { $: 'data.detailReportLabel' }, style: { weight: 'bold' } },
                      { type: 'text', text: { $: 'data.detailReport' } },
                      { type: 'text', text: { $: 'data.detailReviewLabel' }, style: { weight: 'bold' } },
                      { type: 'text', text: { $: 'data.detailReview' } },
                      { type: 'text', text: { $: 'data.detailResultLabel' }, style: { weight: 'bold' } },
                      { type: 'text', text: { $: 'data.detailResult' } },
                      { type: 'text', text: { $: 'data.detailThreadLabel' }, style: { weight: 'bold' } },
                      { type: 'text', text: { $: 'data.detailThread' } },
                      { type: 'text', text: { $: 'data.detailError' }, style: { color: 'red' } },
                      { type: 'actions', items: { $: 'data.detailActions' } },
                    ],
                  },
                  {
                    type: 'form',
                    label: '补充/意见',
                    submit: 'submitHuman',
                    submitLabel: '提交',
                    children: [
                      {
                        type: 'select',
                        label: '继续方式',
                        bind: 'data.noteMode',
                        options: [
                          { label: '不操作，只查看', value: 'none' },
                          { label: '重新研判', value: 'eval' },
                          { label: '再让 Lead 审一次', value: 'review' },
                          { label: '补充意见再返工', value: 'rework' },
                          { label: '继续执行', value: 'worker' },
                        ],
                      },
                      {
                        type: 'textField',
                        label: '补充或返工意见',
                        bind: 'data.note',
                        multiline: true,
                        maxLength: 2000,
                        placeholder: '需要时填写',
                      },
                    ],
                  },
                  { type: 'text', text: { $: 'data.noteHint' }, tone: 'muted' },
                  { type: 'text', text: { $: 'data.recentTitle' }, style: { weight: 'bold' } },
                  { type: 'list', items: { $: 'data.recentItems' } },
                  {
                    type: 'options',
                    id: 'pickTaskMember',
                    label: '指派成员',
                    options: { $: 'data.memberOptions' },
                    selected: { $: 'data.taskMemberChoice' },
                  },
                  {
                    type: 'form',
                    label: '新任务',
                    submit: 'startTask',
                    submitLabel: '开始',
                    children: [
                      {
                        type: 'textField',
                        label: '任务',
                        bind: 'data.taskText',
                        multiline: true,
                        maxLength: 2000,
                        placeholder: '描述要完成的工作',
                      },
                      {
                        type: 'textField',
                        label: '工作目录',
                        bind: 'data.taskCwd',
                        maxLength: 500,
                        placeholder: '留空则用当前目录',
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            label: '成员',
            children: [
              {
                type: 'stack',
                children: [
                  { type: 'text', text: { $: 'data.memberStatus' }, style: { weight: 'bold' } },
                  { type: 'list', items: { $: 'data.memberItems' } },
                  {
                    type: 'stack',
                    label: '成员详情',
                    children: [
                      { type: 'text', text: { $: 'data.memberDetailTitle' }, style: { size: 'title', weight: 'bold' } },
                      { type: 'keyValue', items: { $: 'data.memberDetailMeta' } },
                      { type: 'text', text: { $: 'data.memberDetailRoutes' } },
                      { type: 'actions', items: { $: 'data.memberDetailActions' } },
                      { type: 'text', text: { $: 'data.memberDetailHint' }, tone: 'muted' },
                    ],
                  },
                  {
                    type: 'form',
                    label: '编辑成员',
                    submit: 'editMember',
                    submitLabel: '保存',
                    children: [
                      { type: 'textField', label: '名称', bind: 'data.editMemberName', maxLength: 40 },
                      { type: 'textField', label: '职责', bind: 'data.editMemberRole', maxLength: 120, placeholder: '例如：前端审查' },
                      { type: 'textField', label: '工作目录', bind: 'data.editMemberWorkspace', maxLength: 500, placeholder: '留空则用当前目录' },
                      { type: 'textField', label: '成员约束', bind: 'data.editMemberHint', multiline: true, maxLength: 600, placeholder: '给 Lead 与 Worker 的分工约束' },
                    ],
                  },
                  {
                    type: 'form',
                    label: '新增成员',
                    submit: 'addMember',
                    submitLabel: '添加',
                    children: [
                      { type: 'textField', label: '名称', bind: 'data.memberName', maxLength: 40, placeholder: '例如：测试员' },
                      { type: 'textField', label: '职责', bind: 'data.memberRole', maxLength: 120, placeholder: '负责验证与回归' },
                    ],
                  },
                  {
                    type: 'form',
                    label: '交接选中任务',
                    submit: 'handoffToMember',
                    submitLabel: '交接',
                    children: [
                      {
                        type: 'textField',
                        label: '交接说明',
                        bind: 'data.handoffNote',
                        multiline: true,
                        maxLength: 1000,
                        placeholder: '写给接手成员的话，可留空',
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            label: '定时',
            children: [
              {
                type: 'stack',
                children: [
                  { type: 'text', text: { $: 'data.scheduleStatus' }, style: { weight: 'bold' } },
                  { type: 'actions', items: { $: 'data.scheduleGlobalActions' } },
                  { type: 'list', items: { $: 'data.scheduleItems' } },
                  {
                    type: 'stack',
                    label: '计划详情',
                    children: [
                      { type: 'text', text: { $: 'data.scheduleDetailTitle' }, style: { weight: 'bold' } },
                      { type: 'keyValue', items: { $: 'data.scheduleDetailMeta' } },
                      { type: 'actions', items: { $: 'data.scheduleDetailActions' } },
                      { type: 'text', text: { $: 'data.scheduleDetailHint' }, tone: 'muted' },
                    ],
                  },
                  {
                    type: 'options',
                    id: 'pickScheduleMember',
                    label: '计划指派成员',
                    options: { $: 'data.memberOptions' },
                    selected: { $: 'data.scheduleMemberChoice' },
                  },
                  {
                    type: 'form',
                    label: '新建计划',
                    submit: 'addSchedule',
                    submitLabel: '保存',
                    children: [
                      {
                        type: 'textField',
                        label: '名称',
                        bind: 'data.scheduleName',
                        maxLength: 80,
                        placeholder: '例如：每日巡检',
                      },
                      {
                        type: 'textField',
                        label: '任务',
                        bind: 'data.schedulePrompt',
                        multiline: true,
                        maxLength: 2000,
                        placeholder: '每次到点要做的事',
                      },
                      {
                        type: 'number',
                        label: '间隔分钟',
                        bind: 'data.scheduleInterval',
                        min: 5,
                        max: 10080,
                        step: 1,
                      },
                      {
                        type: 'select',
                        label: '模式',
                        bind: 'data.scheduleMode',
                        options: [
                          { label: '仅记录，先批准再执行', value: 'record' },
                          { label: '允许自动执行', value: 'execute' },
                        ],
                      },
                      {
                        type: 'textField',
                        label: '工作目录',
                        bind: 'data.scheduleWorkspace',
                        maxLength: 500,
                        placeholder: '留空则用当前目录',
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            label: '设置',
            children: [
              {
                type: 'stack',
                children: [
                  { type: 'text', text: { $: 'data.leadLabel' }, style: { weight: 'bold' } },
                  { type: 'text', text: { $: 'data.workerLabel' }, style: { weight: 'bold' } },
                  { type: 'text', text: { $: 'data.channelTitle' }, style: { weight: 'bold' } },
                  { type: 'list', items: { $: 'data.channelItems' } },
                  { type: 'text', text: { $: 'data.channelSectionTitle' }, style: { weight: 'bold' } },
                  {
                    type: 'options',
                    id: 'assignTarget',
                    label: '点选模型设为',
                    options: [
                      { label: 'Lead', value: 'lead' },
                      { label: 'Sidekick', value: 'worker' },
                    ],
                    selected: { $: 'data.assignTarget' },
                  },
                  { type: 'list', items: { $: 'data.channelModelItems' } },
                  {
                    type: 'options',
                    id: 'setGuideEnabled',
                    label: '开工前提问引导',
                    options: [
                      { label: '开启（推荐）', value: 'on' },
                      { label: '关闭', value: 'off' },
                    ],
                    selected: { $: 'data.guideEnabled' },
                  },
                  { type: 'text', text: { $: 'data.guideHint' }, tone: 'muted' },
                  {
                    type: 'form',
                    label: '返工次数',
                    submit: 'saveSettings',
                    submitLabel: '保存',
                    children: [
                      {
                        type: 'number',
                        label: '最多自动返工',
                        bind: 'data.maxRework',
                        min: 1,
                        max: 3,
                        step: 1,
                      },
                    ],
                  },
                  {
                    type: 'form',
                    label: '备份与恢复',
                    submit: 'importState',
                    submitLabel: '导入',
                    children: [
                      {
                        type: 'textField',
                        label: '备份文件路径',
                        bind: 'data.importPath',
                        maxLength: 1000,
                        placeholder: '填写导出文件绝对路径，导入前自动备份',
                      },
                    ],
                  },
                  {
                    type: 'actions',
                    items: [{ label: '导出到文件', icon: 'download', action: 'exportState' }],
                  },
                  {
                    type: 'callout',
                    tone: 'info',
                    text: 'Lead 只做文字研判，不读写文件；Sidekick 会在工作目录读写文件、运行命令。渠道收起模型列表，展开后再选角色。',
                  },
                  { type: 'text', text: { $: 'data.settingsHint' }, tone: 'muted' },
                  { type: 'text', text: { $: 'data.dataPath' }, tone: 'muted' },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}
