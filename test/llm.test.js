import test from 'node:test'
import assert from 'node:assert/strict'
import { buildModelOptions, collectText, formatModelOptions, resolveRoute } from '../lib/llm.js'
import { parseRoute } from '../lib/util.js'

const providers = [
  { id: 'p1', name: 'Provider One' },
  { id: 'p2', name: 'Provider Two' },
]
const models = {
  p1: [
    { id: 'text-1', name: 'Text One' },
    { id: 'gpt-image-2', name: 'Image Model' },
  ],
  p2: [
    { id: 'image-gen', name: 'Picture Maker' },
    { id: 'chat-2', name: 'Chat Two', description: 'text chat' },
  ],
}

test('model options label provider and model, exclude image-ish entries, and keep selected first', () => {
  const all = formatModelOptions(providers, models, [{ provider: 'p2', model: 'chat-2' }])
  assert.equal(all[0].value, 'p2::chat-2')
  assert.equal(all[0].label, 'Provider Two · Chat Two')
  assert.ok(all.every(item => !/image/i.test(item.label)))
  assert.equal(all.length, 2)
  assert.deepEqual(parseRoute(all[1].value), { provider: 'p1', model: 'text-1' })
})

test('model options are capped at 24', () => {
  const many = { p1: Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}` })) }
  assert.equal(formatModelOptions([{ id: 'p1', name: 'P' }], many).length, 24)
})

test('buildModelOptions reads each provider and ignores a failing provider', async () => {
  const fake = {
    listProviders: () => providers,
    listModels: async provider => {
      if (provider === 'p2') throw new Error('offline')
      return models.p1
    },
  }
  const options = await buildModelOptions(fake)
  assert.deepEqual(options.map(item => item.value), ['p1::text-1'])
})

test('collectText joins deltas and rejects error or aborted finishes', async () => {
  async function* stream() {
    yield { type: 'text-delta', index: 0, text: 'hel' }
    yield { type: 'text-delta', index: 0, text: 'lo' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  assert.equal(await collectText(stream()), 'hello')

  async function* broken() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } }
  }
  await assert.rejects(() => collectText(broken()), /RATE_LIMIT/)

  async function* aborted() {
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'stopped' } } }
  }
  await assert.rejects(() => collectText(aborted()), /ABORTED/)
})

test('resolveRoute uses resolveCallConfig when present', async () => {
  const fake = {
    resolveCallConfig: async route => ({ ...route, reasoningEffort: 'high', maxTokens: 100 }),
  }
  assert.deepEqual(await resolveRoute(fake, { provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
  assert.deepEqual(await resolveRoute({}, { provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
})
