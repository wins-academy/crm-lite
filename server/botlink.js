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
import { q, one, all, getSetting, getSettings, setSetting } from './db.js'
import { wa, waitForAck } from './whatsapp.js'
import { sendToLead } from './leads.js'

const sha = (x) => crypto.createHash('sha256').update(String(x)).digest()

// ---------------- 1. Wake the bot ----------------
// Customers often send 3-4 messages in a row. Wait QUIET_MS after the last one, then call once.
// Optional Railway variables (the defaults are safe; you don't need to set any):
//   BOT_WAKE_DISABLED=1            emergency off: no wake calls at all (receiving messages still works)
//   BOT_WAKE_MAX_PER_HOUR (20)     at most this many webhook calls per hour (counted in bot_wake_log, so a restart doesn't reset it)
//   BOT_WAKE_SKIP_PHONES           comma list of numbers that never wake the bot (yourself, test phones…)
//   BOT_WAKE_SKIP_STAGES (empty)   stages that never wake the bot, e.g. Won,Lost (Lost turns back to Following Up when they write)
//   BOT_WAKE_BACKLOG_MIN (10)      a message already this old when it arrives (after a reconnect) → not now, the sweep decides
//   BOT_WAKE_HUMAN_QUIET_MIN (15)  you typed a reply in the last 15 min → not now, the sweep decides (the bot's own replies don't count)
//   BOT_WAKE_SWEEP_MIN (10)        every 10 min: ONE call for customers still waiting that were not woken (0 = off)
//   BOT_WAKE_SWEEP_AGE_MIN (2) / BOT_WAKE_SWEEP_LOOKBACK_H (6) / BOT_WAKE_SWEEP_MAX (30)
// "Not now" messages ("ok", "thanks", emoji, sticker, photo without words, auto-replies, old backlog) are not lost:
// if the customer is still waiting, the 10-minute sweep wakes the bot once for all of them.
// If the sweep is off (BOT_WAKE_SWEEP_MIN=0), nothing is put off: every message wakes the bot as before (the "never" list still applies).
const env = process.env
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Math.max(0, Number(v))) // never negative
const QUIET_MS = num(env.BOT_WAKE_QUIET_MS, 5000)
const MIN_GAP_MS = num(env.BOT_WAKE_MIN_GAP_MS, 30000) // at most one call every 30 s
const DISABLED = ['1', 'true', 'yes', 'on'].includes(String(env.BOT_WAKE_DISABLED || '').trim().toLowerCase())
const MAX_PER_HOUR = num(env.BOT_WAKE_MAX_PER_HOUR, 20)
const BACKLOG_MS = num(env.BOT_WAKE_BACKLOG_MIN, 10) * 60e3
const HUMAN_QUIET_MS = num(env.BOT_WAKE_HUMAN_QUIET_MIN, 15) * 60e3
const SWEEP_MS = num(env.BOT_WAKE_SWEEP_MIN, 10) ? Math.max(1, num(env.BOT_WAKE_SWEEP_MIN, 10)) * 60e3 : 0 // 0 = off, otherwise at least 1 min
const SWEEP_AGE_MS = num(env.BOT_WAKE_SWEEP_AGE_MIN, 2) * 60e3
const SWEEP_LOOKBACK_MS = num(env.BOT_WAKE_SWEEP_LOOKBACK_H, 6) * 3600e3
const SWEEP_MAX = Math.max(1, num(env.BOT_WAKE_SWEEP_MAX, 30))
const digits = (s) => String(s || '').replace(/\D/g, '').replace(/^0/, '60')
const SKIP_PHONES = new Set(String(env.BOT_WAKE_SKIP_PHONES || '').split(',').map(digits).filter((d) => d.length >= 6))
const SKIP_STAGES = String(env.BOT_WAKE_SKIP_STAGES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
const MAX_WAITING = 200
const MAX_TRIES = 5 // give up on a wake after 5 failed calls (wrong URL / bot down) so the logs don't fill up
let waiting = new Map(), timer = null, lastCall = 0, calling = false // leadId -> failed tries so far
let sweepTimer = null, sweeping = false, callTimes = [], now = () => Date.now()

// Whole message is only one of these (case, punctuation, emoji ignored). Short on purpose: a real question never matches.
const NOISE = new Set(['ok', 'okay', 'okey', 'okie', 'oki', 'okk', 'okok', 'k', 'kk', 'noted', 'noted thanks', 'noted tq', 'thanks', 'thank you', 'thankyou',
  'thanks a lot', 'thank you very much', 'tq', 'ty', 'tqvm', 'thx', 'ok thanks', 'ok thank you', 'ok tq', 'ok noted', 'ok ty', 'alright', 'sure', 'got it',
  'terima kasih', 'baik', 'ok baik', 'ok terima kasih', '谢谢', '谢谢你', '多谢', '感谢', '好', '好的', '好哦', '好滴', '收到', '嗯', '嗯嗯', '好的谢谢', '好谢谢', 'ok谢谢', '收到谢谢'])
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u200d\ufe0f\u20e3]/gu
const AUTO_REPLY = /\bauto[- ]?reply\b|\bautomatic reply\b|\bout of (the )?office\b|\bi am currently away\b|\bi'm currently away\b|自动回复/i
export function isNoise(text) {
  const t = String(text || '').trim()
  if (t === '[sticker]') return 'sticker'
  if (t === '[photo]' || t === '[video]') return 'media_no_caption' // whatsapp.js placeholder = no caption
  if (!t || t === '[voice message]' || t === '[document]') return ''
  const noEmoji = t.replace(EMOJI, '').trim()
  if (!noEmoji) return 'emoji'
  const key = noEmoji.toLowerCase().replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!key || NOISE.has(key) || NOISE.has(key.replace(/ /g, ''))) return 'thanks_ok'
  if (AUTO_REPLY.test(t)) return 'auto_reply'
  return ''
}

async function skipReason(lead) {
  if (!lead || lead.is_demo) return 'demo'
  if (SKIP_PHONES.size && SKIP_PHONES.has(digits(lead.phone))) return 'skip_phone'
  if (SKIP_STAGES.includes(String(lead.stage || '').toLowerCase())) return 'stage'
  return ''
}
async function humanRecent(leadId) {
  if (!HUMAN_QUIET_MS) return false
  return !!(await one("SELECT 1 FROM messages WHERE lead_id=$1 AND direction='out' AND sent_by='human' AND created_at > $2 LIMIT 1", [leadId, new Date(now() - HUMAN_QUIET_MS)]))
}
// '' = wake now; 'skip:…' = never (not even the sweep); 'defer:…' = not now (the sweep decides). Errors → '' (better one extra wake than a lost customer).
export async function wakeGate(leadId, { text, at } = {}) {
  try {
    const lead = await one('SELECT id, phone, stage, is_demo FROM leads WHERE id=$1', [leadId])
    const s = await skipReason(lead)
    if (s) return 'skip:' + s
    if (!SWEEP_MS) return '' // no sweep = nobody would pick a put-off message up → wake now
    const n = text === undefined ? '' : isNoise(text)
    if (n) return 'defer:' + n
    if (BACKLOG_MS && at && now() - new Date(at).getTime() > BACKLOG_MS) return 'defer:backlog'
    if (await humanRecent(leadId)) return 'defer:human'
    return ''
  } catch { return '' }
}

// Called for every NEW message from a customer (not your own, not groups). msg = { text, at } (only used here, never sent).
export async function wakeBot(leadId, msg) {
  try {
    if (!leadId || DISABLED) return false
    if (await wakeGate(leadId, msg)) return false
    if (!waiting.has(leadId) && waiting.size >= MAX_WAITING) return false
    if (!waiting.has(leadId)) waiting.set(leadId, 0)
    schedule()
    return true
  } catch { return false } // must never break receiving messages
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

// Wake log: only lead ids and the result, never phone numbers or message text.
async function log(source, leadIds, result) {
  try { await q('INSERT INTO bot_wake_log(source, lead_ids, result) VALUES($1,$2,$3)', [source, leadIds, result]) } catch (e) { console.error('[botlink] wake log failed:', e.message) }
}
async function callsLastHour() {
  callTimes = callTimes.filter((x) => x > now() - 3600e3)
  let n = 0
  try { n = (await one("SELECT COUNT(*)::int AS n FROM bot_wake_log WHERE at > $1 AND result <> 'gave_up' AND result NOT LIKE 'skipped%'", [new Date(now() - 3600e3)]))?.n || 0 } catch {}
  return Math.max(n, callTimes.length)
}
// One webhook call → 'ok' | 'retry' | 'refused' | 'cap' | 'off'
async function callOnce(leadIds, source) {
  const s = await getSettings(['bot_enabled', 'bot_wake_url', 'bot_wake_key'])
  if (DISABLED || !s.bot_enabled || !s.bot_wake_url || !s.bot_wake_key) return 'off'
  if (await callsLastHour() >= MAX_PER_HOUR) {
    console.log(`[botlink] ${MAX_PER_HOUR} wake calls in the last hour — ${leadIds.length} conversation(s) left for the sweep`)
    await log(source, leadIds, 'skipped_cap')
    return 'cap'
  }
  // Remember last_in_at BEFORE the call: a message arriving during the call stays "not woken" for the next wake / sweep.
  const snap = await all('SELECT id, last_in_at FROM leads WHERE id = ANY($1)', [leadIds])
  callTimes.push(now())
  let result = 'retry', status = 0
  try {
    const r = await post(s.bot_wake_url, s.bot_wake_key, { event: 'crm_inbound', leadIds, count: leadIds.length, reason: source, at: new Date().toISOString() })
    status = r.status
    result = status >= 200 && status < 300 ? 'ok' : (status >= 500 || status === 429) ? 'retry' : 'refused' // 3xx = refused (we never follow redirects)
  } catch (e) { console.error('[botlink] wake failed:', e.message) }
  await log(source, leadIds, result === 'ok' ? 'ok' : `${result}_${status}`)
  if (result === 'ok') {
    for (const x of snap) await q('UPDATE leads SET bot_woken_at = GREATEST(COALESCE(bot_woken_at, $2), $2) WHERE id=$1', [x.id, x.last_in_at]).catch(() => {})
    console.log(`[botlink] woke the bot for ${leadIds.length} conversation(s) (${source})`)
  } else if (result === 'refused') console.error(`[botlink] wake refused (${status}). Check the webhook URL and key in Settings → Grok Bot connection.`)
  else console.log(`[botlink] wake ${status || 'network error'}, will retry (${source})`)
  return result
}

async function callWebhook() {
  timer = null
  if (calling || !waiting.size) return
  calling = true
  const batch = waiting; waiting = new Map(); lastCall = Date.now()
  try {
    const r = await callOnce([...batch.keys()], 'live')
    if (r === 'retry') {
      const dropped = []
      for (const [id, n] of batch) {
        if (n + 1 >= MAX_TRIES) { dropped.push(id); continue }
        if (!waiting.has(id) && waiting.size < MAX_WAITING) waiting.set(id, n + 1)
      }
      if (dropped.length) {
        await log('live', dropped, 'gave_up')
        console.error(`[botlink] gave up waking the bot for ${dropped.length} conversation(s) after ${MAX_TRIES} tries (the sweep will look again). Check Settings → Grok Bot connection.`)
      }
    }
  } catch (e) { console.error('[botlink] wake failed:', e.message) }
  finally {
    calling = false
    if (waiting.size) schedule()
  }
}

// ---------------- 10-minute sweep (plain code, no AI) ----------------
// Customers still waiting (they spoke last, at least 2 min ago, not woken since), minus the "never" cases and
// "you replied in the last 15 min" → ONE call, or nothing.
async function sweepSince() {
  let s = await getSetting('bot_wake_sweep_since')
  if (!s) { s = new Date(now() - 15 * 60e3).toISOString(); await setSetting('bot_wake_sweep_since', s) } // first start: don't wake the old backlog
  return new Date(s)
}
export async function sweepCandidates() {
  const since = new Date(Math.max(now() - SWEEP_LOOKBACK_MS, (await sweepSince()).getTime()))
  const rows = await all(`
    SELECT l.id FROM leads l
     WHERE NOT l.is_demo AND l.last_in_at IS NOT NULL
       AND l.last_in_at > COALESCE(l.last_out_at, 'epoch') AND l.last_in_at > COALESCE(l.bot_woken_at, 'epoch')
       AND l.last_in_at <= $1 AND l.last_in_at > $2
       AND NOT (regexp_replace(regexp_replace(l.phone, '\\D', '', 'g'), '^0', '60') = ANY($3))
       AND NOT (lower(l.stage) = ANY($4))
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.lead_id = l.id AND m.direction = 'out' AND m.sent_by = 'human' AND m.created_at > $5)
     ORDER BY l.last_in_at, l.id LIMIT $6`,
    [new Date(now() - SWEEP_AGE_MS), since, [...SKIP_PHONES], SKIP_STAGES, new Date(now() - HUMAN_QUIET_MS), SWEEP_MAX])
  return rows.map((r) => r.id).filter((id) => !waiting.has(id))
}
export async function sweepOnce() {
  if (DISABLED || sweeping || calling) return { ran: false }
  sweeping = true
  try {
    const s = await getSettings(['bot_enabled', 'bot_wake_url', 'bot_wake_key'])
    if (!s.bot_enabled || !s.bot_wake_url || !s.bot_wake_key) return { ran: false }
    const ids = await sweepCandidates()
    if (!ids.length) return { ran: true, count: 0 }
    return { ran: true, count: ids.length, result: await callOnce(ids, 'sweep') } // no retry: the next sweep is the retry
  } catch (e) { console.error('[botlink] sweep failed:', e.message); return { ran: false } }
  finally { sweeping = false }
}
export function startWakeSweep() {
  if (!SWEEP_MS) console.log('[botlink] sweep is off (BOT_WAKE_SWEEP_MIN=0): "ok"/emoji/backlog/your recent reply no longer put off a wake')
  if (DISABLED || !SWEEP_MS || sweepTimer) return null
  sweepTimer = setInterval(() => { sweepOnce().catch(() => {}) }, SWEEP_MS)
  sweepTimer.unref?.()
  return sweepTimer
}

// "Test wake" button in Settings: one call right now, returns what the bot's webhook answered.
export async function testWake() {
  const s = await getSettings(['bot_wake_url', 'bot_wake_key'])
  if (!s.bot_wake_url || !s.bot_wake_key) throw new Error('Save the webhook URL and key first.')
  try {
    const r = await post(s.bot_wake_url, s.bot_wake_key, { event: 'crm_test', leadIds: [], count: 0, at: new Date().toISOString() })
    return { status: r.status, ok: r.status >= 200 && r.status < 300 } // a redirect is not OK
  } catch (e) { return { status: 0, ok: false, error: e.message } }
}

// Only for automated tests.
export function _resetWake() { clearTimeout(timer); clearInterval(sweepTimer); waiting = new Map(); timer = null; sweepTimer = null; lastCall = 0; calling = false; sweeping = false; callTimes = []; now = () => Date.now() }
export function _wakeNow(fn) { now = fn || (() => Date.now()) }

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
