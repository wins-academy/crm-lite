// Tests for server/botlink.js (Grok Bot connection). Uses a real Postgres, a fake WhatsApp and a fake webhook.
// Run:  DATABASE_URL=postgres://localhost/crm_test npm test      (use an EMPTY test database — it gets wiped)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'

if (!/test/i.test(process.env.DATABASE_URL || '')) { console.error('Set DATABASE_URL to a TEST database (name must contain "test").'); process.exit(1) }
process.env.BOT_WAKE_QUIET_MS = '50'
process.env.BOT_WAKE_MIN_GAP_MS = '0'
process.env.BOT_WAKE_MAX_PER_HOUR = '50'
process.env.BOT_WAKE_SKIP_PHONES = '60100000111,0100000112' // fake numbers
process.env.BOT_WAKE_SKIP_STAGES = 'Won'                     // default is empty; set here to test it
process.env.BOT_WAKE_SWEEP_MAX = '3'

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
    await db.q('DELETE FROM bot_wake_log')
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
    assert.equal((await db.one("SELECT COUNT(*)::int AS n FROM bot_wake_log WHERE result='gave_up'")).n, 1, 'giving up is logged')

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

// ---------- Batch A+B (2026-11-27): cap, noise gate, skip list, 15-min rule, sweep, kill switch. Fake numbers only. ----------
const hook = () => {
  const st = { posts: [], reply: 200 }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://bot.example.test')) return realFetch(url, init)
    st.posts.push({ body: JSON.parse(init.body), redirect: init.redirect })
    if (st.reply === 'throw') throw new Error('network down')
    return { status: st.reply }
  }
  st.restore = () => { globalThis.fetch = realFetch }
  return st
}
let pn = 300
const newLead = async ({ phone, stage, minsAgo = 5, text = 'Hi (test)' } = {}) => {
  const p = phone || '+60100000' + (++pn)
  const id = (await recordInbound({ jid: p.slice(1) + '@s.whatsapp.net', phone: p, name: 'Test', text, fromMe: false, waId: 'W' + p + Math.random(), at: new Date(Date.now() - minsAgo * 60e3) })).leadId
  if (stage) await db.q('UPDATE leads SET stage=$2 WHERE id=$1', [id, stage])
  return id
}
const clean = async () => { B._resetWake(); await db.q('DELETE FROM bot_wake_log'); await db.q("DELETE FROM settings WHERE key='bot_wake_sweep_since'") }

test('wake gate: noise / backlog / you replied in 15 min → not now; real messages → wake', async () => {
  const h = hook()
  try {
    await clean()
    for (const text of ['ok', 'OK!!', 'Thanks 🙏', 'tq', '谢谢!', '好的', '👍', '😀😀', '[sticker]', '[photo]', '[video]', 'Auto-reply: I am currently away (test)', '[自动回复] (test)']) {
      const id = await newLead({ minsAgo: 0 })
      assert.equal(await B.wakeBot(id, { text, at: new Date() }), false, `noise "${text}"`)
    }
    for (const text of ['How much is it?', 'ok, what time?', '1', '[voice message]', '[document]', 'thanks, but can I change the date?']) {
      const id = await newLead({ minsAgo: 0 })
      assert.equal(await B.wakeBot(id, { text, at: new Date() }), true, `real "${text}"`)
      B._resetWake()
    }
    assert.equal(B.isNoise('1'), '', 'a digit is not an emoji')
    const old = await newLead({ minsAgo: 11 })
    assert.equal(await B.wakeBot(old, { text: 'Hi (test)', at: new Date(Date.now() - 11 * 60e3) }), false, 'backlog 11 min old → not now')
    const nine = await newLead({ minsAgo: 9 })
    assert.equal(await B.wakeBot(nine, { text: 'Hi (test)', at: new Date(Date.now() - 9 * 60e3) }), true, '9 min old → wake')
    B._resetWake()
    const typed = await newLead({ minsAgo: 0 })
    await db.q("INSERT INTO messages(lead_id,direction,body,sent_by,created_at) VALUES($1,'out','(test)','human',NOW() - interval '5 minutes')", [typed])
    assert.equal(await B.wakeBot(typed, { text: 'And the price? (test)', at: new Date() }), false, 'you typed 5 min ago → not now')
    const botSent = await newLead({ minsAgo: 0 })
    await db.q("INSERT INTO messages(lead_id,direction,body,sent_by,created_at) VALUES($1,'out','(test)','bot',NOW() - interval '5 minutes')", [botSent])
    await db.q('UPDATE leads SET human_out_at=NOW() WHERE id=$1', [botSent])
    assert.equal(await B.wakeBot(botSent, { text: 'And the price? (test)', at: new Date() }), true, 'the bot replied 5 min ago → still wake (bot is not a person)')
    B._resetWake()
    const typedOld = await newLead({ minsAgo: 0 })
    await db.q("INSERT INTO messages(lead_id,direction,body,sent_by,created_at) VALUES($1,'out','(test)','human',NOW() - interval '16 minutes')", [typedOld])
    assert.equal(await B.wakeBot(typedOld, { text: 'Hello? (test)', at: new Date() }), true, 'you typed 16 min ago → wake')
    B._resetWake()
    assert.equal(await B.wakeBot(await newLead({ phone: '+60100000111' }), { text: 'Hi (test)', at: new Date() }), false, 'skip list (fake number)')
    assert.equal(await B.wakeBot(await newLead({ phone: '+60100000112' }), { text: 'Hi (test)', at: new Date() }), false, 'skip list written with leading 0')
    assert.equal(await B.wakeBot(await newLead({ stage: 'Won' }), { text: 'Hi (test)', at: new Date() }), false, 'BOT_WAKE_SKIP_STAGES=Won (test setting)')
    assert.equal(await B.wakeBot(demoLead, { text: 'Hi (demo)', at: new Date() }), false, 'demo lead never wakes')
    const burst = await newLead({ minsAgo: 0 })
    await B.wakeBot(burst, { text: 'ok', at: new Date() }); await B.wakeBot(burst, { text: 'what time? (test)', at: new Date() })
    await sleep(200)
    assert.equal(h.posts.length, 1, '"ok" then a real question in the same burst → one call')
    assert.equal(h.posts[0].redirect, 'manual')
  } finally { h.restore(); B._resetWake() }
})

test('wake: redirect not followed or retried, 429 retried, hourly cap, log has no text or phone', async () => {
  const h = hook()
  try {
    await clean(); h.reply = 301
    await B.wakeBot(await newLead({ minsAgo: 0 })); await sleep(300)
    assert.equal(h.posts.length, 1, '3xx = refused, not followed, not retried (used to count as success)')
    assert.equal((await db.one("SELECT result FROM bot_wake_log ORDER BY id DESC LIMIT 1")).result, 'refused_301')
    await clean(); h.posts = []; h.reply = 429
    await B.wakeBot(await newLead({ minsAgo: 0 })); await sleep(80); h.reply = 200; await sleep(250)
    assert.deepEqual((await db.all('SELECT result FROM bot_wake_log ORDER BY id')).map((r) => r.result), ['retry_429', 'ok'])
    const logText = JSON.stringify(await db.all('SELECT * FROM bot_wake_log'))
    assert.ok(!logText.includes('60100000') && !logText.includes('test)'), 'log: ids and results only')
    await clean(); h.posts = []
    await db.q("INSERT INTO bot_wake_log(source, lead_ids, result, at) SELECT 'live', '{}', 'ok', NOW() - interval '10 minutes' FROM generate_series(1, 50)")
    await B.wakeBot(await newLead({ minsAgo: 0 })); await sleep(200)
    assert.equal(h.posts.length, 0, '50 calls in the last hour (cap 50) → no call, even after a restart (counted in the database)')
    await db.q("UPDATE bot_wake_log SET at = at - interval '1 hour' WHERE result <> 'skipped_cap'")
    await B.wakeBot(await newLead({ minsAgo: 0 })); await sleep(200)
    assert.equal(h.posts.length, 1, 'an hour later → calls again')
  } finally { h.restore(); B._resetWake() }
})

test('sweep: one call for customers still waiting; skips handled / fresh / replied / skip list / demo; first start skips old backlog', async () => {
  const h = hook()
  try {
    await clean()
    await db.q("UPDATE leads SET last_out_at = NOW(), bot_woken_at = NOW()") // everything from earlier tests is answered
    const first = await B.sweepOnce()
    assert.deepEqual([first.count, h.posts.length], [0, 0])
    const since = new Date(await db.getSetting('bot_wake_sweep_since')).getTime()
    assert.ok(Math.abs(since - (Date.now() - 15 * 60e3)) < 5000, 'first start: since = now − 15 min')
    const old = await newLead({ minsAgo: 30 })            // before "since" → not woken
    const a = await newLead({ minsAgo: 5 })               // waiting → woken
    await newLead({ minsAgo: 1 })                         // too fresh (< 2 min)
    await newLead({ minsAgo: 5, phone: '+60100000111' })  // skip list
    await newLead({ minsAgo: 5, stage: 'Won' })           // skipped stage
    const replied = await newLead({ minsAgo: 5 }); await db.q('UPDATE leads SET last_out_at=NOW() WHERE id=$1', [replied])
    const typed = await newLead({ minsAgo: 5 })
    await db.q("INSERT INTO messages(lead_id,direction,body,sent_by,created_at) VALUES($1,'out','(test)','human',NOW() - interval '6 minutes')", [typed])
    let r = await B.sweepOnce()
    assert.deepEqual([r.count, h.posts.length, h.posts[0]?.body.leadIds, h.posts[0]?.body.reason], [1, 1, [a], 'sweep'])
    assert.ok(!h.posts[0].body.leadIds.includes(old))
    r = await B.sweepOnce()
    assert.equal(r.count, 0, 'woken once → not again for the same message')
    await recordInbound({ jid: null, phone: (await db.one('SELECT phone FROM leads WHERE id=$1', [a])).phone, name: '', text: 'Hello? (test)', fromMe: false, waId: 'SW2', at: new Date(Date.now() - 3 * 60e3) })
    r = await B.sweepOnce()
    assert.deepEqual([r.count, h.posts.at(-1).body.leadIds], [1, [a]], 'new message → woken again')
    await db.q("UPDATE leads SET last_out_at = NOW(), bot_woken_at = NOW()")
    for (let i = 0; i < 5; i++) await newLead({ minsAgo: 6 + i })
    r = await B.sweepOnce()
    assert.equal(r.count, 3, 'at most BOT_WAKE_SWEEP_MAX=3 in one call')
    h.reply = 500
    r = await B.sweepOnce(); await sleep(150)
    assert.deepEqual([r.result, h.posts.length], ['retry', 4], 'sweep failure → not retried right away (next sweep is the retry)')
    h.reply = 200
    r = await B.sweepOnce()
    assert.equal(r.count, 2)
    await db.setSetting('bot_enabled', false)
    await newLead({ minsAgo: 5 })
    r = await B.sweepOnce()
    assert.equal(r.ran, false, 'turned off in Settings → no sweep')
    await db.setSetting('bot_enabled', true)
    await db.q("INSERT INTO bot_wake_log(source, lead_ids, result) SELECT 'live', '{}', 'ok' FROM generate_series(1, 50)")
    const before = h.posts.length
    r = await B.sweepOnce()
    assert.deepEqual([r.result, h.posts.length], ['cap', before], 'sweep obeys the hourly cap')
  } finally { h.restore(); B._resetWake() }
})

test('sweep off / bad numbers (separate process): nothing is put off, "never" list still applies, no 1-ms loop', async () => {
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  for (const v of ['0', '-1']) {
    const code = `let n=0;const rf=globalThis.fetch;globalThis.fetch=async(u,i)=>{if(!String(u).startsWith('https://bot.example.test'))return rf(u,i);n++;return{status:200}};
const B=await import('./server/botlink.js');const db=await import('./server/db.js');const {recordInbound}=await import('./server/leads.js');
await db.q('DELETE FROM bot_wake_log');await db.setSetting('bot_enabled',true);await db.setSetting('bot_wake_url','https://bot.example.test/hook');await db.setSetting('bot_wake_key','k');
const id=(await recordInbound({jid:'60100000921@s.whatsapp.net',phone:'+60100000921',name:'T',text:'ok',fromMe:false,waId:'OFF${v}',at:new Date()})).leadId;
const sk=(await recordInbound({jid:'60100000922@s.whatsapp.net',phone:'+60100000922',name:'T',text:'Hi',fromMe:false,waId:'OFFS${v}',at:new Date()})).leadId;
const t=B.startWakeSweep();const a=await B.wakeBot(id,{text:'ok',at:new Date()});const b=await B.wakeBot(sk,{text:'Hi (test)',at:new Date()});
await new Promise(r=>setTimeout(r,200));B._resetWake();await db.pool.end();console.log(JSON.stringify([t,a,b,n]))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, BOT_WAKE_SWEEP_MIN: v, BOT_WAKE_QUIET_MS: '20', BOT_WAKE_SKIP_PHONES: '60100000922' }, encoding: 'utf8' })
    assert.equal((r.stdout || '').trim().split('\n').at(-1), JSON.stringify([null, true, false, 1]), `SWEEP_MIN=${v}: ` + r.stderr)
  }
})

test('kill switch BOT_WAKE_DISABLED=TRUE (any of 1/true/yes/on, separate process): no wake, no sweep, no call', async () => {
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const code = `let n=0;globalThis.fetch=async()=>{n++;return{status:200}};const B=await import('./server/botlink.js');const db=await import('./server/db.js');
const a=await B.wakeBot(1,{text:'Hi'}),b=B.startWakeSweep(),c=await B.sweepOnce();await new Promise(r=>setTimeout(r,200));await db.pool.end();console.log(JSON.stringify([a,b,c.ran,n]))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, BOT_WAKE_DISABLED: 'TRUE' }, encoding: 'utf8' })
  assert.equal((r.stdout || '').trim().split('\n').at(-1), JSON.stringify([false, null, false, 0]), r.stderr)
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
