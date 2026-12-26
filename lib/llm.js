import { encodeRoute } from './util.js'

const EXCLUDED = /(^|[-_/ ])image|imagegen|tts|embed|speech|audio|video/i

function isChatModel(model) {
  if (!model || typeof model.id !== 'string' || model.id === '') return false
  const label = `${model.id} ${model.name ?? ''} ${model.description ?? ''}`
  if (EXCLUDED.test(label)) return false
  if (Array.isArray(model.inputModalities) && model.inputModalities.length > 0
    && !model.inputModalities.includes('text')) return false
  return true
}

function providerEntries(providers, modelsByProvider) {
  const lookup = id => modelsByProvider instanceof Map ? modelsByProvider.get(id) : modelsByProvider?.[id]
  const result = []
  for (const provider of providers ?? []) {
    if (!provider || typeof provider.id !== 'string' || !provider.id) continue
    const name = provider.name || provider.id
    const models = []
    for (const model of lookup(provider.id) ?? []) {
      if (!isChatModel(model)) continue
      models.push({
        label: model.name || model.id,
        value: encodeRoute({ provider: provider.id, model: model.id }),
        model: model.id,
      })
    }
    if (models.length > 0) result.push({ provider: provider.id, name, models })
  }
  return result
}

export function formatModelOptions(providers, modelsByProvider, selectedRoutes = []) {
  const entries = []
  for (const channel of providerEntries(providers, modelsByProvider)) {
    for (const model of channel.models) {
      entries.push({
        label: `${channel.name} · ${model.label}`,
        value: model.value,
      })
    }
  }
  const selected = []
  for (const route of selectedRoutes ?? []) {
    const value = encodeRoute(route)
    const found = entries.find(entry => entry.value === value)
    if (found && !selected.includes(found)) selected.push(found)
  }
  const rest = entries
    .filter(entry => !selected.includes(entry))
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
  return [...selected, ...rest].slice(0, 24)
}

/** Grouped by provider/channel so the panel only shows channels until one is expanded. */
export function formatModelChannels(providers, modelsByProvider, selectedRoutes = []) {
  const selected = new Set((selectedRoutes ?? []).filter(Boolean).map(route => encodeRoute(route)))
  const channels = providerEntries(providers, modelsByProvider).map(channel => {
    const models = [...channel.models].sort((a, b) => {
      const aSelected = selected.has(a.value) ? 0 : 1
      const bSelected = selected.has(b.value) ? 0 : 1
      return aSelected - bSelected || a.label.localeCompare(b.label, 'zh-CN')
    }).slice(0, 24)
    return {
      provider: channel.provider,
      name: channel.name,
      count: models.length,
      models,
    }
  })
  channels.sort((a, b) => {
    const aSelected = a.models.some(model => selected.has(model.value)) ? 0 : 1
    const bSelected = b.models.some(model => selected.has(model.value)) ? 0 : 1
    return aSelected - bSelected || a.name.localeCompare(b.name, 'zh-CN')
  })
  return channels
}

async function fetchProviderModels(llm) {
  const providers = typeof llm?.listProviders === 'function' ? await llm.listProviders() : []
  const modelsByProvider = {}
  for (const provider of providers ?? []) {
    try {
      modelsByProvider[provider.id] = typeof llm.listModels === 'function'
        ? await llm.listModels(provider.id)
        : []
    } catch {
      modelsByProvider[provider.id] = []
    }
  }
  return { providers, modelsByProvider }
}

export async function buildModelOptions(llm, selectedRoutes = []) {
  const { providers, modelsByProvider } = await fetchProviderModels(llm)
  return formatModelOptions(providers, modelsByProvider, selectedRoutes)
}

export async function buildModelChannels(llm, selectedRoutes = []) {
  const { providers, modelsByProvider } = await fetchProviderModels(llm)
  return formatModelChannels(providers, modelsByProvider, selectedRoutes)
}

export async function collectText(stream) {
  let text = ''
  let finished = false
  for await (const chunk of stream) {
    if (!chunk) continue
    if (chunk.type === 'text-delta') {
      text += chunk.text ?? ''
    } else if (chunk.type === 'finish') {
      finished = true
      const kind = chunk.reason?.kind
      if (kind === 'error' || kind === 'aborted') {
        const code = chunk.reason?.failure?.code ?? kind
        const message = chunk.reason?.failure?.message ?? kind
        const error = new Error(`LLM_${code}: ${message}`)
        error.code = code
        throw error
      }
    }
  }
  if (!finished) throw new Error('模型没有返回结束标记')
  return text
}

export async function resolveRoute(llm, route) {
  if (typeof llm?.resolveCallConfig === 'function') {
    const value = await llm.resolveCallConfig({ provider: route.provider, model: route.model })
    return { provider: value.provider, model: value.model }
  }
  return { provider: route.provider, model: route.model }
}
