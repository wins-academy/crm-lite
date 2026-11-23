// AI Agent: replies to leads and follows up when they go quiet.
// Default is "draft": the AI writes, a person presses Send. "auto" sends by itself.
import { q, one, all, getSettings } from './db.js'
import { chat } from './ai.js'
import { sendToLead } from './leads.js'
import { wa } from './whatsapp.js'
import { bus } from './bus.js'

const timers = new Map()

// Called after every message from a lead. Waits a bit so we answer the whole thought, not each line.
export async function onLeadMessage(leadId) {
  const s = await getSettings(['ai_enabled', 'ai_wait_sec'])
  if (!s.ai_enabled) return
  clearTimeout(timers.get(leadId))
  timers.set(leadId, setTimeout(() => {
    timers.delete(leadId)
    replyNow(leadId).catch((e) => console.error('[agent] reply failed:', e.message))
  }, Math.max(5, Number(s.ai_wait_sec) || 45) * 1000))
}

async function replyNow(leadId) {
  const s = await getSettings(['ai_mode', 'ai_human_pause_h', 'ai_daily_cap'])
  const { text, tokens } = await writeMessage(leadId, 'reply')
  if (!text) return
  const lead = await one('SELECT * FROM leads WHERE id=$1', [leadId])
  const humanRecently = lead.human_out_at && (Date.now() - new Date(lead.human_out_at)) < s.ai_human_pause_h * 3600e3
  const canAuto = s.ai_mode === 'auto' && !humanRecently && wa.status === 'connected'
    && (await sentToday()) < s.ai_daily_cap && await inSendHours()
  if (canAuto) {
    await sendToLead(leadId, text, 'ai')
    await q("INSERT INTO ai_drafts(lead_id, kind, body, status, tokens, decided_at) VALUES($1,'reply',$2,'sent',$3,NOW())", [leadId, text, tokens])
  } else {
    await saveDraft(leadId, 'reply', text, tokens)
  }
}

async function saveDraft(leadId, kind, text, tokens) {
  // Only keep the newest pending draft per lead.
  await q("UPDATE ai_drafts SET status='ignored', decided_at=NOW() WHERE lead_id=$1 AND status='pending'", [leadId])
  await q('INSERT INTO ai_drafts(lead_id, kind, body, tokens) VALUES($1,$2,$3,$4)', [leadId, kind, text, tokens])
  bus.emit('event', { type: 'draft', leadId })
}

// Build the prompt from: your persona + knowledge base + products + this lead + the conversation.
export async function writeMessage(leadId, kind = 'reply') {
  const s = await getSettings(['business_name', 'ai_persona', 'knowledge_base'])
  const lead = await one('SELECT * FROM leads WHERE id=$1', [leadId])
  const products = await all('SELECT name, price FROM products ORDER BY id')
  const interested = await all('SELECT p.name FROM lead_products lp JOIN products p ON p.id=lp.product_id WHERE lp.lead_id=$1', [leadId])
  const history = (await all('SELECT direction, body FROM messages WHERE lead_id=$1 ORDER BY created_at DESC LIMIT 30', [leadId])).reverse()

  const system = [
    `You work for ${s.business_name}. ${s.ai_persona}`,
    `## Products\n${products.map((p) => `- ${p.name}: RM ${Number(p.price).toFixed(0)}`).join('\n') || '(none yet)'}`,
    `## Knowledge base\n${s.knowledge_base || '(empty)'}`,
    `## This customer\nName: ${lead.name || 'unknown'}\nStage: ${lead.stage}\nCame from ad: ${lead.ad_title || '-'}\nInterested in: ${interested.map((i) => i.name).join(', ') || '-'}`,
    kind === 'followup'
      ? '## Task\nThe customer has not replied for a few days. Write ONE short, friendly follow-up message that gives a reason to reply. Do not repeat earlier messages. Output only the message.'
      : '## Task\nWrite the next reply to the customer. Output only the message text, nothing else.',
  ].join('\n\n')
  const messages = history.map((m) => ({ role: m.direction === 'in' ? 'user' : 'assistant', content: m.body }))
  if (kind === 'followup') messages.push({ role: 'user', content: '(no reply from customer for several days)' })
  return chat({ system, messages })
}

async function sentToday() {
  const r = await one("SELECT COUNT(*)::int AS n FROM messages WHERE sent_by IN ('ai','followup') AND created_at > NOW() - INTERVAL '24 hours'")
  return r.n
}

export async function inSendHours() {
  const s = await getSettings(['send_hours', 'timezone'])
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: s.timezone }).format(new Date()))
  return h >= s.send_hours[0] && h < s.send_hours[1]
}

// Every 10 minutes: find leads who went quiet and follow up on day 2, 5, 10 (configurable).
export async function followupTick() {
  const s = await getSettings(['followup_enabled', 'followup_mode', 'followup_days', 'ai_daily_cap'])
  if (!s.followup_enabled || !(await inSendHours())) return
  const days = s.followup_days
  const due = await all(`
    SELECT l.id, l.followups_sent,
      (SELECT MAX(created_at) FROM messages m WHERE m.lead_id=l.id AND m.direction='out' AND m.sent_by<>'followup') AS base
    FROM leads l
    WHERE l.is_demo = FALSE AND l.last_in_at IS NOT NULL
      AND l.last_out_at > l.last_in_at              -- we spoke last, they went quiet
      AND l.stage NOT IN ('Won','Lost')
      AND l.followups_sent < $1
      AND NOT EXISTS (SELECT 1 FROM ai_drafts d WHERE d.lead_id=l.id AND d.status='pending')`, [days.length])
  for (const l of due) {
    if (!l.base) continue
    const ageDays = (Date.now() - new Date(l.base)) / 864e5
    if (ageDays < days[l.followups_sent]) continue
    try {
      const { text, tokens } = await writeMessage(l.id, 'followup')
      if (!text) continue
      if (s.followup_mode === 'auto' && wa.status === 'connected' && (await sentToday()) < s.ai_daily_cap) {
        await sendToLead(l.id, text, 'followup')
        await q('UPDATE leads SET followups_sent=followups_sent+1 WHERE id=$1', [l.id])
        await q("INSERT INTO ai_drafts(lead_id, kind, body, status, tokens, decided_at) VALUES($1,'followup',$2,'sent',$3,NOW())", [l.id, text, tokens])
      } else {
        await saveDraft(l.id, 'followup', text, tokens)
        await q('UPDATE leads SET followups_sent=followups_sent+1 WHERE id=$1', [l.id])
      }
    } catch (e) { console.error('[agent] follow-up failed:', e.message) }
  }
}
