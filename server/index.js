// CRM Lite — web server and API.
// Read top to bottom: login → live events → Inbox → Leads → AI Agent → Broadcast → Settings → start.
import express from 'express'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrate, q, one, all, getSetting, getSettings, setSetting, DEFAULTS } from './db.js'
import { bus } from './bus.js'
import { wa, startWhatsApp, stopWhatsApp, logoutWhatsApp, setInboundHandler, hasSavedLogin } from './whatsapp.js'
import { recordInbound, sendToLead } from './leads.js'
import { onLeadMessage, writeMessage, followupTick } from './agent.js'
import { PROVIDERS, chat } from './ai.js'
import { matchLeads, createBroadcast, broadcastTick } from './broadcast.js'
import { seedDemo, clearDemo, hasDemo } from './demo.js'
import { mountBotApi, wakeBot, testWake, newBotToken, startWakeSweep } from './botlink.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
app.set('trust proxy', 1) // Railway sits behind a proxy
app.use(express.json({ limit: '1mb' }))
app.use((req, res, next) => { req.body ??= {}; next() })

// Wrap async routes so errors become { error } instead of crashing.
const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(req.method, req.path, e.message)
  res.status(e.status || 400).json({ error: e.message })
})
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status })

// ---------------- Login (one admin account) ----------------
// The password is the ADMIN_PASSWORD variable on Railway. To change it, change the variable.
// (No "first visitor sets the password" screen: a stranger could get there before you.)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''
if (ADMIN_PASSWORD.length < 8) {
  console.error('ADMIN_PASSWORD is missing or shorter than 8 characters. On Railway: app service → Variables → add ADMIN_PASSWORD.')
  process.exit(1)
}
const sha = (x) => crypto.createHash('sha256').update(x).digest()
const checkPw = (pw) => crypto.timingSafeEqual(sha(String(pw)), sha(ADMIN_PASSWORD))
async function secret() {
  let s = await getSetting('session_secret')
  if (!s) { s = crypto.randomBytes(32).toString('hex'); await setSetting('session_secret', s) }
  return s + ADMIN_PASSWORD // changing the password logs everyone out
}
async function makeToken() {
  const exp = Date.now() + 30 * 864e5
  const sig = crypto.createHmac('sha256', await secret()).update(String(exp)).digest('hex')
  return `${exp}.${sig}`
}
async function validToken(t) {
  const [exp, sig] = String(t || '').split('.')
  if (!exp || !sig || Number(exp) < Date.now()) return false
  const good = crypto.createHmac('sha256', await secret()).update(exp).digest('hex')
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))
}
const cookieOf = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')))
function setCookie(req, res, value, maxAge) {
  res.setHeader('Set-Cookie', `crm=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`)
}

const tries = new Map() // simple brute-force protection
app.get('/api/me', h(async (req, res) => {
  await one('SELECT 1') // also used by Railway as a health check
  res.json({ authed: await validToken(cookieOf(req).crm) })
}))
app.post('/api/login', h(async (req, res) => {
  const ip = req.ip
  const t = tries.get(ip) || { n: 0, at: Date.now() }
  if (Date.now() - t.at > 15 * 60e3) { t.n = 0; t.at = Date.now() }
  if (t.n >= 10) throw fail('Too many tries. Wait 15 minutes.', 429)
  if (!checkPw(req.body.password || '')) { t.n++; tries.set(ip, t); throw fail('Wrong password.', 401) }
  tries.delete(ip)
  setCookie(req, res, await makeToken(), 30 * 86400)
  res.json({ ok: true })
}))
app.post('/api/logout', (req, res) => { setCookie(req, res, '', 0); res.json({ ok: true }) })

// Grok Bot API (/api/bot/...): uses its own token instead of the login. See server/botlink.js.
mountBotApi(app)

// Everything below needs login.
app.use('/api', (req, res, next) => {
  validToken(cookieOf(req).crm).then((ok) => ok ? next() : res.status(401).json({ error: 'Please log in.' }), next)
})

// ---------------- Live updates (Server-Sent Events) ----------------
app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`)
  const ping = setInterval(() => res.write(': ping\n\n'), 25000)
  bus.on('event', send)
  req.on('close', () => { clearInterval(ping); bus.off('event', send) })
})

// Shared lists for dropdowns and filters.
app.get('/api/meta', h(async (req, res) => {
  const s = await getSettings(['stages', 'areas', 'business_name'])
  res.json({
    ...s,
    tags: (await all('SELECT DISTINCT unnest(tags) AS t FROM leads ORDER BY 1')).map((r) => r.t),
    products: await all('SELECT id, name, price::float FROM products ORDER BY id'),
    broadcasts: await all('SELECT id, name, created_at FROM broadcasts ORDER BY id DESC'),
    demo: await hasDemo(),
    wa: { status: wa.status, phone: wa.phone },
  })
}))

// Lead value = sum of prices of the products they're interested in.
const LEAD_SELECT = `
  SELECT l.*,
    COALESCE((SELECT SUM(p.price) FROM lead_products lp JOIN products p ON p.id=lp.product_id WHERE lp.lead_id=l.id),0)::float AS value,
    COALESCE((SELECT json_agg(json_build_object('id',p.id,'name',p.name,'price',p.price::float,'auto',lp.auto) ORDER BY p.id)
              FROM lead_products lp JOIN products p ON p.id=lp.product_id WHERE lp.lead_id=l.id),'[]') AS products,
    (SELECT body FROM messages m WHERE m.lead_id=l.id ORDER BY created_at DESC LIMIT 1) AS last_body,
    (SELECT direction FROM messages m WHERE m.lead_id=l.id ORDER BY created_at DESC LIMIT 1) AS last_dir,
    EXISTS (SELECT 1 FROM ai_drafts d WHERE d.lead_id=l.id AND d.status='pending') AS has_draft
  FROM leads l`

// ---------------- Inbox ----------------
app.get('/api/conversations', h(async (req, res) => {
  const where = ['l.last_message_at IS NOT NULL'], p = []
  if (req.query.q) { p.push(`%${req.query.q}%`); where.push(`(l.name ILIKE $${p.length} OR l.phone ILIKE $${p.length})`) }
  if (req.query.stage) { p.push(req.query.stage); where.push(`l.stage = $${p.length}`) }
  if (req.query.awaiting === '1') where.push('l.last_in_at IS NOT NULL AND (l.last_out_at IS NULL OR l.last_in_at > l.last_out_at)')
  res.json(await all(`${LEAD_SELECT} WHERE ${where.join(' AND ')} ORDER BY l.last_message_at DESC LIMIT 200`, p))
}))

app.get('/api/leads/:id', h(async (req, res) => {
  const lead = await one(`${LEAD_SELECT} WHERE l.id=$1`, [req.params.id])
  if (!lead) throw fail('Lead not found', 404)
  lead.ad = lead.ad_id ? await one('SELECT a.*, p.name AS product_name FROM ads a LEFT JOIN products p ON p.id=a.product_id WHERE a.id=$1', [lead.ad_id]) : null
  lead.messages = await all('SELECT id, direction, body, sent_by, created_at FROM messages WHERE lead_id=$1 ORDER BY created_at, id', [req.params.id])
  lead.draft = await one("SELECT * FROM ai_drafts WHERE lead_id=$1 AND status='pending' ORDER BY id DESC LIMIT 1", [req.params.id])
  res.json(lead)
}))
// Profile timeline: every message, AI draft, broadcast and stage change in one list.
app.get('/api/leads/:id/timeline', h(async (req, res) => {
  const id = req.params.id
  const items = await all(`
    SELECT 'message' AS type, m.created_at AS at, m.direction, m.sent_by, m.body, NULL AS detail FROM messages m WHERE m.lead_id=$1
    UNION ALL
    SELECT 'draft', COALESCE(d.decided_at, d.created_at), NULL, d.kind, d.body, d.status FROM ai_drafts d WHERE d.lead_id=$1 AND d.status <> 'sent'
    UNION ALL
    SELECT 'event', e.created_at, NULL, e.kind, NULL, e.detail FROM lead_events e WHERE e.lead_id=$1
    UNION ALL
    SELECT 'broadcast', r.sent_at, NULL, r.status, b.name, NULL FROM broadcast_recipients r JOIN broadcasts b ON b.id=r.broadcast_id
      WHERE r.lead_id=$1 AND r.sent_at IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM messages m WHERE m.lead_id=r.lead_id AND m.sent_by='broadcast' AND ABS(EXTRACT(EPOCH FROM m.created_at - r.sent_at)) < 5)
    ORDER BY at DESC`, [id])
  const stats = await one(`SELECT
    (SELECT COUNT(*) FROM messages WHERE lead_id=$1)::int AS messages,
    (SELECT COUNT(*) FROM messages WHERE lead_id=$1 AND direction='in')::int AS from_lead,
    (SELECT COUNT(*) FROM messages WHERE lead_id=$1 AND sent_by IN ('ai','followup'))::int AS by_ai,
    (SELECT COUNT(*) FROM broadcast_recipients WHERE lead_id=$1 AND status='sent')::int AS broadcasts`, [id])
  res.json({ items, stats })
}))
app.post('/api/leads/:id/read', h(async (req, res) => {
  await q('UPDATE leads SET unread=0 WHERE id=$1', [req.params.id]); res.json({ ok: true })
}))
app.post('/api/leads/:id/send', h(async (req, res) => {
  const text = String(req.body.text || '').trim()
  if (!text) throw fail('Message is empty.')
  await sendToLead(Number(req.params.id), text, 'human')
  await q("UPDATE ai_drafts SET status='ignored', decided_at=NOW() WHERE lead_id=$1 AND status='pending'", [req.params.id])
  res.json({ ok: true })
}))
app.post('/api/leads/:id/ai-write', h(async (req, res) => {
  res.json(await writeMessage(Number(req.params.id), req.body.kind === 'followup' ? 'followup' : 'reply'))
}))
app.patch('/api/leads/:id', h(async (req, res) => {
  const allowed = ['name', 'stage', 'area', 'tags', 'notes']
  if ('stage' in req.body) {
    const before = await one('SELECT stage, is_demo FROM leads WHERE id=$1', [req.params.id])
    if (before && before.stage !== req.body.stage) {
      await q('INSERT INTO lead_events(lead_id, kind, detail, is_demo) VALUES($1,$2,$3,$4)',
        [req.params.id, 'stage', `${before.stage} → ${req.body.stage}`, before.is_demo])
    }
  }
  for (const k of allowed) {
    if (k in req.body) await q(`UPDATE leads SET ${k}=$2 WHERE id=$1`, [req.params.id, k === 'tags' ? (req.body.tags || []).map(String).filter(Boolean) : String(req.body[k] ?? '')])
  }
  bus.emit('event', { type: 'lead', leadId: Number(req.params.id) })
  res.json({ ok: true })
}))
app.put('/api/leads/:id/products', h(async (req, res) => {
  const ids = (req.body.product_ids || []).map(Number)
  await q('DELETE FROM lead_products WHERE lead_id=$1 AND NOT (product_id = ANY($2))', [req.params.id, ids])
  for (const pid of ids) await q('INSERT INTO lead_products(lead_id, product_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.id, pid])
  res.json({ ok: true })
}))

// ---------------- Leads ----------------
app.get('/api/leads', h(async (req, res) => {
  const where = ['TRUE'], p = []
  const add = (sql, v) => { p.push(v); where.push(sql.replaceAll('$?', '$' + p.length)) }
  if (req.query.q) add('(l.name ILIKE $? OR l.phone ILIKE $?)', `%${req.query.q}%`)
  if (req.query.stage) add('l.stage = $?', req.query.stage)
  if (req.query.area) add('l.area = $?', req.query.area)
  if (req.query.product) add('EXISTS (SELECT 1 FROM lead_products lp WHERE lp.lead_id=l.id AND lp.product_id=$?)', Number(req.query.product))
  if (req.query.days) add("l.created_at > NOW() - ($? || ' days')::interval", String(Number(req.query.days)))
  const rows = await all(`${LEAD_SELECT} WHERE ${where.join(' AND ')} ORDER BY l.last_message_at DESC NULLS LAST, l.id DESC LIMIT 1000`, p)
  res.json(rows)
}))
app.post('/api/leads', h(async (req, res) => {
  const phone = '+' + String(req.body.phone || '').replace(/[^0-9]/g, '')
  if (phone.length < 9) throw fail('Enter a phone number with country code, e.g. 60123456789')
  const r = await one('INSERT INTO leads(phone, name, area) VALUES($1,$2,$3) ON CONFLICT(phone) DO NOTHING RETURNING id', [phone, String(req.body.name || ''), String(req.body.area || '')])
  if (!r) throw fail('This phone number is already a lead.')
  res.json(r)
}))
app.delete('/api/leads/:id', h(async (req, res) => {
  await q('DELETE FROM leads WHERE id=$1', [req.params.id]); res.json({ ok: true })
}))

// ---------------- AI Agent ----------------
app.get('/api/ai/stats', h(async (req, res) => {
  const r = await one(`SELECT
    (SELECT COUNT(*) FROM ai_drafts WHERE status='pending')::int AS pending,
    (SELECT COUNT(*) FROM ai_drafts WHERE created_at > NOW()-INTERVAL '7 days')::int AS drafts7,
    (SELECT COUNT(*) FROM ai_drafts WHERE status='sent' AND created_at > NOW()-INTERVAL '7 days')::int AS sent7,
    (SELECT COUNT(*) FROM ai_drafts WHERE status='ignored' AND created_at > NOW()-INTERVAL '7 days')::int AS ignored7,
    (SELECT COUNT(*) FROM messages WHERE sent_by='followup' AND created_at > NOW()-INTERVAL '7 days')::int AS followups7,
    (SELECT COALESCE(SUM(tokens),0) FROM ai_drafts WHERE created_at > NOW()-INTERVAL '7 days')::int AS tokens7`)
  res.json(r)
}))
app.get('/api/drafts', h(async (req, res) => {
  const status = ['pending', 'sent', 'ignored'].includes(req.query.status) ? req.query.status : 'pending'
  res.json(await all(`SELECT d.*, l.name, l.phone, l.stage,
      (SELECT body FROM messages m WHERE m.lead_id=l.id AND m.direction='in' ORDER BY created_at DESC LIMIT 1) AS last_in
    FROM ai_drafts d JOIN leads l ON l.id=d.lead_id WHERE d.status=$1 ORDER BY d.id DESC LIMIT 200`, [status]))
}))
app.post('/api/drafts/:id/send', h(async (req, res) => {
  const d = await one("SELECT * FROM ai_drafts WHERE id=$1 AND status='pending'", [req.params.id])
  if (!d) throw fail('Draft already handled.')
  const body = String(req.body.body ?? d.body).trim()
  await sendToLead(d.lead_id, body, d.kind === 'followup' ? 'followup' : 'ai')
  await q("UPDATE ai_drafts SET status='sent', body=$2, decided_at=NOW() WHERE id=$1", [d.id, body])
  res.json({ ok: true })
}))
app.post('/api/drafts/:id/ignore', h(async (req, res) => {
  await q("UPDATE ai_drafts SET status='ignored', decided_at=NOW() WHERE id=$1", [req.params.id]); res.json({ ok: true })
}))
app.post('/api/ai/test', h(async (req, res) => {
  const r = await chat({ system: 'Reply with exactly: OK, I am connected.', messages: [{ role: 'user', content: 'Test' }] })
  res.json({ ok: true, reply: r.text })
}))

// ---------------- Broadcast ----------------
app.get('/api/broadcasts', h(async (req, res) => {
  res.json(await all(`SELECT b.*,
      (SELECT COUNT(*) FROM broadcast_recipients r WHERE r.broadcast_id=b.id)::int AS total,
      (SELECT COUNT(*) FROM broadcast_recipients r WHERE r.broadcast_id=b.id AND r.status='sent')::int AS sent,
      (SELECT COUNT(*) FROM broadcast_recipients r WHERE r.broadcast_id=b.id AND r.status='failed')::int AS failed,
      (SELECT COUNT(*) FROM broadcast_recipients r JOIN leads l ON l.id=r.lead_id
         WHERE r.broadcast_id=b.id AND r.status='sent' AND l.last_in_at > r.sent_at)::int AS replied
    FROM broadcasts b ORDER BY b.id DESC`))
}))
app.post('/api/broadcasts/preview', h(async (req, res) => {
  const leads = await matchLeads(req.body.filters || {})
  res.json({ count: leads.length, sample: leads.slice(0, 8) })
}))
app.post('/api/broadcasts', h(async (req, res) => {
  if (!String(req.body.body || '').trim()) throw fail('Write a message first.')
  res.json(await createBroadcast(req.body))
}))
app.post('/api/broadcasts/:id/:action', h(async (req, res) => {
  if (!['pause', 'resume'].includes(req.params.action)) throw fail('Unknown action', 404)
  await q("UPDATE broadcasts SET status=$2 WHERE id=$1 AND status<>'done'", [req.params.id, req.params.action === 'pause' ? 'paused' : 'sending'])
  res.json({ ok: true })
}))

// ---------------- Settings ----------------
const EDITABLE = ['ai_enabled', 'ai_mode', 'ai_provider', 'ai_model', 'ai_wait_sec', 'ai_human_pause_h', 'ai_daily_cap',
  'business_name', 'ai_persona', 'knowledge_base', 'followup_enabled', 'followup_mode', 'followup_days', 'send_hours',
  'timezone', 'stages', 'areas']
app.get('/api/settings', h(async (req, res) => {
  const s = await getSettings([...EDITABLE, 'ai_keys', 'bot_enabled', 'bot_wake_url', 'bot_wake_key', 'bot_token_hash'])
  // Grok Bot connection: never send the secret key or token back, only whether one is saved.
  s.bot_wake_key = s.bot_wake_key ? '••••' + String(s.bot_wake_key).slice(-4) : ''
  s.bot_token_set = !!s.bot_token_hash; delete s.bot_token_hash
  // Never send full API keys to the browser: only whether one is saved + last 4 characters.
  s.ai_keys = Object.fromEntries(Object.entries(s.ai_keys || {}).filter(([, v]) => v).map(([k, v]) => [k, '••••' + String(v).slice(-4)]))
  s.providers = Object.fromEntries(Object.entries(PROVIDERS).map(([k, p]) => [k, { label: p.label, defaultModel: p.defaultModel, keyHint: p.keyHint }]))
  res.json(s)
}))
app.put('/api/settings', h(async (req, res) => {
  for (const k of EDITABLE) {
    if (!(k in req.body)) continue
    let v = req.body[k]
    if (typeof DEFAULTS[k] === 'number') {
      if (v === '' || v === null || !Number.isFinite(Number(v)) || Number(v) < 0) throw fail(`${k}: enter a number`)
      v = Number(v)
    }
    if (typeof DEFAULTS[k] === 'boolean') v = !!v
    if (k === 'timezone') {
      try { new Intl.DateTimeFormat('en', { timeZone: v }) } catch { throw fail('Time zone not recognised. Use a name like Asia/Kuala_Lumpur or Asia/Singapore.') }
    }
    if (k === 'send_hours' && !(Array.isArray(v) && v[0] >= 0 && v[1] <= 24 && v[0] < v[1])) throw fail('Send hours: start must be before end, between 0 and 24.')
    if (k === 'followup_days' && !(Array.isArray(v) && v.length && v.every((d) => d > 0))) throw fail('Follow-up days: enter numbers like 2, 5, 10')
    if ((k === 'stages' || k === 'areas') && !(Array.isArray(v) && v.length)) throw fail(`${k}: enter at least one`)
    await setSetting(k, v)
  }
  // Grok Bot connection
  if ('bot_enabled' in req.body) await setSetting('bot_enabled', !!req.body.bot_enabled)
  if ('bot_wake_url' in req.body) {
    const u = String(req.body.bot_wake_url || '').trim()
    if (u && !/^https:\/\/[^\s]+$/.test(u)) throw fail('Webhook URL must start with https://')
    await setSetting('bot_wake_url', u)
  }
  if (req.body.bot_wake_key) await setSetting('bot_wake_key', String(req.body.bot_wake_key).trim())
  if (req.body.ai_key && req.body.ai_key_provider in PROVIDERS) {
    const keys = await getSetting('ai_keys')
    await setSetting('ai_keys', { ...keys, [req.body.ai_key_provider]: String(req.body.ai_key).trim() })
  }
  res.json({ ok: true })
}))

app.get('/api/products', h(async (req, res) => {
  res.json(await all(`SELECT p.id, p.name, p.price::float,
    (SELECT COUNT(*) FROM lead_products lp WHERE lp.product_id=p.id)::int AS leads FROM products p ORDER BY p.id`))
}))
app.post('/api/products', h(async (req, res) => {
  if (!String(req.body.name || '').trim()) throw fail('Product name is required.')
  res.json(await one('INSERT INTO products(name, price) VALUES($1,$2) RETURNING id', [req.body.name.trim(), Number(req.body.price) || 0]))
}))
app.put('/api/products/:id', h(async (req, res) => {
  await q('UPDATE products SET name=$2, price=$3 WHERE id=$1', [req.params.id, String(req.body.name || '').trim(), Number(req.body.price) || 0])
  res.json({ ok: true })
}))
app.delete('/api/products/:id', h(async (req, res) => {
  await q('DELETE FROM products WHERE id=$1', [req.params.id]); res.json({ ok: true })
}))
app.get('/api/ads', h(async (req, res) => {
  res.json(await all(`SELECT a.*, (SELECT COUNT(*) FROM leads l WHERE l.ad_id=a.id)::int AS leads FROM ads a ORDER BY a.id DESC`))
}))
app.put('/api/ads/:id', h(async (req, res) => {
  const pid = req.body.product_id ? Number(req.body.product_id) : null
  await q('UPDATE ads SET product_id=$2 WHERE id=$1', [req.params.id, pid])
  // Leads from this ad who have no product yet get it now.
  if (pid) await q(`INSERT INTO lead_products(lead_id, product_id, auto)
    SELECT l.id, $2, TRUE FROM leads l WHERE l.ad_id=$1 AND NOT EXISTS (SELECT 1 FROM lead_products lp WHERE lp.lead_id=l.id)
    ON CONFLICT DO NOTHING`, [req.params.id, pid])
  res.json({ ok: true })
}))

// Grok Bot connection: make a new token (shown ONCE — the old one stops working), and test the wake webhook.
app.post('/api/settings/bot/token', h(async (req, res) => res.json({ token: await newBotToken() })))
app.post('/api/settings/bot/test-wake', h(async (req, res) => res.json(await testWake())))

// WhatsApp
app.get('/api/wa', (req, res) => res.json({ status: wa.status, qr: wa.qr, phone: wa.phone, error: wa.error }))
app.post('/api/wa/connect', h(async (req, res) => { await startWhatsApp(); res.json({ ok: true }) }))
app.post('/api/wa/logout', h(async (req, res) => { await logoutWhatsApp(); res.json({ ok: true }) }))

// Demo data
app.post('/api/demo/clear', h(async (req, res) => { await clearDemo(); res.json({ ok: true }) }))
// Pretend a new customer clicked a Facebook ad and sent a WhatsApp message. Great for testing the AI Agent.
app.post('/api/demo/simulate', h(async (req, res) => {
  const ad = await one('SELECT * FROM ads ORDER BY RANDOM() LIMIT 1')
  const n = (await one('SELECT COUNT(*)::int AS n FROM leads WHERE is_demo'))?.n || 0
  const r = await recordInbound({
    jid: null, phone: `+60199${String(Date.now()).slice(-6)}`, name: `Test Customer ${n + 1}`,
    text: String(req.body.text || 'Hi, I saw your ad. Can I know more?'), fromMe: false, waId: null, at: new Date(),
    ad: ad ? { sourceId: ad.ad_id, title: ad.name } : null, isDemo: true,
  })
  await onLeadMessage(r.leadId)
  res.json(r)
}))

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }))

// ---------------- Pages ----------------
app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }))
app.get('/{*any}', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')))

// ---------------- Start ----------------
const PORT = process.env.PORT || 3000
await migrate()
if (process.env.SEED_DEMO !== '0') await seedDemo()
setInboundHandler(async (m) => {
  const r = await recordInbound(m)
  if (r && !r.fromMe) {
    wakeBot(r.leadId, { text: m.text, at: m.at }) // tell your Grok Bot (if connected in Settings); never blocks. Text is only checked here, never sent
    await onLeadMessage(r.leadId)
  }
})
if (await hasSavedLogin()) startWhatsApp().catch((e) => console.error('[whatsapp]', e.message))
const timers = [
  setInterval(() => broadcastTick().catch((e) => console.error('[broadcast]', e.message)), 5000),
  setInterval(() => followupTick().catch((e) => console.error('[followup]', e.message)), 10 * 60e3),
  startWakeSweep(), // every 10 min: one wake for customers still waiting (BOT_WAKE_DISABLED=1 / BOT_WAKE_SWEEP_MIN=0 = off)
].filter(Boolean)
const server = app.listen(PORT, () => console.log(`CRM Lite running on http://localhost:${PORT}`))

// Railway stops the old copy when a new deploy starts. Disconnect cleanly so the
// two copies don't fight over the same WhatsApp login or send a broadcast twice.
async function shutdown(sig) {
  console.log(`[${sig}] shutting down…`)
  timers.forEach(clearInterval)
  server.close()
  await stopWhatsApp()
  setTimeout(() => process.exit(0), 1500)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
