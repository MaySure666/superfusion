import { homedir } from 'node:os'
import { join } from 'node:path'
import { buildModelChannels } from './llm.js'
import { activeMember, routesOf } from './members.js'
import { Orchestrator } from './orchestrator.js'
import { StateStore } from './store.js'
import { buildPanelView, buildSnapshot, PANEL_ACTION_IDS } from './view.js'
import { formValues, parseRoute, truncate } from './util.js'

export const name = 'local-superfusion'

const PANEL_ID = 'superfusion'
const ACTION_ID = 'delegate'

function statePath() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'plugins', 'local-superfusion', 'state.json')
}

export function apply(ctx) {
  const getService = serviceName => (
    typeof ctx.get === 'function' ? ctx.get(serviceName) : ctx[serviceName]
  )
  const getUserQuestions = () => {
    try {
      return getService('userQuestions')
    } catch {
      return undefined
    }
  }
  const store = new StateStore(statePath())
  store.load()
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A closed panel must not break the orchestrator.
      }
    }
  }
  const orchestrator = new Orchestrator({
    store,
    getLlm: () => getService('llm'),
    getSessions: () => getService('sessionController'),
    getAgents: () => getService('agents'),
    getUserQuestions,
    onChange: notify,
  })
  orchestrator.recover()

  let modelOptions = []
  let channels = []
  let modelsRefreshing = false
  let modelsLoadedAt = 0
  async function refreshModels(force = false) {
    const llm = getService('llm')
    if (!llm) {
      if (modelOptions.length > 0 || channels.length > 0) {
        modelOptions = []
        channels = []
        notify()
      }
      return
    }
    if (!force && modelOptions.length > 0 && Date.now() - modelsLoadedAt < 30_000) return
    if (modelsRefreshing) return
    modelsRefreshing = true
    try {
      const selected = []
      for (const member of store.state.members) {
        const routes = routesOf(store.state, member)
        if (routes.lead) selected.push(routes.lead)
        if (routes.worker) selected.push(routes.worker)
      }
      channels = await buildModelChannels(llm, selected)
      modelOptions = channels.flatMap(channel => channel.models)
      modelsLoadedAt = Date.now()
    } catch {
      modelOptions = []
      channels = []
    } finally {
      modelsRefreshing = false
      notify()
    }
  }
  const servicesReady = () => Boolean(getService('llm') && getService('sessionController'))
  const engineReady = () => servicesReady()
  const currentCwd = scope => scope?.cwd || process.cwd()
  const toast = (message, extra = {}) => ({ toast: truncate(message, 40), ...extra })
  const refresh = (message, extra = {}) => ({ toast: truncate(message, 40), refresh: true, ...extra })
  const selectedTask = () => store.state.tasks.find(task => task.id === store.state.ui.selectedTaskId)
  const taskForAction = value => {
    const taskId = value?.taskId || store.state.ui.selectedTaskId
    return taskId ? store.state.tasks.find(task => task.id === taskId) : undefined
  }
  const resultText = task => {
    if (!task) return ''
    return String(task.resultSummary || task.answer || task.workerReport || '').trim()
  }
  const fallbackMode = task => {
    if (!task) return 'none'
    if (task.status === 'needs_human') {
      return task.stage === 'eval' ? 'eval' : task.stage === 'review' ? 'review' : 'worker'
    }
    if (['failed', 'interrupted', 'stopped'].includes(task.status)) {
      return task.stage === 'eval' ? 'eval' : task.stage === 'review' ? 'review' : 'worker'
    }
    return 'none'
  }
  const optionValue = value => {
    const raw = formValues(value)
    if (typeof raw === 'string') return raw
    return raw?.value ?? raw?.values?.[0] ?? ''
  }

  const actions = {
    openTask(scope, event) {
      const value = formValues(event?.value)
      orchestrator.selectTask(value.taskId || null)
      return { refresh: true }
    },
    openSchedule(scope, event) {
      const value = formValues(event?.value)
      orchestrator.selectSchedule(value.scheduleId || null)
      return { refresh: true }
    },
    openMember(scope, event) {
      const value = formValues(event?.value)
      orchestrator.setUi({ selectedMemberId: value.memberId || null })
      return { refresh: true }
    },
    approveTask(scope, event) {
      const task = taskForAction(formValues(event?.value))
      if (!task) return toast('没有找到任务')
      const result = orchestrator.approve(task.id)
      return result.ok ? refresh('已批准执行') : toast(result.error)
    },
    ignoreTask(scope, event) {
      const task = taskForAction(formValues(event?.value))
      if (!task) return toast('没有找到任务')
      const result = orchestrator.ignore(task.id)
      return result.ok ? refresh('已忽略') : toast(result.error)
    },
    stopTask(scope, event) {
      const task = taskForAction(formValues(event?.value))
      if (!task) return toast('没有找到任务')
      const result = orchestrator.stop(task.id)
      return result.ok ? refresh('任务已停止') : toast(result.error)
    },
    retryTask(scope, event) {
      const task = taskForAction(formValues(event?.value))
      if (!task) return toast('没有找到任务')
      const result = orchestrator.retry(task.id)
      return result.ok ? refresh('已继续') : toast(result.error)
    },
    acceptResult(scope, event) {
      const task = taskForAction(formValues(event?.value))
      if (!task) return toast('没有找到任务')
      const result = orchestrator.acceptResult(task.id)
      return result.ok ? refresh('已接受当前结果') : toast(result.error)
    },
    copyResult(scope, event) {
      const task = taskForAction(formValues(event?.value))
      const text = resultText(task)
      if (!text) return toast('还没有结果')
      return { copy: truncate(text, 8000), toast: '已复制' }
    },
    insertResult(scope, event) {
      const task = taskForAction(formValues(event?.value))
      const text = resultText(task)
      if (!text) return toast('还没有结果')
      return { insert: truncate(text, 2000), toast: '已放进输入框' }
    },
    copySession(scope, event) {
      const task = taskForAction(formValues(event?.value))
      if (!task?.workerSessionId) return toast('还没有执行会话')
      return { copy: task.workerSessionId, toast: '已复制会话 id' }
    },
    startTask(scope, event) {
      const value = formValues(event?.value)
      const text = String(value.taskText ?? '').trim()
      if (!text) return toast('请先写下任务')
      if (!engineReady()) return toast('引擎还没准备好')
      const cwd = String(value.taskCwd ?? '').trim() || currentCwd(scope)
      const memberId = value.memberId || store.state.ui.taskMemberChoice || store.state.settings.activeMemberId
      const result = orchestrator.enqueueManual({ text, workspace: cwd, memberId })
      if (!result.ok) return toast(result.error)
      return { toast: '任务已开始', patch: { taskText: '', taskCwd: '' } }
    },
    addSchedule(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.addSchedule({
        name: value.scheduleName,
        prompt: value.schedulePrompt,
        intervalMinutes: value.scheduleInterval,
        mode: value.scheduleMode,
        workspace: String(value.scheduleWorkspace ?? '').trim() || currentCwd(scope),
        memberId: store.state.ui.scheduleMemberId || store.state.settings.activeMemberId,
      })
      if (!result.ok) return toast(result.error)
      return {
        toast: '计划已保存',
        patch: {
          scheduleName: '',
          schedulePrompt: '',
          scheduleInterval: '60',
          scheduleMode: 'record',
          scheduleWorkspace: '',
        },
      }
    },
    saveSettings(scope, event) {
      const value = formValues(event?.value)
      const current = store.state.settings
      const lead = value.lead !== undefined ? parseRoute(value.lead) : current.lead
      const worker = value.worker !== undefined ? parseRoute(value.worker) : current.worker
      const result = orchestrator.saveSettings({
        lead,
        worker,
        maxRework: value.maxRework !== undefined ? value.maxRework : current.maxRework,
      })
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return toast('模型已保存')
    },
    pickLead(scope, event) {
      const value = formValues(event?.value)
      const route = parseRoute(value.route)
      if (!route) return toast('模型线路无效')
      const result = orchestrator.setRoute('lead', route)
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh('Lead 已保存')
    },
    pickWorker(scope, event) {
      const value = formValues(event?.value)
      const route = parseRoute(value.route)
      if (!route) return toast('模型线路无效')
      const result = orchestrator.setRoute('worker', route)
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh('Sidekick 已保存')
    },
    toggleChannel(scope, event) {
      const provider = String(formValues(event?.value)?.provider ?? '').trim()
      if (!provider) return toast('渠道无效')
      const next = store.state.ui.expandedProvider === provider ? '' : provider
      orchestrator.setUi({ expandedProvider: next })
      return { refresh: true }
    },
    assignTarget(scope, event) {
      const value = optionValue(event?.value)
      if (value !== 'lead' && value !== 'worker') return toast('角色无效')
      orchestrator.setUi({ assignTarget: value })
      return { refresh: true }
    },
    pickMemberModel(scope, event) {
      const route = parseRoute(formValues(event?.value)?.route)
      if (!route) return toast('模型线路无效')
      const role = store.state.ui.assignTarget === 'worker' ? 'worker' : 'lead'
      const result = orchestrator.setRoute(role, route)
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh(role === 'lead' ? 'Lead 已保存' : 'Sidekick 已保存')
    },
    setActiveMember(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.setActiveMember(value.memberId)
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh('当前成员已切换')
    },
    addMember(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.addMember({
        name: value.memberName ?? value.name,
        role: value.memberRole ?? value.role,
      })
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh(`已添加 ${result.member.name}`)
    },
    editMember(scope, event) {
      const value = formValues(event?.value)
      const id = store.state.ui.selectedMemberId || store.state.settings.activeMemberId
      const result = orchestrator.editMember(id, {
        name: value.editMemberName ?? value.name,
        role: value.editMemberRole ?? value.role,
        workspace: value.editMemberWorkspace ?? value.workspace,
        systemHint: value.editMemberHint ?? value.systemHint,
      })
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh('成员档案已保存')
    },
    removeMember(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.removeMember(value.memberId || store.state.ui.selectedMemberId)
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh('成员已删除')
    },
    handoffToMember(scope, event) {
      const value = formValues(event?.value)
      const taskId = selectedTask()?.id
      if (!taskId) return toast('先在任务页选中任务')
      const to = store.state.ui.selectedMemberId || store.state.settings.activeMemberId
      const result = orchestrator.handoffTask(taskId, to, value.handoffNote ?? '')
      if (!result.ok) return toast(result.error)
      return refresh('任务已交接')
    },
    assignTaskMember(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.assignTaskMember(value.taskId || store.state.ui.selectedTaskId, value.memberId)
      if (!result.ok) return toast(result.error)
      return refresh('已改派成员')
    },
    pickTaskMember(scope, event) {
      const value = optionValue(event?.value)
      if (!value) return toast('成员无效')
      orchestrator.setUi({ taskMemberChoice: String(value) })
      return { refresh: true }
    },
    pickScheduleMember(scope, event) {
      const value = optionValue(event?.value)
      if (!value) return toast('成员无效')
      orchestrator.setUi({ scheduleMemberId: String(value) })
      return { refresh: true }
    },
    assignScheduleMember(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.assignScheduleMember(value.scheduleId, value.memberId)
      return result.ok ? refresh('计划已改派') : toast(result.error)
    },
    setGuideEnabled(scope, event) {
      const result = orchestrator.setGuideEnabled(optionValue(event?.value) === 'on')
      return result.ok ? refresh('提问引导已更新') : toast(result.error)
    },
    exportState() {
      const result = orchestrator.exportState()
      if (!result.ok) return toast(result.error)
      return { copy: truncate(result.path, 8000), toast: '已导出到文件' }
    },
    importState(scope, event) {
      const value = formValues(event?.value)
      const path = String(value.importPath ?? '').trim()
      if (!path) return toast('请填写备份文件路径')
      const result = orchestrator.importState({ path })
      if (!result.ok) return toast(result.error)
      void refreshModels(true)
      return refresh('已导入状态备份')
    },
    submitHuman(scope, event) {
      const task = selectedTask()
      if (!task) return toast('先选择任务')
      const value = formValues(event?.value)
      const mode = String(value.noteMode ?? fallbackMode(task))
      if (mode === 'none') return toast('当前不需要补充')
      const result = orchestrator.submitHumanNote(task.id, mode, value.note ?? '')
      if (!result.ok) return toast(result.error)
      return { toast: '已提交', patch: { note: '' }, refresh: true }
    },
    toggleSchedule(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.toggleSchedule(value.scheduleId)
      return result.ok ? refresh('计划已切换') : toast(result.error)
    },
    runScheduleNow(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.runScheduleNow(value.scheduleId)
      return result.ok ? refresh('已排队') : toast(result.error)
    },
    requestDeleteSchedule(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.requestDeleteSchedule(value.scheduleId)
      return result.ok ? refresh('再点一次确认删除') : toast(result.error)
    },
    deleteSchedule(scope, event) {
      const value = formValues(event?.value)
      const result = orchestrator.deleteSchedule(value.scheduleId)
      return result.ok ? refresh('计划已删除') : toast(result.error)
    },
    toggleSchedulesPaused() {
      orchestrator.toggleSchedulesPaused()
      return refresh(store.state.schedulesPaused ? '已暂停全部定时' : '已恢复全部定时')
    },
  }
  for (const id of PANEL_ACTION_IDS) {
    if (typeof actions[id] !== 'function') actions[id] = () => toast('暂不支持这个操作')
  }

  void refreshModels(true)
  let readyTimer = null
  const pumpWhenReady = () => {
    if (!servicesReady()) return false
    void refreshModels()
    void orchestrator.pump()
    return true
  }
  if (!pumpWhenReady()) {
    readyTimer = setInterval(() => {
      if (pumpWhenReady() && readyTimer) {
        clearInterval(readyTimer)
        readyTimer = null
      }
    }, 2_000)
    readyTimer.unref?.()
  }
  const scheduler = setInterval(() => {
    if (!servicesReady()) return
    void orchestrator.tickSchedules()
  }, 30_000)
  scheduler.unref?.()

  const dispose = () => {
    clearInterval(scheduler)
    if (readyTimer) clearInterval(readyTimer)
    listeners.clear()
    const active = orchestrator.active
    if (active) {
      active.controller.abort()
      try {
        active.agent?.cancel?.({ kind: 'user' })
      } catch {
        // Already settled.
      }
    }
  }
  if (typeof ctx.on === 'function') ctx.on('dispose', dispose)
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      orchestrator.onSessionEvent(session?.id, event)
    })
  }

  ctx.inject(['dshGo'], child => {
    const dshGo = child.dshGo ?? (typeof child.get === 'function' ? child.get('dshGo') : undefined)
    if (!dshGo) return
    dshGo.on(ACTION_ID, (scope) => {
      const draft = String(scope?.draft ?? '').trim()
      if (!draft) return { open: `panel:${PANEL_ID}` }
      if (!engineReady()) return toast('引擎还没准备好', { open: `panel:${PANEL_ID}` })
      const member = activeMember(store.state)
      const routes = routesOf(store.state, member)
      if (!routes.lead || !routes.worker) {
        return toast('先为当前成员选择模型', { open: `panel:${PANEL_ID}` })
      }
      const result = orchestrator.enqueueManual({ text: draft, workspace: currentCwd(scope), memberId: member.id })
      if (!result.ok) return toast(result.error, { open: `panel:${PANEL_ID}` })
      return { toast: '已交给超融', open: `panel:${PANEL_ID}` }
    })
    dshGo.panel(PANEL_ID, {
      view: () => buildPanelView(),
      data: (scope, emit) => {
        let active = true
        const send = () => {
          if (!active) return
          emit(buildSnapshot({
            state: store.state,
            cwd: currentCwd(scope),
            models: modelOptions,
            channels,
            engineReady: engineReady(),
            loadError: store.loadError,
            dataPath: store.filePath,
            now: Date.now(),
          }))
        }
        listeners.add(send)
        send()
        void refreshModels()
        return () => {
          active = false
          listeners.delete(send)
        }
      },
      actions,
    })
  })
}
