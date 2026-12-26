import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildEvalPrompt,
  buildReviewPrompt,
  buildWorkerBrief,
  parseEvalDecision,
  parseReviewDecision,
} from '../lib/prompts.js'

const task = {
  text: '修复登录页的提交按钮',
  title: '修复登录',
  source: { kind: 'manual' },
  workspace: '/root/workspace',
  brief: '检查 Login.vue 并修复提交事件。',
}

test('eval prompt carries the original task, notes, mode, and JSON keys', () => {
  const prompt = buildEvalPrompt({ task, notes: ['用 pytest 验证'], workspace: '/root/workspace' })
  assert.match(prompt, /修复登录页的提交按钮/)
  assert.match(prompt, /用 pytest 验证/)
  assert.match(prompt, /当前模式：手动触发/)
  assert.match(prompt, /"decision"/)
  assert.match(prompt, /"brief"/)
  assert.match(prompt, /"question"/)
  assert.match(prompt, /只返回一个 JSON 对象/)
  assert.match(prompt, /accept 时必须填 brief/)
})

test('record eval prompt says accept only needs approval', () => {
  const prompt = buildEvalPrompt({
    task: { ...task, source: { kind: 'schedule', scheduleName: '每日巡检' }, recordOnly: true },
    notes: [],
    workspace: '/root/workspace',
  })
  assert.match(prompt, /仅记录模式/)
  assert.match(prompt, /进入待批准/)
  assert.match(prompt, /每日巡检/)
})

test('review prompt makes the tool-less Lead honest about evidence', () => {
  const prompt = buildReviewPrompt({
    task,
    notes: [],
    report: '我改了按钮并运行了测试。',
    evidence: [{ name: 'bash', isError: false, text: '3 passed' }],
    reworkCount: 1,
    maxRework: 2,
  })
  assert.match(prompt, /没有文件、搜索或命令工具/)
  assert.match(prompt, /不能自己读文件、跑测试或执行命令/)
  assert.match(prompt, /不得声称已验证/)
  assert.match(prompt, /3 passed/)
  assert.match(prompt, /返工次数：1 \/ 2/)
  assert.match(prompt, /"decision"/)
  assert.match(prompt, /"feedback"/)
})

test('worker brief includes workspace, original request, and honesty rules', () => {
  const brief = buildWorkerBrief({
    task,
    brief: task.brief,
    workspace: '/root/workspace',
    mode: 'execute',
    instruction: '先跑测试再改。',
  })
  assert.match(brief, /工作目录：\/root\/workspace/)
  assert.match(brief, /原始需求：/)
  assert.match(brief, /修复登录页的提交按钮/)
  assert.match(brief, /简报：/)
  assert.match(brief, /先跑测试再改。/)
  assert.match(brief, /最终报告必须写明/)
  assert.match(brief, /不要声称没有实际运行过的检查/)
  assert.match(brief, /不要留下后台任务/)
})

test('eval decision parser validates enums and required fields', () => {
  const accept = parseEvalDecision('```json\n{"decision":"accept","brief":"做 A","title":"A"}\n```')
  assert.equal(accept.decision, 'accept')
  assert.equal(accept.brief, '做 A')
  assert.equal(accept.title, 'A')

  assert.equal(parseEvalDecision('{"decision":"answer","answer":"就是 A"}').answer, '就是 A')
  assert.equal(parseEvalDecision('{"decision":"clarify","question":"要哪个目录？"}').question, '要哪个目录？')
  assert.equal(parseEvalDecision('{"decision":"ignore","reason":"无需处理"}').reason, '无需处理')
  assert.throws(() => parseEvalDecision('{"decision":"maybe"}'), /decision/)
  assert.throws(() => parseEvalDecision('{"decision":"accept"}'), /brief/)
  assert.throws(() => parseEvalDecision('no json'), /JSON/)
})

test('review decision parser validates enums and required fields', () => {
  assert.equal(parseReviewDecision('{"decision":"accept","summary":"已完成"}').summary, '已完成')
  assert.equal(parseReviewDecision('{"decision":"rework","feedback":"补测试"}').feedback, '补测试')
  assert.equal(parseReviewDecision('{"decision":"needs_human","question":"要不要改接口？"}').question, '要不要改接口？')
  assert.throws(() => parseReviewDecision('{"decision":"rework"}'), /feedback/)
  assert.throws(() => parseReviewDecision('{"decision":"yes"}'), /decision/)
})
