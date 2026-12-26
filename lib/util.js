export function truncate(text, max = 200) {
  const value = String(text ?? '')
  if (max <= 0) return ''
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

export function encodeRoute(route) {
  return `${route.provider}::${route.model}`
}

export function parseRoute(value) {
  if (typeof value !== 'string') return null
  const at = value.indexOf('::')
  if (at <= 0) return null
  const provider = value.slice(0, at)
  const model = value.slice(at + 2)
  return provider && model ? { provider, model } : null
}

export function extractJson(text) {
  const source = String(text ?? '').trim()
  const candidates = [source]
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) candidates.push(fenced[1].trim())
  const first = source.indexOf('{')
  const last = source.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(source.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error('模型没有返回合法的 JSON 对象')
}

export function extractAssistantText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

export function lastAssistantText(events, fromSeq = 0) {
  if (!Array.isArray(events)) return ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (!event || (event.seq ?? 0) <= fromSeq) continue
    if (event.type !== 'assistant/message') continue
    const message = event.data?.message
    if (message) return extractAssistantText(message)
    if (Array.isArray(event.data?.content)) return extractAssistantText({ content: event.data.content })
  }
  return ''
}

export function collectToolEvidence(events, fromSeq = 0, limit = 12, maxChars = 500) {
  if (!Array.isArray(events)) return []
  const callNames = new Map()
  for (const event of events) {
    if (event?.type === 'tool/call' && event.data?.callId) {
      callNames.set(event.data.callId, event.data.name)
    }
  }
  const results = []
  for (const event of events) {
    if (!event || (event.seq ?? 0) <= fromSeq) continue
    if (event.type !== 'tool/result') continue
    const message = event.data?.message
    if (!message) continue
    results.push({
      name: callNames.get(message.toolCallId) ?? 'tool',
      isError: message.isError === true,
      text: truncate(extractAssistantText(message), maxChars),
    })
  }
  return results.slice(-Math.max(0, limit))
}

export function formValues(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  if (value.data && typeof value.data === 'object' && !Array.isArray(value.data)) return value.data
  if (value.values && typeof value.values === 'object' && !Array.isArray(value.values)) return value.values
  return value
}

export function formatTitle(text, max = 60) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map(part => part.trim())
    .find(Boolean)
  return truncate(line || '未命名任务', max)
}
