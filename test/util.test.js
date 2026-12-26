import test from 'node:test'
import assert from 'node:assert/strict'
import {
  collectToolEvidence,
  encodeRoute,
  extractAssistantText,
  extractJson,
  formValues,
  formatTitle,
  lastAssistantText,
  parseRoute,
  truncate,
} from '../lib/util.js'

test('truncate keeps short text and marks long text', () => {
  assert.equal(truncate('hello', 10), 'hello')
  assert.equal(truncate('hello world', 8), 'hello w…')
  assert.equal(truncate('anything', 0), '')
})

test('route encoding round-trips at the first separator', () => {
  const route = { provider: 'custom-a', model: 'model::x' }
  assert.equal(encodeRoute(route), 'custom-a::model::x')
  assert.deepEqual(parseRoute(encodeRoute(route)), route)
  assert.equal(parseRoute('no-separator'), null)
  assert.equal(parseRoute('::model'), null)
  assert.equal(parseRoute('provider::'), null)
})

test('extractJson accepts plain, fenced, and prose-wrapped objects', () => {
  assert.deepEqual(extractJson('{"decision":"accept"}'), { decision: 'accept' })
  assert.deepEqual(extractJson('```json\n{"decision":"accept"}\n```'), { decision: 'accept' })
  assert.deepEqual(extractJson('result:\n{"decision":"ignore","reason":"no"}\nthanks'), {
    decision: 'ignore',
    reason: 'no',
  })
  assert.throws(() => extractJson('no json here'), /JSON/)
  assert.throws(() => extractJson('[1,2]'), /JSON/)
})

test('assistant text is extracted from content blocks', () => {
  assert.equal(
    extractAssistantText({ content: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'r' }, { type: 'text', text: 'b' }] }),
    'ab',
  )
  assert.equal(extractAssistantText({ content: [] }), '')
})

test('lastAssistantText respects the starting sequence', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old' }] } } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'new' }] } } },
    { seq: 3, type: 'tool/result', data: {} },
  ]
  assert.equal(lastAssistantText(events, 0), 'new')
  assert.equal(lastAssistantText(events, 1), 'new')
  assert.equal(lastAssistantText(events, 2), '')
})

test('tool evidence pairs calls with results and keeps the newest', () => {
  const events = [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"pwd"}' } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '/root/workspace' }] } } },
    { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'grep', arguments: '{}' } },
    { seq: 4, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'not found' }] } } },
    { seq: 5, type: 'tool/call', data: { callId: 'c3', name: 'edit', arguments: '{}' } },
    { seq: 6, type: 'tool/result', data: { message: { toolCallId: 'c3', isError: false, content: [{ type: 'text', text: 'okay' }] } } },
  ]
  assert.deepEqual(collectToolEvidence(events, 0, 2, 100), [
    { name: 'grep', isError: true, text: 'not found' },
    { name: 'edit', isError: false, text: 'okay' },
  ])
  assert.deepEqual(collectToolEvidence(events, 4, 10, 3), [
    { name: 'edit', isError: false, text: 'ok…' },
  ])
})

test('form values accept direct, data-wrapped, and values-wrapped objects', () => {
  assert.deepEqual(formValues({ a: 1 }), { a: 1 })
  assert.deepEqual(formValues({ data: { a: 1 } }), { a: 1 })
  assert.deepEqual(formValues({ values: { a: 1 } }), { a: 1 })
  assert.deepEqual(formValues(null), {})
  assert.deepEqual(formValues('x'), {})
})

test('formatTitle uses the first non-empty line', () => {
  assert.equal(formatTitle('\n  first line  \nsecond'), 'first line')
  assert.equal(formatTitle('', 10), '未命名任务')
  assert.equal(formatTitle('abcdefghijk', 6), 'abcde…')
})
