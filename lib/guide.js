import { collectText } from './llm.js'
import {
  buildGuidePrompt,
  fallbackGuideQuestions,
  formatGuideAnswers,
  guideAnswerText,
  isGuideSkip,
  parseGuideAnswer,
  parseGuideQuestions,
} from './prompts.js'
import { truncate } from './util.js'

const GUIDE_SYSTEM = '你是“超融”的 Lead，负责在开工前向用户做简短确认。只输出符合要求的 JSON，不执行工具，不读写文件。'

/** Ask the human with DSH Go's native question card before dispatching a Worker. */
export async function runGuide({
  task,
  member,
  leadRoute,
  llm,
  userQuestions,
  agent,
  signal,
  now = () => Date.now(),
}) {
  const route = leadRoute ?? member?.lead
  if (!route) return { status: 'unavailable', questions: [], answers: [], reason: '还没有选好 Lead 模型' }
  if (!llm || typeof llm.stream !== 'function') {
    return { status: 'unavailable', questions: [], answers: [], reason: '引擎没有可用的模型服务' }
  }
  if (!userQuestions || typeof userQuestions.ask !== 'function') {
    return {
      status: 'unavailable',
      questions: [],
      answers: [],
      reason: '当前宿主没有原生提问卡片服务，已按简报继续',
    }
  }
  let questions
  try {
    const prompt = buildGuidePrompt({ task, brief: task.brief, member })
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: GUIDE_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    })
    const raw = await collectText(stream)
    questions = parseGuideQuestions(raw)
  } catch (error) {
    if (signal?.aborted) return { status: 'stopped', questions: [], answers: [], reason: '任务已停止' }
    questions = fallbackGuideQuestions(task)
  }
  if (signal?.aborted) return { status: 'stopped', questions, answers: [], reason: '任务已停止' }

  if (!userQuestions || typeof userQuestions.ask !== 'function') {
    return {
      status: 'unavailable',
      questions,
      answers: [],
      reason: '当前宿主没有原生提问卡片服务，已按简报继续',
    }
  }
  const request = { questions }
  if (agent) request.agent = agent
  if (signal) request.signal = signal
  let answer
  try {
    answer = await userQuestions.ask(request)
  } catch (error) {
    if (signal?.aborted) return { status: 'stopped', questions, answers: [], reason: '任务已停止' }
    const code = error?.code ?? ''
    const message = error?.message ?? String(error)
    if (['ASK_ABORTED', 'ASK_CANCELLED', 'CALLER_NOT_LIVE', 'DELEGATED_CALLER', 'NO_PROVIDER'].includes(code)) {
      return { status: 'unavailable', questions, answers: [], reason: `提问卡片不可用：${message}` }
    }
    return { status: 'unavailable', questions, answers: [], reason: `提问卡片没有完成：${truncate(message, 120)}` }
  }
  if (signal?.aborted) return { status: 'stopped', questions, answers: [], reason: '任务已停止' }
  if (!answer || answer.pending === true) {
    return { status: 'skipped', questions, answers: [], reason: '提问未在窗口内回答，按简报继续' }
  }
  const parsed = parseGuideAnswer(answer)
  if (parsed.length === 0) {
    return { status: 'skipped', questions, answers: [], reason: '用户跳过了提问' }
  }
  const answered = questions.map(question => {
    const item = parsed.find(entry => entry.id === question.id)
    if (!item) return null
    return {
      id: question.id,
      question: question.question,
      selected: item.selected,
      ...(item.custom ? { custom: item.custom } : {}),
      answer: guideAnswerText(item),
      answeredAt: now(),
    }
  }).filter(Boolean)

  const skipped = answered.length > 0 && answered.every(item => isGuideSkip(item))
  const formatted = formatGuideAnswers(answered)
  const summary = skipped
    ? '用户跳过开工前确认，按简报执行'
    : formatted.map(item => `${item.question} → ${item.answer}`).join('；')
  return {
    status: skipped ? 'skipped' : 'answered',
    questions,
    answers: answered,
    summary: truncate(summary, 2000),
    reason: skipped ? '用户跳过了提问' : undefined,
  }
}
