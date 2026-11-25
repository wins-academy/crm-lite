// Grok Bot connection — lets YOUR OWN AI assistant (Grok Bot, or any bot with a webhook) work with this CRM.
//
// Why: Grok Bot runs on a computer that goes to sleep. This CRM runs 24 hours on Railway.
// So the CRM does two things for the bot:
//   1. WAKE: when a customer sends a WhatsApp message, the CRM calls the bot's webhook ("you have new messages").
//      Only lead ids are sent — never the message text. If the call fails, receiving messages is not affected.
//   2. BOT API (/api/bot/...): the bot reads conversations and replies through the CRM's WhatsApp connection.
//      Protected by a token you generate in Settings. Only 5 actions: health, conversations, messages, lookup, send.
//      No delete, no broadcast, no settings. Reading does NOT mark messages as read.
//
// Everything is OFF until you turn it on in Settings → Grok Bot connection.
import crypto from 'node:crypto'
import { one, all, getSettings, setSetting } from './db.js'
import { wa, waitForAck } from './whatsapp.js'
import { sendToLead } from './leads.js'

const sha = (x) => crypto.createHash('sha256').update(String(x)).digest()

// ---------------- 1. Wake the bot ----------------
// Customers often send 3-4 messages in a row. Wait QUIET_MS after the last one, then call once.
const QUIET_MS = Number(process.env.BOT_WAKE_QUIET_MS ?? 5000)
const MIN_GAP_MS = Number(process.env.BOT_WAKE_MIN_GAP_MS ?? 30000) // at most one call every 30 s
const MAX_WAITING = 200
const MAX_TRIES = 5 // give up on a wake after 5 failed calls (wrong URL / bot down) so the logs don't fill up
let waiting = new Map(), timer = null, lastCall = 0, calling = false // leadId -> failed tries so far

// Called for every NEW message from a customer (not your own, not groups).
export function wakeBot(leadId) {
  try {
    if (!leadId) return
    if (!waiting.has(leadId) && waiting.size >= MAX_WAITING) return
    if (!waiting.has(leadId)) waiting.set(leadId, 0)
    schedule()
  } catch {} // must never break receiving messages
}

function schedule() {
  if (calling || !waiting.size) return
  clearTimeout(timer)
  timer = setTimeout(callWebhook, Math.max(QUIET_MS, lastCall + MIN_GAP_MS - Date.now()))
  timer.unref?.()
}

async function post(url, key, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
    redirect: 'manual', // a redirect counts as a failure (don't follow it somewhere else)
    signal: AbortSignal.timeout(10000),
  })
}

async function callWebhook() {
  timer = null
  if (calling || !waiting.size) return
  calling = true
  const batch = waiting; waiting = new Map(); lastCall = Date.now()
  let retry = false
  try {
    const s = await getSettings(['bot_enabled', 'bot_wake_url', 'bot_wake_key'])
    if (!s.bot_enabled || !s.bot_wake_url || !s.bot_wake_key) return // off: drop silently
    const leadIds = [...batch.keys()]
    const r = await post(s.bot_wake_url, s.bot_wake_key, { event: 'crm_inbound', leadIds, count: leadIds.length, at: new Date().toISOString() })
    if (r.status >= 500 || r.status === 429) { retry = true; console.log(`[botlink] wake ${r.status}, will retry`) }
    else if (r.status >= 400) console.error(`[botlink] wake refused (${r.status}). Check the webhook URL and key in Settings → Grok Bot connection.`)
    else console.log(`[botlink] woke the bot for ${leadIds.length} conversation(s)`)
  } catch (e) {
    retry = true
    console.error('[botlink] wake failed:', e.message)
  } finally {
    if (retry) {
      let dropped = 0
      for (const [id, n] of batch) {
        if (n + 1 >= MAX_TRIES) { dropped++; continue }
        if (!waiting.has(id) && waiting.size < MAX_WAITING) waiting.set(id, n + 1)
      }
      if (dropped) console.error(`[botlink] gave up waking the bot for ${dropped} conversation(s) after ${MAX_TRIES} tries. Check Settings → Grok Bot connection.`)
    }
    calling = false
    if (waiting.size) schedule()
  }
}

// "Test wake" button in Settings: one call right now, returns what the bot's webhook answered.
export async function testWake() {
  const s = await getSettings(['bot_wake_url', 'bot_wake_key'])
  if (!s.bot_wake_url || !s.bot_wake_key) throw new Error('Save the webhook URL and key first.')
  try {
    const r = await post(s.bot_wake_url, s.bot_wake_key, { event: 'crm_test', leadIds: [], count: 0, at: new Date().toISOString() })
    return { status: r.status, ok: r.status < 300 }
  } catch (e) { return { status: 0, ok: false, error: e.message } }
}

// Only for automated tests.
export function _resetWake() { clearTimeout(timer); waiting = new Map(); timer = null; lastCall = 0; calling = false }

// ---------------- Token (generated in Settings, shown once) ----------------
// We only store a fingerprint (sha256) of the token, so nobody can read it back from the database.
export async function newBotToken() {
  const token = crypto.randomBytes(32).toString('hex') // 64 characters
  await setSetting('bot_token_hash', sha(token).toString('hex'))
  return token
}

// ---------------- 2. Bot API ----------------
// Mount BEFORE the login check in index.js. The token is the only key; the browser login is not used here.
// deps: only for automated tests (fake WhatsApp). Normal use passes nothing.
export function mountBotApi(app, deps = {}) {
  const send = deps.sendToLead || sendToLead
  const ackOf = deps.waitForAck || waitForAck
  const isConnected = deps.isConnected || (() => wa.status === 'connected')
  const bad = new Map() // ip -> { n, at } : slow down token guessing
  // Sending limits, so a confused bot (or a leaked token) can't spam: per minute, overall and per customer.
  const LIMIT_ALL = Number(process.env.BOT_SEND_PER_MIN ?? 10), LIMIT_LEAD = 3
  let sent = [] // { leadId, at } in the last minute

  app.use('/api/bot', (req, res, next) => {
    (async () => {
      const ip = req.ip
      const b = bad.get(ip) || { n: 0, at: Date.now() }
      if (Date.now() - b.at > 15 * 60e3) { b.n = 0; b.at = Date.now() }
      if (b.n >= 20) return res.status(429).json({ ok: false, error: 'Too many wrong tokens. Wait 15 minutes.' })
      const s = await getSettings(['bot_enabled', 'bot_token_hash'])
      if (!s.bot_enabled || !s.bot_token_hash) return res.status(503).json({ ok: false, error: 'Bot connection is off. Turn it on in Settings → Grok Bot connection.' })
      const h = String(req.headers.authorization || '')
      const token = h.startsWith('Bearer ') ? h.slice(7).trim() : ''
      const got = sha(token), want = Buffer.from(s.bot_token_hash, 'hex')
      if (token.length < 32 || want.length !== got.length || !crypto.timingSafeEqual(got, want)) {
        b.n++; bad.set(ip, b)
        if (bad.size > 1000) for (const [k, v] of bad) if (Date.now() - v.at > 15 * 60e3) bad.delete(k)
        return res.status(401).json({ ok: false, error: 'unauthorized' })
      }
      bad.delete(ip)
      next()
    })().catch((e) => res.status(500).json({ ok: false, error: e.message }))
  })

  const h = (fn) => (req, res) => fn(req, res).catch((e) => res.status(500).json({ ok: false, error: e.message }))
  const leadById = (id) => (Number.isSafeInteger(Number(id)) ? one('SELECT id, name, phone, jid, stage, unread, last_in_at, last_out_at, ad_title, is_demo FROM leads WHERE id=$1', [Number(id)]) : null)

  // Is WhatsApp connected?
  app.get('/api/bot/health', h(async (req, res) => {
    res.json({ ok: true, whatsapp: isConnected() ? 'connected' : (wa.status || 'off') })
  }))

  // Conversations, newest first. ?awaiting=1 = the customer spoke last (waiting for a reply). ?q= name/phone.
  app.get('/api/bot/conversations', h(async (req, res) => {
    const where = ['last_message_at IS NOT NULL'], p = []
    if (req.query.awaiting === '1') where.push('last_in_at IS NOT NULL AND (last_out_at IS NULL OR last_in_at > last_out_at)')
    if (req.query.q) { p.push(`%${req.query.q}%`); where.push(`(name ILIKE $${p.length} OR phone ILIKE $${p.length})`) }
    const rows = await all(`SELECT id, name, phone, stage, unread, last_message_at, last_in_at, last_out_at,
      (SELECT body FROM messages m WHERE m.lead_id=leads.id ORDER BY created_at DESC LIMIT 1) AS last_body
      FROM leads WHERE ${where.join(' AND ')} ORDER BY last_message_at DESC LIMIT 200`, p)
    res.json({ ok: true, conversations: rows })
  }))

  // Messages of one conversation (last 200, oldest first). Does NOT change unread, sends no read receipt.
  app.get('/api/bot/conversations/:id/messages', h(async (req, res) => {
    const lead = await leadById(req.params.id)
    if (!lead) return res.status(404).json({ ok: false, error: 'not found' })
    const messages = await all(`SELECT * FROM (SELECT id, direction, body, sent_by, created_at FROM messages
      WHERE lead_id=$1 ORDER BY created_at DESC LIMIT 200) m ORDER BY created_at`, [lead.id])
    res.json({ ok: true, lead, messages })
  }))

  // Find a conversation by WhatsApp id (…@s.whatsapp.net or …@lid) or by phone number. Exact match only.
  app.get('/api/bot/lookup', h(async (req, res) => {
    const jid = String(req.query.jid || '').trim(), phone = String(req.query.phone || '').replace(/\D/g, '')
    if (!jid && !phone) return res.status(400).json({ ok: false, error: 'jid or phone required' })
    const rows = jid
      ? await all('SELECT id, name, phone, stage FROM leads WHERE jid=$1', [jid])
      : await all("SELECT id, name, phone, stage FROM leads WHERE regexp_replace(phone, '\\D', '', 'g') = $1 AND phone NOT LIKE 'lid:%'", [phone])
    res.json({ ok: true, matches: rows })
  }))

  // Send one text message. ONE attempt only — never retried here.
  //   200 sent       = WhatsApp confirmed it reached its server
  //   502 uncertain  = no confirmation in time. It MAY have been sent: check the chat, do NOT resend blindly
  //   503 not_sent   = WhatsApp is not connected, nothing was sent
  app.post('/api/bot/conversations/:id/send', h(async (req, res) => {
    const lead = await leadById(req.params.id)
    if (!lead) return res.status(404).json({ ok: false, status: 'rejected', error: 'not found' })
    const text = String(req.body?.text || '').trim()
    if (!text) return res.status(400).json({ ok: false, status: 'rejected', error: 'text required' })
    if (text.length > 4000) return res.status(400).json({ ok: false, status: 'rejected', error: 'text too long (max 4000)' })
    // Only people who wrote to you first (WhatsApp bans numbers that message strangers).
    if (!lead.last_in_at) return res.status(403).json({ ok: false, status: 'rejected', error: 'this customer has not written to you' })
    const isDemo = !!lead.is_demo
    if (!isDemo && !isConnected()) {
      console.log('[botlink] send', lead.id, 'not_sent')
      return res.status(503).json({ ok: false, status: 'not_sent', error: 'WhatsApp is not connected' })
    }
    const now = Date.now(); sent = sent.filter((x) => now - x.at < 60e3)
    if (sent.length >= LIMIT_ALL || sent.filter((x) => x.leadId === lead.id).length >= LIMIT_LEAD) {
      return res.status(429).json({ ok: false, status: 'rejected', error: 'too many messages in the last minute — slow down' })
    }
    sent.push({ leadId: lead.id, at: now })
    let waId = null
    try {
      waId = await send(lead.id, text, 'bot')
    } catch (e) {
      const notSent = /not connected/i.test(e.message)
      console.log('[botlink] send', lead.id, notSent ? 'not_sent' : 'uncertain')
      return res.status(notSent ? 503 : 502).json({ ok: false, status: notSent ? 'not_sent' : 'uncertain', error: e.message })
    }
    // Your bot replied: drop the CRM AI's pending drafts for this lead (same as when you reply yourself).
    await one("UPDATE ai_drafts SET status='ignored', decided_at=NOW() WHERE lead_id=$1 AND status='pending' RETURNING 1", [lead.id])
    if (isDemo) { console.log('[botlink] send', lead.id, 'demo'); return res.json({ ok: true, status: 'sent', demo: true }) }
    const ack = waId ? await ackOf(waId) : null
    const status = ack != null && ack >= 2 ? 'sent' : ack === 0 ? 'failed' : 'uncertain' // 0 = WhatsApp reported an error
    console.log('[botlink] send', lead.id, waId || '-', status) // audit trail in Railway logs
    if (status === 'sent') return res.json({ ok: true, status, waId, ack })
    res.status(502).json({ ok: false, status, waId, ack, note: status === 'failed' ? 'WhatsApp reported an error: not delivered.' : 'No confirmation from WhatsApp yet. Check the chat before sending again.' })
  }))
}
