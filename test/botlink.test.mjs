// Tests for server/botlink.js (Grok Bot connection). Uses a real Postgres, a fake WhatsApp and a fake webhook.
// Run:  DATABASE_URL=postgres://localhost/crm_test npm test      (use an EMPTY test database — it gets wiped)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'

if (!/test/i.test(process.env.DATABASE_URL || '')) { console.error('Set DATABASE_URL to a TEST database (name must contain "test").'); process.exit(1) }
process.env.BOT_WAKE_QUIET_MS = '50'
process.env.BOT_WAKE_MIN_GAP_MS = '0'

const db = await import('../server/db.js')
const B = await import('../server/botlink.js')
const { recordInbound } = await import('../server/leads.js')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let base, server, token, lead, lidLead, demoLead
let mode = 'ack2', sends = 0, connected = true, waSeq = 0
const fake = {
  isConnected: () => connected,
  sendToLead: async (id, text, by) => {
    sends++
    if (mode === 'boom') throw new Error('socket closed')
    if (mode === 'offline') throw new Error('WhatsApp is not connected.')
    const waId = 'BOT' + (++waSeq)
    await db.q("INSERT INTO messages(lead_id,direction,body,sent_by,wa_id) VALUES($1,'out',$2,$3,$4)", [id, text, by, waId])
    await db.q("UPDATE leads SET last_out_at=NOW(), unread=0, human_out_at=NOW() WHERE id=$1", [id])
    return waId
  },
  waitForAck: async () => (mode === 'ack2' ? 2 : mode === 'ack0' ? 0 : 1),
}
const call = async (path, { method = 'GET', tok = token, body } = {}) => {
  const headers = {}
  if (tok !== null) headers.Authorization = 'Bearer ' + tok
  if (body) headers['Content-Type'] = 'application/json'
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, json: await r.json().catch(() => null) }
}

before(async () => {
  await db.q('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  await db.migrate()
  const at = new Date()
  lead = (await recordInbound({ jid: '60100000555@s.whatsapp.net', phone: '+60100000555', name: 'Test A', text: 'Hi (test)', fromMe: false, waId: 'IN1', at })).leadId
  await recordInbound({ jid: '60100000555@s.whatsapp.net', phone: '+60100000555', name: 'Test A', text: 'Hello? (test)', fromMe: false, waId: 'IN2', at: new Date(+at + 1000) })
  lidLead = (await recordInbound({ jid: '987654321012345@lid', phone: null, name: 'Hidden', text: 'Hi (test)', fromMe: false, waId: 'IN3', at })).leadId
  demoLead = (await recordInbound({ jid: null, phone: '+60199000001', name: 'Demo', text: 'Hi (demo)', fromMe: false, waId: null, at, isDemo: true })).leadId
  const app = express(); app.use(express.json())
  B.mountBotApi(app, fake)
  app.use((req, res) => res.status(418).json({ fellThrough: true })) // = would hit the login check in index.js
  server = await new Promise((r) => { const s = app.listen(0, () => r(s)) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => { server?.close(); B._resetWake(); await db.pool.end() })

test('off by default: 503, even with a token', async () => {
  token = await B.newBotToken()
  assert.equal((await call('/api/bot/health')).status, 503)
  await db.setSetting('bot_enabled', true)
})

test('token: missing / wrong / old token → 401; right token → 200', async () => {
  assert.equal((await call('/api/bot/health', { tok: null })).status, 401)
  assert.equal((await call('/api/bot/health', { tok: 'f'.repeat(64) })).status, 401)
  assert.equal((await call('/api/bot/health', { tok: 'short' })).status, 401)
  const old = token; token = await B.newBotToken()
  assert.equal((await call('/api/bot/health', { tok: old })).status, 401, 'a new token replaces the old one')
  const r = await call('/api/bot/health')
  assert.deepEqual([r.status, r.json.whatsapp], [200, 'connected'])
  const stored = await db.getSetting('bot_token_hash')
  assert.notEqual(stored, token, 'only a fingerprint is stored')
})

test('only 5 actions: delete / broadcast / settings / read are not bot routes', async () => {
  for (const [m, p] of [['DELETE', `/api/bot/conversations/${lead}`], ['POST', '/api/bot/broadcasts'], ['PUT', '/api/bot/settings'], ['POST', `/api/bot/conversations/${lead}/read`]]) {
    assert.equal((await call(p, { method: m, body: {} })).json?.fellThrough, true, `${m} ${p}`)
  }
})

test('reading does not change unread', async () => {
  const before = (await db.one('SELECT unread FROM leads WHERE id=$1', [lead])).unread
  const r = await call(`/api/bot/conversations/${lead}/messages`)
  assert.deepEqual([r.status, r.json.messages.length], [200, 2])
  assert.equal((await db.one('SELECT unread FROM leads WHERE id=$1', [lead])).unread, before)
  assert.equal(before, 2)
  const c = await call('/api/bot/conversations?awaiting=1')
  assert.ok(c.json.conversations.some((x) => x.id === lead))
  assert.equal((await call('/api/bot/conversations/999999/messages')).status, 404)
  assert.equal((await call('/api/bot/conversations/abc/messages')).status, 404)
})

test('lookup: exact jid (incl. @lid) or exact phone only', async () => {
  assert.deepEqual((await call('/api/bot/lookup?jid=987654321012345@lid')).json.matches.map((x) => x.id), [lidLead])
  assert.deepEqual((await call('/api/bot/lookup?phone=%2B60100000555')).json.matches.map((x) => x.id), [lead])
  assert.equal((await call('/api/bot/lookup?phone=6010000055')).json.matches.length, 0, 'no partial match')
  assert.equal((await call('/api/bot/lookup?phone=987654321012345')).json.matches.length, 0, 'lid number is not a phone')
  assert.equal((await call('/api/bot/lookup')).status, 400)
})

test('send: one attempt, honest status', async () => {
  await db.q("INSERT INTO ai_drafts(lead_id, body) VALUES($1,'draft (test)')", [lead])
  mode = 'ack2'; sends = 0
  let r = await call(`/api/bot/conversations/${lead}/send`, { method: 'POST', body: { text: 'Hello (test)' } })
  assert.deepEqual([r.status, r.json.status, sends], [200, 'sent', 1])
  assert.equal((await db.one("SELECT COUNT(*)::int n FROM ai_drafts WHERE lead_id=$1 AND status='pending'", [lead])).n, 0, 'CRM AI drafts dropped')
  mode = 'ack1'; sends = 0
  r = await call(`/api/bot/conversations/${lead}/send`, { method: 'POST', body: { text: 'Hello (test)' } })
  assert.deepEqual([r.status, r.json.status, sends], [502, 'uncertain', 1], 'no confirmation → uncertain, not resent')
  mode = 'boom'; sends = 0
  r = await call(`/api/bot/conversations/${lead}/send`, { method: 'POST', body: { text: 'Hello (test)' } })
  assert.deepEqual([r.status, r.json.status, sends], [502, 'uncertain', 1])
  mode = 'ack2'; connected = false; sends = 0
  r = await call(`/api/bot/conversations/${lead}/send`, { method: 'POST', body: { text: 'Hello (test)' } })
  assert.deepEqual([r.status, r.json.status, sends], [503, 'not_sent', 0])
  connected = true
  assert.equal((await call(`/api/bot/conversations/${lead}/send`, { method: 'POST', body: { text: '  ' } })).status, 400)
  assert.equal((await call(`/api/bot/conversations/${lead}/send`, { method: 'POST', body: { text: 'x'.repeat(4001) } })).status, 400)
  assert.equal((await call('/api/bot/conversations/999999/send', { method: 'POST', body: { text: 'hi' } })).status, 404)
  mode = 'ack2'; sends = 0
  r = await call(`/api/bot/conversations/${lead}/send`, { method: 'POST', body: { text: 'Hello (test)' } })
  assert.deepEqual([r.status, sends], [429, 0], '3 per customer per minute, then 429 without sending')
})

test('send: never to someone who did not write first', async () => {
  const cold = (await db.one("INSERT INTO leads(phone, jid, name) VALUES('+60100000999','60100000999@s.whatsapp.net','Imported') RETURNING id")).id
  sends = 0
  const r = await call(`/api/bot/conversations/${cold}/send`, { method: 'POST', body: { text: 'Promo (test)' } })
  assert.deepEqual([r.status, r.json.status, sends], [403, 'rejected', 0])
})

test('send: WhatsApp error receipt → failed', async () => {
  const other = (await recordInbound({ jid: '60100000777@s.whatsapp.net', phone: '+60100000777', name: 'Test C', text: 'Hi (test)', fromMe: false, waId: 'IN9', at: new Date() })).leadId
  mode = 'ack0'
  const r = await call(`/api/bot/conversations/${other}/send`, { method: 'POST', body: { text: 'Hello (test)' } })
  assert.deepEqual([r.status, r.json.status], [502, 'failed'])
  mode = 'ack2'
})

test('wake: one call per burst, only lead ids, retry on 500, off = nothing', async () => {
  let posts = [], reply = 200
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://bot.example.test')) return realFetch(url, init)
    posts.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) })
    if (reply === 'throw') throw new Error('network down')
    return { status: reply }
  }
  try {
    await db.setSetting('bot_wake_url', 'https://bot.example.test/hook')
    await db.setSetting('bot_wake_key', 'test-key')
    B._resetWake()
    B.wakeBot(lead); B.wakeBot(lead); B.wakeBot(lidLead)
    assert.equal(posts.length, 0, 'waits for the customer to finish typing')
    await sleep(200)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].auth, 'Bearer test-key')
    assert.deepEqual(posts[0].body.leadIds.sort(), [lead, lidLead].sort())
    assert.ok(!JSON.stringify(posts[0].body).includes('Hello'), 'no message text')

    posts = []; reply = 500; B._resetWake(); B.wakeBot(lead)
    await sleep(150); reply = 200; await sleep(250)
    assert.ok(posts.length >= 2 && posts.at(-1).body.leadIds[0] === lead, '500 → retried')

    posts = []; reply = 'throw'; B._resetWake(); B.wakeBot(lead)
    await sleep(150); reply = 200; await sleep(250)
    assert.equal(posts.at(-1).body.leadIds[0], lead, 'network error → retried')

    posts = []; reply = 500; B._resetWake(); B.wakeBot(lead)
    await sleep(900)
    assert.equal(posts.length, 5, 'gives up after 5 tries')
    await sleep(300)
    assert.equal(posts.length, 5, 'no more calls after giving up')

    posts = []; reply = 401; B._resetWake(); B.wakeBot(lead)
    await sleep(400)
    assert.equal(posts.length, 1, '4xx → not retried')

    posts = []; reply = 200; await db.setSetting('bot_enabled', false); B._resetWake(); B.wakeBot(lead)
    await sleep(200)
    assert.equal(posts.length, 0, 'turned off → no call')
    await db.setSetting('bot_enabled', true)

    posts = []
    const t = await B.testWake()
    assert.deepEqual([t.ok, posts[0].body.event], [true, 'crm_test'])
  } finally { globalThis.fetch = realFetch; B._resetWake() }
})

test('waitForAck: receipt arriving early or later is caught; none → best seen', async () => {
  const W = await import('../server/whatsapp.js')
  W._noteAckForTest('EARLY', 2)
  assert.equal(await W.waitForAck('EARLY', 100), 2, 'receipt came before we started waiting')
  const p = W.waitForAck('LATER', 500); setTimeout(() => W._noteAckForTest('LATER', 3), 50)
  assert.equal(await p, 3)
  W._noteAckForTest('STUCK', 1)
  assert.equal(await W.waitForAck('STUCK', 100), 1, 'only one tick pending → 1 (caller reports uncertain)')
  assert.equal(await W.waitForAck('NEVER', 100), null)
  W._noteAckForTest('ERR', 1); W._noteAckForTest('ERR', 0)
  assert.equal(await W.waitForAck('ERR', 100), 0, 'error after pending is kept (reported as failed)')
})
