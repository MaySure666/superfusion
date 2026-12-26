import { extractJson, truncate } from './util.js'

function text(value, max) {
  return typeof value === 'string' ? truncate(value.trim(), max) : ''
}

function noteBlock(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return ''
  return `用户补充：\n${notes.map((note, index) => `${index + 1}. ${note}`).join('\n')}`
}

function memberBlock(member) {
  if (!member) return ''
  const parts = [`执行成员：${member.name || '默认成员'}`]
  if (member.role) parts.push(`职责：${member.role}`)
  if (member.systemHint) parts.push(`成员约束：${member.systemHint}`)
  return parts.join('\n')
}

function guideBlock(answers) {
  if (!Array.isArray(answers) || answers.length === 0) return ''
  return `开工前确认（用户通过原生提问卡片回答）：\n${answers.map(item =>
    `- ${item.question} → ${item.answer}`).join('\n')}`
}

export function buildEvalPrompt({ task, notes = [], workspace, member }) {
  const scheduled = task.source?.kind === 'schedule'
  const mode = scheduled
    ? `定时任务（${task.recordOnly ? '仅记录' : '允许执行'}）`
    : '手动触发'
  return [
    '请研判下面这项请求。',
    `当前模式：${mode}`,
    scheduled && task.source?.scheduleName ? `计划名称：${task.source.scheduleName}` : '',
    `工作目录：${workspace || task.workspace || '（未指定）'}`,
    memberBlock(member),
    `原始需求：\n${task.text}`,
    noteBlock(notes),
    task.recordOnly ? '这是仅记录模式：accept 只会进入待批准，不会立刻执行。' : '',
    '请只返回一个 JSON 对象，不要代码围栏，不要额外解释。',
    '字段：{"decision":"answer|accept|clarify|ignore","title":"任务标题","brief":"给 Worker 的简报","answer":"直接回答时填写","question":"需要用户补充时填写","reason":"忽略或拒绝的原因"}',
    '规则：accept 时必须填 brief；answer 时必须填 answer；clarify 时必须填 question。brief 要写明目标、约束、验收标准和工作目录，不要替 Worker 逐行写代码。只有确实无法在当前条件下完成时才 ignore；需要用户补充信息时 clarify。',
  ].filter(Boolean).join('\n\n')
}

export function buildReviewPrompt({ task, notes = [], report, evidence = [], reworkCount = 0, maxRework = 2, member }) {
  const evidenceText = Array.isArray(evidence) && evidence.length > 0
    ? evidence.map((item, index) =>
      `${index + 1}. ${item.name}${item.isError ? '（失败）' : ''}：${item.text}`).join('\n')
    : '（没有工具证据）'
  return [
    '请审查 Worker 的交付。',
    '你没有文件、搜索或命令工具，不能自己读文件、跑测试或执行命令；只能依据下面的报告和工具证据判断。',
    memberBlock(member),
    `原始需求：\n${task.text}`,
    task.brief ? `简报：\n${task.brief}` : '',
    guideBlock(task.guideAnswers),
    `Worker 报告：\n${report || '（没有报告）'}`,
    `工具证据（最近）：\n${evidenceText}`,
    noteBlock(notes),
    `返工次数：${reworkCount} / ${maxRework}`,
    '证据不足、只凭口头说法、或没有验证的检查，必须决定 rework 或 needs_human；不得声称已验证。',
    '请只返回一个 JSON 对象，不要代码围栏，不要额外解释。',
    '字段：{"decision":"accept|rework|needs_human","summary":"给用户的最终说明","feedback":"返工时给 Worker 的具体意见","question":"需要人决定时的问题"}',
    '规则：accept 必须填 summary；rework 必须填 feedback；needs_human 必须填 question。summary 要说明做了什么、验证了什么、还剩什么，不能把没验证的部分说成已通过；若开工前确认改变了验收标准，以确认后的标准为准。',
  ].filter(Boolean).join('\n\n')
}

export function buildWorkerBrief({ task, brief, workspace, mode, instruction, member }) {
  return [
    `工作目录：${workspace || task.workspace || '（未指定）'}`,
    memberBlock(member),
    `原始需求：\n${task.text}`,
    `简报：\n${brief || '（无）'}`,
    guideBlock(task.guideAnswers),
    instruction ? `补充指令：\n${instruction}` : '',
    mode === 'execute' ? '这次是允许执行的任务。' : '',
    '你负责完成工作并验证，不要只做计划。',
    '最终报告必须写明：改了什么、做了什么验证、结果如何、还有什么未解决。',
    '不要声称没有实际运行过的检查。',
    '不要留下后台任务；需要长时间的命令用前台方式并设置合理超时。',
    '不要把需要人决定的问题自己猜掉；写进报告后停下。',
  ].filter(Boolean).join('\n\n')
}

export function buildGuidePrompt({ task, brief, member }) {
  return [
    '你是 Lead，准备开工前要向用户做一次简短确认。',
    '请只输出一个 JSON 对象，不要代码围栏，不要额外解释。',
    '字段：{"questions":[{"id":"q1","header":"短标题","question":"要问的问题","detail":"可选背景","options":[{"label":"选项","description":"可选说明"}]}]}',
    `原始需求：\n${task.text}`,
    brief ? `已拟简报：\n${brief}` : '',
    memberBlock(member),
    '规则：',
    '1. 生成 2 到 3 道题，只问会改变做法或验收结果的关键歧义：范围边界、验收标准、风险/取舍、优先级。',
    '2. 不要问简报里已经写清楚的事，不要问密码、密钥或账号等敏感信息。',
    '3. 每题 2 到 4 个互斥选项，推荐项排第一并在标签末尾加“（推荐）”；每题都必须有一个“直接开工，按简报执行”选项，方便用户跳过。',
    '4. 问题不超过 120 字，选项标签不超过 40 字，说明不超过 80 字，全用中文。',
    '5. 若需求已非常明确，也至少给出 2 道最关键的确认题，并明确推荐“直接开工”。',
  ].filter(Boolean).join('\n\n')
}

export const SKIP_LABEL = '直接开工，按简报执行'

export function fallbackGuideQuestions(task) {
  return [
    {
      id: 'scope',
      header: '范围',
      question: `这次「${truncate(task?.title || task?.text || '任务', 40)}」优先做到哪一步？`,
      detail: '用来确定 Worker 的交付边界，避免做多或做少。',
      options: [
        { label: `按简报完整交付（推荐）`, description: '完成简报中的全部目标并做验证' },
        { label: '先做最小可用版本', description: '只打通核心路径，细节留到下一轮' },
        { label: SKIP_LABEL, description: '不再确认，直接按原简报开工' },
      ],
    },
    {
      id: 'acceptance',
      header: '验收',
      question: '你最看重哪项验收结果？',
      detail: 'Lead 会把它写入简报并作为审查依据。',
      options: [
        { label: '功能可用并有验证证据（推荐）', description: '需要实际运行或测试记录' },
        { label: '速度快、改动小', description: '尽量减少改动范围与耗时' },
        { label: SKIP_LABEL, description: '不再确认，直接按原简报开工' },
      ],
    },
  ]
}

function cleanLabel(value) {
  return text(value, 60).replace(/[（(]\s*(Recommended|推荐)\s*[）)]\s*$/i, '').trim()
}

export function isGuideSkip(answer) {
  if (!answer || typeof answer !== 'object') return true
  const selected = Array.isArray(answer.selected) ? answer.selected.map(cleanLabel).filter(Boolean) : []
  if (selected.length === 0) return true
  return selected.every(item => item === SKIP_LABEL)
}

export function parseGuideQuestions(raw) {
  const value = extractJson(raw)
  const items = Array.isArray(value.questions) ? value.questions : []
  if (items.length === 0) throw new Error('questions 不能为空')
  const questions = []
  const ids = new Set()
  for (const item of items.slice(0, 3)) {
    if (!item || typeof item !== 'object') continue
    const question = text(item.question, 160)
    if (!question) continue
    const options = []
    for (const option of Array.isArray(item.options) ? item.options.slice(0, 4) : []) {
      const label = text(option?.label, 60)
      if (label && !options.some(entry => entry.label === label)) {
        options.push({
          label,
          ...(text(option?.description, 100) ? { description: text(option.description, 100) } : {}),
        })
      }
    }
    if (options.length < 2) continue
    if (!options.some(option => cleanLabel(option.label) === SKIP_LABEL)) {
      options.push({ label: SKIP_LABEL, description: '跳过确认，直接开工' })
    }
    options[0].label = `${cleanLabel(options[0].label)}（推荐）`
    let id = text(item.id, 32).replace(/[^A-Za-z0-9_-]/g, '') || `q${questions.length + 1}`
    while (ids.has(id)) id = `${id}x`
    ids.add(id)
    questions.push({
      id,
      header: text(item.header, 30) || `确认 ${questions.length + 1}`,
      question,
      ...(text(item.detail, 200) ? { detail: text(item.detail, 200) } : {}),
      options,
    })
  }
  if (questions.length === 0) throw new Error('没有可用的问题')
  return questions
}

export function guideAnswerText(answer) {
  if (!answer || typeof answer !== 'object') return '已跳过'
  const selected = Array.isArray(answer.selected) ? answer.selected.map(cleanLabel).filter(Boolean) : []
  const custom = text(answer.custom, 400)
  if (custom && selected.length > 0) return `${selected.join('、')}；补充：${custom}`
  if (custom) return custom
  if (selected.length > 0) return selected.join('、')
  return '已跳过'
}

export function formatGuideAnswers(answers) {
  if (!Array.isArray(answers)) return []
  return answers.map(item => ({
    id: text(item.id, 32),
    question: text(item.question, 160),
    answer: guideAnswerText(item),
  })).filter(item => item.question)
}

export function parseGuideAnswer(raw) {
  if (!raw || typeof raw !== 'object') return []
  const items = Array.isArray(raw.answers) ? raw.answers : []
  return items.filter(item => item && typeof item === 'object').map(item => ({
    id: text(item.id, 32),
    selected: Array.isArray(item.selected) ? item.selected.map(value => text(value, 60)).filter(Boolean).slice(0, 4) : [],
    ...(text(item.custom, 400) ? { custom: text(item.custom, 400) } : {}),
  })).slice(0, 3)
}

export function parseEvalDecision(raw) {
  const value = extractJson(raw)
  const decision = value.decision
  if (!['answer', 'accept', 'clarify', 'ignore'].includes(decision)) {
    throw new Error('decision 必须是 answer、accept、clarify 或 ignore')
  }
  const result = { decision }
  const title = text(value.title, 80)
  const brief = text(value.brief, 6000)
  const answer = text(value.answer, 8000)
  const question = text(value.question, 1000)
  const reason = text(value.reason, 1000)
  if (title) result.title = title
  if (brief) result.brief = brief
  if (answer) result.answer = answer
  if (question) result.question = question
  if (reason) result.reason = reason
  if (decision === 'accept' && !brief) throw new Error('accept 时 brief 不能为空')
  if (decision === 'answer' && !answer) throw new Error('answer 时 answer 不能为空')
  if (decision === 'clarify' && !question) throw new Error('clarify 时 question 不能为空')
  return result
}

export function parseReviewDecision(raw) {
  const value = extractJson(raw)
  const decision = value.decision
  if (!['accept', 'rework', 'needs_human'].includes(decision)) {
    throw new Error('decision 必须是 accept、rework 或 needs_human')
  }
  const result = { decision }
  const summary = text(value.summary, 4000)
  const feedback = text(value.feedback, 4000)
  const question = text(value.question, 1000)
  if (summary) result.summary = summary
  if (feedback) result.feedback = feedback
  if (question) result.question = question
  if (decision === 'accept' && !summary) throw new Error('accept 时 summary 不能为空')
  if (decision === 'rework' && !feedback) throw new Error('rework 时 feedback 不能为空')
  if (decision === 'needs_human' && !question) throw new Error('needs_human 时 question 不能为空')
  return result
}
