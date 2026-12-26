import test from 'node:test'
import assert from 'node:assert/strict'
import { runGuide } from '../lib/guide.js'
import { fallbackGuideQuestions, formatGuideAnswers, guideAnswerText, parseGuideQuestions } from '../lib/prompts.js'

const task = {
  id: 't1',
  title: '修复登录页',
  text: '修复登录页提交按钮',
  brief: '检查 Login.vue 并修复提交事件。',
  memberName: '总控',
}

function streamOf(text) {
  return (async function* () {
    yield { type: 'text-delta', text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function llmReturning(raw) {
  return {
    stream(input) {
      llmReturning.last = input
      this.last = input
      return streamOf(raw)
    },
  }
}

const generated = JSON.stringify({
  questions: [
    {
      id: 'scope',
      header: '范围',
      question: '这次修复优先做到哪一步？',
      options: [
        { label: '完整修复并补测试 (Recommended)', description: '修好后跑一遍测试' },
        { label: '只修提交事件' },
      ],
    },
    {
      id: 'verify',
      header: '验证',
      question: '是否需要跑测试？',
      options: [
        { label: '跑一遍测试' },
        { label: '不用测试' },
      ],
    },
  ],
})

test('parseGuideQuestions adds a skip option and marks the recommended answer', () => {
  const questions = parseGuideQuestions(generated)
  assert.equal(questions.length, 2)
  assert.equal(questions[0].options[0].label, '完整修复并补测试（推荐）')
  for (const question of questions) {
    assert.equal(question.options.at(-1).label, '直接开工，按简报执行')
  }
})

test('runGuide asks with the fallback lead route and records answers', async () => {
  const llm = llmReturning(generated)
  const agent = { id: 'agent-1' }
  const signal = { aborted: false }
  let request
  const result = await runGuide({
    task,
    member: { id: 'm-main', name: '总控' },
    leadRoute: { provider: 'p', model: 'm' },
    llm,
    agent,
    signal,
    userQuestions: {
      async ask(value) {
        request = value
        return {
          answers: [
            { id: 'scope', selected: ['完整修复并补测试（推荐）'] },
            { id: 'verify', selected: ['直接开工，按简报执行'] },
          ],
        }
      },
    },
  })
  assert.equal(llm.last.provider, 'p')
  assert.equal(llm.last.model, 'm')
  assert.equal(request.agent, agent)
  assert.equal(request.signal, signal)
  assert.equal(request.questions.length, 2)
  assert.equal(result.status, 'answered')
  assert.equal(result.answers.length, 2)
  assert.match(result.summary, /完整修复并补测试/)
  assert.match(result.summary, /直接开工/)
})

test('runGuide marks full skip as skipped', async () => {
  const result = await runGuide({
    task,
    member: { name: '总控' },
    leadRoute: { provider: 'p', model: 'm' },
    llm: llmReturning(generated),
    userQuestions: {
      async ask() {
        return {
          answers: [
            { id: 'scope', selected: ['直接开工，按简报执行'] },
            { id: 'verify', selected: ['直接开工，按简报执行'] },
          ],
        }
      },
    },
  })
  assert.equal(result.status, 'skipped')
  assert.match(result.summary, /跳过/)
})

test('runGuide falls back to built-in questions when the Lead output is invalid', async () => {
  let seen
  const result = await runGuide({
    task,
    member: { name: '总控' },
    leadRoute: { provider: 'p', model: 'm' },
    llm: llmReturning('模型没有返回 JSON'),
    userQuestions: {
      async ask(value) {
        seen = value
        return { answers: [] }
      },
    },
  })
  assert.deepEqual(seen.questions, fallbackGuideQuestions(task))
  assert.equal(result.status, 'skipped')
})

test('runGuide degrades gracefully when the native card is unavailable', async () => {
  const result = await runGuide({
    task,
    member: { name: '总控' },
    leadRoute: { provider: 'p', model: 'm' },
    llm: llmReturning(generated),
    userQuestions: {
      async ask() {
        const error = new Error('no provider')
        error.code = 'NO_PROVIDER'
        throw error
      },
    },
  })
  assert.equal(result.status, 'unavailable')
  assert.match(result.reason, /提问卡片不可用/)

  const noService = await runGuide({
    task,
    member: { name: '总控' },
    leadRoute: { provider: 'p', model: 'm' },
    llm: llmReturning(generated),
    userQuestions: undefined,
  })
  assert.equal(noService.status, 'unavailable')
})

test('guide answers carry custom text into the summary', () => {
  const answer = {
    id: 'scope', question: '范围', selected: ['自定义'], custom: '只改样式',
    answer: guideAnswerText({ selected: ['自定义'], custom: '只改样式' }), answeredAt: 1,
  }
  assert.match(formatGuideAnswers([answer])[0].answer, /只改样式/)
})
