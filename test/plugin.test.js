import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { apply } from '../lib/index.js'
import { makeLlm, makeSessions, waitFor } from './helpers.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const kit = join(dshHome, 'skills', 'dsh-go-plugin', 'kit', 'lib', 'testing.js')
const { createTestHost } = await import(pathToFileURL(kit).href)

function setup(responses = []) {
  const dir = mkdtempSync(join(tmpdir(), 'superfusion-plugin-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const llm = {
    ...makeLlm(responses),
    listProviders: () => [],
    listModels: async () => [],
  }
  const sessions = makeSessions()
  const host = createTestHost({
    dir: root,
    services: { llm, sessionController: sessions },
  })
  apply(host.ctx)
  const stateFile = join(dir, 'plugins', 'local-superfusion', 'state.json')
  return {
    host,
    dir,
    stateFile,
    sessions,
    readState: () => JSON.parse(readFileSync(stateFile, 'utf8')),
    cleanup: () => {
      host.dispose()
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('plugin loads with no manifest errors and exposes the panel view', async () => {
  const env = setup([])
  try {
    const row = env.host.contributions()
    assert.equal(row.state, 'ok')
    assert.equal(row.issues.filter(issue => issue.severity === 'error').length, 0)
    assert.ok(row.contributes.panels.some(item => item.id === 'superfusion'))
    const view = await env.host.view('superfusion', { cwd: '/root/workspace' })
    assert.equal(view.view.v, 2)
    assert.ok(view.stats.nodes > 0)
  } finally {
    env.cleanup()
  }
})

test('empty draft opens the panel without creating a task', async () => {
  const env = setup([])
  try {
    const result = await env.host.invoke('delegate', {
      context: { draft: '   ' },
      userGesture: true,
    })
    assert.ok(result.effects.some(effect => effect.type === 'open' && effect.page === 'panel:superfusion'))
    assert.equal(env.readState().tasks.length, 0)
  } finally {
    env.cleanup()
  }
})

test('a draft creates a task and the fake Lead answers it', async () => {
  const env = setup([{ decision: 'answer', answer: '完成了' }])
  try {
    await env.host.invoke('superfusion', {
      action: 'saveSettings',
      value: { lead: 'lead::strong', worker: 'side::cheap' },
      userGesture: true,
    })
    const result = await env.host.invoke('delegate', {
      context: { draft: '回答这个问题' },
      userGesture: true,
    })
    assert.ok(result.effects.some(effect => effect.type === 'toast' && effect.text === '已交给超融'))
    assert.ok(result.effects.some(effect => effect.type === 'open'))
    await waitFor(() => {
      try {
        return env.readState().tasks[0]?.status === 'done'
      } catch {
        return false
      }
    })
    const task = env.readState().tasks[0]
    assert.equal(task.text, '回答这个问题')
    assert.equal(task.outcome, 'answered')
    assert.equal(task.resultSummary, '完成了')
  } finally {
    env.cleanup()
  }
})

test('panel form values wrapped in data or values still save settings and start a task', async () => {
  const env = setup([{ decision: 'answer', answer: '好' }])
  try {
    const saved = await env.host.invoke('superfusion', {
      action: 'saveSettings',
      value: { data: { lead: 'p::m', worker: 'q::n', maxRework: 2 } },
      userGesture: true,
    })
    assert.ok(saved.effects.some(effect => effect.type === 'toast' && effect.text === '模型已保存'))
    let state = env.readState()
    assert.deepEqual(state.settings.lead, { provider: 'p', model: 'm' })
    assert.deepEqual(state.settings.worker, { provider: 'q', model: 'n' })

    const started = await env.host.invoke('superfusion', {
      action: 'startTask',
      value: { values: { taskText: '做任务', taskCwd: '/root/workspace' } },
      userGesture: true,
    })
    assert.ok(started.effects.some(effect => effect.type === 'toast' && effect.text === '任务已开始'))
    await waitFor(() => {
      try {
        return env.readState().tasks[0]?.status === 'done'
      } catch {
        return false
      }
    })
    state = env.readState()
    assert.equal(state.tasks[0].text, '做任务')
    assert.equal(state.tasks[0].workspace, '/root/workspace')
  } finally {
    env.cleanup()
  }
})

test('saving settings without both model routes is rejected', async () => {
  const env = setup([])
  try {
    const result = await env.host.invoke('superfusion', {
      action: 'saveSettings',
      value: {},
      userGesture: true,
    })
    assert.ok(result.effects.some(effect => effect.type === 'toast' && /先选好/.test(effect.text)))
    const state = env.readState()
    assert.equal(state.settings.lead, null)
    assert.equal(state.settings.worker, null)
  } finally {
    env.cleanup()
  }
})
