// One function to talk to any of the 4 AI providers.
// To add another provider, add an entry to PROVIDERS.
import { getSettings } from './db.js'

export const PROVIDERS = {
  grok: {
    label: 'Grok (xAI)',
    defaultModel: 'grok-4-fast',
    keyHint: 'xai-...  (console.x.ai → API Keys)',
    async call({ key, model, system, messages }) {
      return openAiStyle('https://api.x.ai/v1/chat/completions', key, model, system, messages)
    },
  },
  claude: {
    label: 'Claude (Anthropic)',
    defaultModel: 'claude-sonnet-5-5',
    keyHint: 'sk-ant-...  (console.anthropic.com → API Keys)',
    async call({ key, model, system, messages }) {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, system, max_tokens: 600, messages }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`)
      return {
        text: (j.content || []).map((c) => c.text || '').join('').trim(),
        tokens: (j.usage?.input_tokens || 0) + (j.usage?.output_tokens || 0),
      }
    },
  },
  openai: {
    label: 'ChatGPT (OpenAI)',
    defaultModel: 'gpt-5-mini',
    keyHint: 'sk-...  (platform.openai.com → API keys)',
    async call({ key, model, system, messages }) {
      return openAiStyle('https://api.openai.com/v1/chat/completions', key, model, system, messages)
    },
  },
  gemini: {
    label: 'Gemini (Google)',
    defaultModel: 'gemini-2.5-flash',
    keyHint: 'AIza...  (aistudio.google.com → Get API key)',
    async call({ key, model, system, messages }) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`)
      return {
        text: (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim(),
        tokens: j.usageMetadata?.totalTokenCount || 0,
      }
    },
  },
}

async function openAiStyle(url, key, model, system, messages) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, ...messages] }),
  })
  const j = await r.json()
  if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`)
  return { text: (j.choices?.[0]?.message?.content || '').trim(), tokens: j.usage?.total_tokens || 0 }
}

// messages: [{ role: 'user' | 'assistant', content }]
export async function chat({ system, messages }) {
  const s = await getSettings(['ai_provider', 'ai_model', 'ai_keys'])
  const p = PROVIDERS[s.ai_provider]
  if (!p) throw new Error('Unknown AI provider')
  const key = (s.ai_keys || {})[s.ai_provider]
  if (!key) throw new Error(`No API key for ${p.label}. Add it in Settings → AI.`)
  // Most providers need the conversation to start with the customer and alternate roles.
  const merged = []
  for (const m of messages) {
    if (merged.length && merged[merged.length - 1].role === m.role) merged[merged.length - 1].content += '\n' + m.content
    else merged.push({ ...m })
  }
  while (merged.length && merged[0].role !== 'user') merged.shift()
  if (!merged.length) merged.push({ role: 'user', content: '(no message yet)' })
  return p.call({ key, model: s.ai_model || p.defaultModel, system, messages: merged })
}
