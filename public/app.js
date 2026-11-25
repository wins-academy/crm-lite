// CRM Lite front-end. Plain JavaScript, no build step.
import { icon } from './icons.js'
// Each page is one function: renderInbox, renderLeads, renderAI, renderBroadcast, renderSettings.

const $ = (s, el = document) => el.querySelector(s)
const $$ = (s, el = document) => [...el.querySelectorAll(s)]
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const money = (n) => 'RM ' + Number(n || 0).toLocaleString('en-MY', { maximumFractionDigits: 0 })
const showPhone = (p) => String(p || '').startsWith('lid:') ? 'number hidden by WhatsApp' : p
const initial = (l) => (l.name || l.phone || '?').replace('+', '').trim()[0].toUpperCase()
function ago(t) {
  if (!t) return '—'
  const s = (Date.now() - new Date(t)) / 1000
  if (s < 60) return 'now'
  if (s < 3600) return Math.floor(s / 60) + 'm ago'
  if (s < 86400) return Math.floor(s / 3600) + 'h ago'
  return Math.floor(s / 86400) + 'd ago'
}
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const dayLabel = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
const STAGE_TAG = { New: 'blue', 'Following Up': 'purple', Potential: 'warn', Won: 'ok', Lost: '' }
const stageTag = (s) => `<span class="tag ${STAGE_TAG[s] ?? ''}">${esc(s)}</span>`
const SENT_BY = { human: 'You', ai: 'AI', followup: 'AI follow-up', broadcast: 'Broadcast' }

async function api(path, opts = {}) {
  const r = await fetch('/api' + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const j = await r.json().catch(() => ({}))
  if (r.status === 401 && !path.startsWith('/login')) { showAuth(); throw new Error('Please log in') }
  if (!r.ok) throw new Error(j.error || 'Something went wrong')
  return j
}
function toast(msg, bad = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3000)
}
const run = (fn) => async (...a) => { try { await fn(...a) } catch (e) { toast(e.message, true) } }

// ---------------- login ----------------
async function showAuth() {
  $('#app').hidden = true; $('#auth').hidden = false
  $('#authHint').textContent = 'Log in with the ADMIN_PASSWORD you set on Railway.'
  $('#authPw').focus()
}
$('#authForm').onsubmit = async (e) => {
  e.preventDefault()
  try {
    await api('/login', { body: { password: $('#authPw').value } })
    $('#authPw').value = ''; boot()
  } catch (err) { $('#authErr').textContent = err.message }
}
$('#logoutBtn').onclick = async () => { await api('/logout', { body: {} }); showAuth() }

// ---------------- shell ----------------
let META = {}
async function loadMeta() {
  META = await api('/meta')
  $('#bizName').textContent = META.business_name
  $('#demoBar').hidden = !META.demo
  setWa(META.wa)
}
function setWa(w) {
  const pill = $('#waPill')
  pill.className = 'wa-pill wa-' + w.status
  pill.textContent = 'WhatsApp: ' + ({ connected: 'connected', qr: 'scan QR', connecting: 'connecting…', off: 'not connected' }[w.status] || w.status)
}
async function refreshBadges() {
  const [convs, stats] = await Promise.all([api('/conversations'), api('/ai/stats')])
  const unread = convs.filter((c) => c.unread > 0).length
  $('#navUnread').hidden = !unread; $('#navUnread').textContent = unread
  $('#navDrafts').hidden = !stats.pending; $('#navDrafts').textContent = stats.pending
}

const PAGES = { inbox: renderInbox, leads: renderLeads, lead: renderLead, ai: renderAI, broadcast: renderBroadcast, settings: renderSettings }
let current = null
function route() {
  const [, page = 'inbox', arg] = location.hash.split('/')
  const name = PAGES[page] ? page : 'inbox'
  $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.page === (name === 'lead' ? 'leads' : name)))
  current = { name, arg }
  PAGES[name](arg)
}
window.addEventListener('hashchange', run(route))

// Live updates from the server.
let es
function listen() {
  es?.close()
  es = new EventSource('/api/events')
  es.onmessage = (m) => {
    const e = JSON.parse(m.data)
    if (e.type === 'wa') { setWa(e); if (current?.name === 'settings') renderWaBox() }
    if (e.type === 'message' || e.type === 'draft' || e.type === 'lead') {
      refreshBadges().catch(() => {})
      if (current?.name === 'inbox') inboxRefresh(e.leadId)
    }
  }
}

async function boot() {
  $$('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon, 18)))
  const me = await fetch('/api/me').then((r) => r.json())
  if (!me.authed) return showAuth()
  $('#auth').hidden = true; $('#app').hidden = false
  await loadMeta()
  refreshBadges()
  listen()
  route()
}

// =====================================================================
// INBOX — conversations | chat | lead profile
// =====================================================================
let inbox = { leadId: null, q: '', awaiting: false }
function renderInbox(arg) {
  if (arg) inbox.leadId = Number(arg)
  $('#page').innerHTML = `
    <div class="inbox ${inbox.leadId ? 'has-lead' : ''}" id="inbox">
      <section class="convs">
        <div class="convs-tools">
          <input id="convQ" placeholder="Search name or phone" value="${esc(inbox.q)}">
          <div class="chips">
            <span class="chip ${inbox.awaiting ? '' : 'on'}" data-aw="0">All</span>
            <span class="chip ${inbox.awaiting ? 'on' : ''}" data-aw="1">Awaiting reply</span>
          </div>
        </div>
        <div class="convs-list" id="convList"></div>
      </section>
      <section class="chat" id="chat"></section>
      <section class="profile" id="profile"></section>
    </div>`
  let t
  $('#convQ').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { inbox.q = e.target.value; loadConvs() }, 250) }
  $$('[data-aw]').forEach((c) => (c.onclick = () => { inbox.awaiting = c.dataset.aw === '1'; renderInbox() }))
  loadConvs()
  if (inbox.leadId) openLead(inbox.leadId)
  else $('#chat').innerHTML = `<div class="empty"><div>${icon('chat', 28)}<p>Pick a conversation on the left.</p><small class="muted">The lead's profile and ad source show up here.</small></div></div>`
}
async function loadConvs() {
  const list = await api(`/conversations?q=${encodeURIComponent(inbox.q)}&awaiting=${inbox.awaiting ? 1 : 0}`)
  $('#convList').innerHTML = list.map((c) => `
    <div class="conv ${c.id === inbox.leadId ? 'on' : ''}" data-id="${c.id}">
      <div class="avatar">${esc(initial(c))}</div>
      <div class="mid">
        <div class="top"><span class="name">${esc(c.name || c.phone)}</span><span class="time">${ago(c.last_message_at)}</span></div>
        <div class="last">${c.last_dir === 'out' ? 'You: ' : ''}${esc(c.last_body || '')}</div>
        <div class="meta">${stageTag(c.stage)}${c.has_draft ? '<span class="tag blue">AI draft</span>' : ''}${c.unread ? `<span class="unread">${c.unread}</span>` : ''}</div>
      </div>
    </div>`).join('') || `<div class="empty">No conversations yet.</div>`
  $$('.conv').forEach((el) => (el.onclick = () => { location.hash = '#/inbox/' + el.dataset.id }))
}
async function inboxRefresh(leadId) {
  await loadConvs()
  if (leadId && leadId === inbox.leadId) openLead(leadId, true)
}

async function openLead(id, keepInput = false) {
  inbox.leadId = id
  $('#inbox')?.classList.add('has-lead')
  $$('.conv').forEach((c) => c.classList.toggle('on', Number(c.dataset.id) === id))
  const typed = keepInput ? $('#msgBox')?.value : ''
  const lead = await api('/leads/' + id)
  if (lead.unread) api(`/leads/${id}/read`, { body: {} }).then(() => { loadConvs(); refreshBadges() })

  // --- chat ---
  let lastDay = ''
  const msgs = lead.messages.map((m) => {
    const d = dayLabel(m.created_at)
    const sep = d !== lastDay ? `<div class="day">${d}</div>` : ''
    lastDay = d
    return `${sep}<div class="bubble ${m.direction} ${m.direction === 'out' ? m.sent_by : ''}">${esc(m.body)}
      <span class="by">${m.direction === 'out' ? (SENT_BY[m.sent_by] || 'You') + ' · ' : ''}${clock(m.created_at)}</span></div>`
  }).join('')
  $('#chat').innerHTML = `
    <div class="chat-head">
      <button class="btn sm mobile-only" id="backBtn">←</button>
      <div class="avatar">${esc(initial(lead))}</div>
      <div style="flex:1"><div class="name">${esc(lead.name || lead.phone)}</div><small class="muted">${esc(showPhone(lead.phone))}</small></div>
      <a class="btn sm" href="#/lead/${lead.id}">${icon('user', 14)} Profile</a>
    </div>
    <div class="msgs" id="msgs">${msgs}</div>
    ${lead.draft ? `
      <div class="draft">
        <small class="muted">${icon('ai',14)} <b>AI ${lead.draft.kind === 'followup' ? 'follow-up' : 'reply'} draft</b> — edit if needed, then send</small>
        <textarea id="draftBox" rows="3">${esc(lead.draft.body)}</textarea>
        <div class="row"><button class="btn primary sm" id="draftSend">Send</button><button class="btn sm" id="draftIgnore">Ignore</button></div>
      </div>` : ''}
    <div class="composer">
      <button class="btn" id="aiWrite" title="Let AI write a reply (you still decide to send)">${icon('ai')} AI write</button>
      <textarea id="msgBox" rows="1" placeholder="Type a message…"></textarea>
      <button class="btn primary" id="sendBtn">Send</button>
    </div>`
  $('#msgs').scrollTop = 1e9
  const box = $('#msgBox')
  box.value = typed || ''
  const send = run(async () => {
    const text = box.value.trim(); if (!text) return
    $('#sendBtn').disabled = true
    try { await api(`/leads/${id}/send`, { body: { text } }); box.value = ''; await openLead(id); loadConvs() }
    finally { $('#sendBtn').disabled = false }
  })
  $('#sendBtn').onclick = send
  box.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }
  $('#aiWrite').onclick = run(async () => {
    $('#aiWrite').disabled = true; $('#aiWrite').textContent = 'Writing…'
    try { box.value = (await api(`/leads/${id}/ai-write`, { body: {} })).text; box.focus() }
    finally { $('#aiWrite').disabled = false; $('#aiWrite').innerHTML = icon('ai') + ' AI write' }
  })
  if (lead.draft) {
    $('#draftSend').onclick = run(async () => { await api(`/drafts/${lead.draft.id}/send`, { body: { body: $('#draftBox').value } }); openLead(id); refreshBadges() })
    $('#draftIgnore').onclick = run(async () => { await api(`/drafts/${lead.draft.id}/ignore`, { body: {} }); openLead(id); refreshBadges() })
  }
  $('#backBtn').onclick = () => { inbox.leadId = null; location.hash = '#/inbox' ; $('#inbox').classList.remove('has-lead') }

  renderProfile(lead)
}

function renderProfile(lead) {
  const ids = new Set(lead.products.map((p) => p.id))
  $('#profile').innerHTML = `
    ${lead.ad ? `<div class="ad-card"><small class="muted">From Facebook ad (Click to WhatsApp)</small><br><b>${esc(lead.ad.name)}</b>
       ${lead.ad.ad_id ? `<br><small class="muted">Ad ID ${esc(lead.ad.ad_id)}</small>` : ''}</div>`
      : `<div class="ad-card"><small class="muted">Source</small><br><b>Messaged you directly</b></div>`}
    <div class="field"><span>Name</span><input id="pName" value="${esc(lead.name)}"></div>
    <div class="grid2">
      <div class="field"><span>Stage</span><select id="pStage">${META.stages.map((s) => `<option ${s === lead.stage ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
      <div class="field"><span>Area</span><select id="pArea"><option value="">—</option>${META.areas.map((s) => `<option ${s === lead.area ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
    </div>
    <div class="field">
      <span>Interested in <b style="float:right;color:var(--ink)">Value ${money(lead.value)}</b></span>
      <div class="chips">${META.products.map((p) => `<span class="chip ${ids.has(p.id) ? 'on' : ''}" data-pid="${p.id}">${esc(p.name)}<small>${money(p.price)}</small></span>`).join('') || '<small class="muted">Add products in Settings first.</small>'}</div>
      ${lead.products.some((p) => p.auto) ? `<small class="muted">${icon('check',12)} picked automatically from the ad</small>` : ''}
    </div>
    <div class="field"><span>Tags (comma separated)</span><input id="pTags" value="${esc(lead.tags.join(', '))}" placeholder="VIP, Referral"></div>
    <div class="field"><span>Notes</span><textarea id="pNotes" rows="4" placeholder="Anything to remember about this lead">${esc(lead.notes)}</textarea></div>
    <small class="muted">Changes save automatically.</small>`
  const save = run(async (patch) => { await api('/leads/' + lead.id, { method: 'PATCH', body: patch }); toast('Saved'); loadConvs() })
  $('#pName').onchange = (e) => save({ name: e.target.value })
  $('#pStage').onchange = (e) => save({ stage: e.target.value })
  $('#pArea').onchange = (e) => save({ area: e.target.value })
  $('#pTags').onchange = (e) => save({ tags: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })
  $('#pNotes').onchange = (e) => save({ notes: e.target.value })
  $$('[data-pid]', $('#profile')).forEach((c) => (c.onclick = run(async () => {
    c.classList.toggle('on')
    const pids = $$('[data-pid].on', $('#profile')).map((x) => Number(x.dataset.pid))
    await api(`/leads/${lead.id}/products`, { method: 'PUT', body: { product_ids: pids } })
    openLead(lead.id, true)
  })))
}

// =====================================================================
// LEADS — table with filters
// =====================================================================
let lf = { stage: '', area: '', product: '', days: '', q: '' }
async function renderLeads() {
  $('#page').innerHTML = `
    <div class="page-head">
      <div><h1>Leads</h1><div class="sub" id="leadCount"></div></div>
      <div class="spacer"></div>
      <button class="btn primary" id="addLead">+ Add lead</button>
    </div>
    <div class="page-body">
      <div class="row" style="margin-bottom:12px">
        <div class="chips" id="stageChips"></div>
        <div class="spacer" style="flex:1"></div>
        <input id="lq" placeholder="Search name or phone" value="${esc(lf.q)}" style="width:200px">
        <select id="lArea"><option value="">All areas</option>${META.areas.map((a) => `<option ${a === lf.area ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
        <select id="lProd"><option value="">All products</option>${META.products.map((p) => `<option value="${p.id}" ${String(p.id) === lf.product ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
        <select id="lDays">${[['', 'All time'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days']].map(([v, l]) => `<option value="${v}" ${v === lf.days ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </div>
      <div class="table-wrap"><table class="t"><thead><tr>
        <th>Lead</th><th>Stage</th><th>Interested in</th><th>Area</th><th>Source</th><th>Last contact</th><th class="num">Value</th>
      </tr></thead><tbody id="leadRows"></tbody></table></div>
    </div>`
  $('#stageChips').innerHTML = ['', ...META.stages].map((s) => `<span class="chip ${s === lf.stage ? 'on' : ''}" data-s="${esc(s)}">${esc(s || 'All')}</span>`).join('')
  $$('[data-s]').forEach((c) => (c.onclick = () => { lf.stage = c.dataset.s; renderLeads() }))
  let t
  $('#lq').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { lf.q = e.target.value; loadLeads() }, 250) }
  $('#lArea').onchange = (e) => { lf.area = e.target.value; loadLeads() }
  $('#lProd').onchange = (e) => { lf.product = e.target.value; loadLeads() }
  $('#lDays').onchange = (e) => { lf.days = e.target.value; loadLeads() }
  $('#addLead').onclick = run(async () => {
    const phone = prompt('Phone number with country code (e.g. 60123456789):'); if (!phone) return
    const name = prompt('Name (optional):') || ''
    await api('/leads', { body: { phone, name } }); toast('Lead added'); loadLeads()
  })
  loadLeads()
}
async function loadLeads() {
  const qs = new URLSearchParams(lf).toString()
  const rows = await api('/leads?' + qs)
  const total = rows.reduce((s, r) => s + r.value, 0)
  $('#leadCount').textContent = `${rows.length} leads · pipeline ${money(total)}`
  $('#leadRows').innerHTML = rows.map((l) => `
    <tr class="click" data-id="${l.id}">
      <td class="lead-cell"><b>${esc(l.name || '(no name)')}</b><small>${esc(showPhone(l.phone))}</small></td>
      <td><select data-stage="${l.id}">${META.stages.map((s) => `<option ${s === l.stage ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></td>
      <td><div class="trunc">${l.products.map((p) => esc(p.name)).join(', ') || '<span class="muted">—</span>'}</div></td>
      <td>${esc(l.area) || '<span class="muted">—</span>'}</td>
      <td><div class="trunc" style="max-width:200px">${l.ad_title ? esc(l.ad_title) : '<span class="muted">Direct</span>'}</div></td>
      <td>${ago(l.last_message_at)}</td>
      <td class="num">${l.value ? money(l.value) : '<span class="muted">—</span>'}</td>
    </tr>`).join('') || `<tr><td colspan="7" class="muted" style="text-align:center">No leads match.</td></tr>`
  $$('#leadRows tr.click').forEach((tr) => (tr.onclick = (e) => { if (e.target.tagName !== 'SELECT') location.hash = '#/lead/' + tr.dataset.id }))
  $$('[data-stage]').forEach((s) => (s.onchange = run(async () => {
    await api('/leads/' + s.dataset.stage, { method: 'PATCH', body: { stage: s.value } }); toast('Stage updated')
  })))
}

// =====================================================================
// LEAD PROFILE — one page with everything about one lead
// =====================================================================
async function renderLead(id) {
  const [lead, tl] = await Promise.all([api('/leads/' + id), api(`/leads/${id}/timeline`)])
  const ids = new Set(lead.products.map((p) => p.id))
  const firstAt = lead.messages[0]?.created_at || lead.created_at
  $('#page').innerHTML = `
    <div class="page-head">
      <a class="btn sm" href="#/leads">${icon('back', 14)} Leads</a>
      <div class="avatar lg">${esc(initial(lead))}</div>
      <div><h1>${esc(lead.name || '(no name)')}</h1><div class="sub">${esc(showPhone(lead.phone))} · ${stageTag(lead.stage)}</div></div>
      <div class="spacer"></div>
      <div class="head-value"><span>Value</span><b>${money(lead.value)}</b></div>
      <a class="btn primary" href="#/inbox/${lead.id}">${icon('chat', 15)} Open chat</a>
      <button class="btn danger" id="delLead">${icon('trash', 15)} Delete</button>
    </div>
    <div class="page-body profile-page">
      <div class="profile-side">
        <div class="card">
          <h2>Details</h2>
          <div class="field"><span>Name</span><input id="pName" value="${esc(lead.name)}"></div>
          <div class="grid2">
            <div class="field"><span>Stage</span><select id="pStage">${META.stages.map((s) => `<option ${s === lead.stage ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
            <div class="field"><span>Area</span><select id="pArea"><option value="">—</option>${META.areas.map((s) => `<option ${s === lead.area ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
          </div>
          <div class="field"><span>Tags (comma separated)</span><input id="pTags" value="${esc(lead.tags.join(', '))}" placeholder="VIP, Referral"></div>
          <div class="field"><span>Notes</span><textarea id="pNotes" rows="4">${esc(lead.notes)}</textarea></div>
          <small class="muted">Changes save automatically.</small>
        </div>
        <div class="card">
          <h2>Source</h2>
          <dl class="kv">
            <dt>Came from</dt><dd>${lead.ad ? `<b>${esc(lead.ad.name)}</b><br><small class="muted">Facebook ad · Click to WhatsApp${lead.ad.ad_id ? ' · ID ' + esc(lead.ad.ad_id) : ''}</small>` : 'Messaged you directly'}</dd>
            <dt>First contact</dt><dd>${new Date(firstAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</dd>
          </dl>
        </div>
        <div class="card">
          <h2>Interested in</h2>
          <div class="chips">${META.products.map((p) => `<span class="chip ${ids.has(p.id) ? 'on' : ''}" data-pid="${p.id}">${esc(p.name)}<small>${money(p.price)}</small></span>`).join('') || '<small class="muted">Add products in Settings first.</small>'}</div>
          ${lead.products.some((p) => p.auto) ? `<small class="muted">${icon('check', 12)} picked automatically from the ad</small>` : ''}
        </div>
      </div>
      <div class="profile-main">
        <div class="kpis k4">
          <div class="kpi"><span>Messages</span><b>${tl.stats.messages}</b></div>
          <div class="kpi"><span>Last contact</span><b>${ago(lead.last_message_at)}</b></div>
          <div class="kpi"><span>Sent by AI</span><b>${tl.stats.by_ai}</b></div>
          <div class="kpi"><span>Broadcasts received</span><b>${tl.stats.broadcasts}</b></div>
        </div>
        <div class="card">
          <h2>Timeline</h2>
          <div class="timeline">${tl.items.map(timelineItem).join('') || '<p class="muted">Nothing yet.</p>'}</div>
        </div>
      </div>
    </div>`
  const save = run(async (patch) => { await api('/leads/' + id, { method: 'PATCH', body: patch }); toast('Saved'); if (patch.stage) renderLead(id) })
  $('#pName').onchange = (e) => save({ name: e.target.value })
  $('#pStage').onchange = (e) => save({ stage: e.target.value })
  $('#pArea').onchange = (e) => save({ area: e.target.value })
  $('#pTags').onchange = (e) => save({ tags: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })
  $('#pNotes').onchange = (e) => save({ notes: e.target.value })
  $$('[data-pid]').forEach((c) => (c.onclick = run(async () => {
    c.classList.toggle('on')
    await api(`/leads/${id}/products`, { method: 'PUT', body: { product_ids: $$('[data-pid].on').map((x) => Number(x.dataset.pid)) } })
    renderLead(id)
  })))
  $('#delLead').onclick = run(async () => {
    if (!confirm('Delete this lead and the whole conversation? This cannot be undone.')) return
    await api('/leads/' + id, { method: 'DELETE' }); toast('Lead deleted'); location.hash = '#/leads'
  })
}

function timelineItem(it) {
  const when = new Date(it.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  let ic = 'chat', cls = '', title = '', body = ''
  if (it.type === 'message') {
    cls = it.direction === 'in' ? 'in' : it.sent_by
    title = it.direction === 'in' ? 'Lead wrote' : ({ human: 'You replied', ai: 'AI replied', followup: 'AI follow-up', broadcast: 'Broadcast sent' }[it.sent_by] || 'Sent')
    ic = it.sent_by === 'ai' || it.sent_by === 'followup' ? 'ai' : it.sent_by === 'broadcast' ? 'broadcast' : 'chat'
    body = esc(it.body)
  } else if (it.type === 'draft') {
    ic = 'draft'; cls = 'muted-item'
    title = it.detail === 'pending' ? 'AI draft waiting for you' : 'AI draft ignored'
    body = esc(it.body)
  } else if (it.type === 'event') {
    ic = 'flag'; cls = 'event'
    title = 'Stage changed'; body = esc(it.detail)
  } else if (it.type === 'broadcast') {
    ic = 'broadcast'; cls = 'broadcast'
    title = 'Broadcast received'; body = esc(it.body)
  }
  return `<div class="tl ${cls}"><div class="tl-ic">${icon(ic, 14)}</div><div class="tl-body"><div class="tl-top"><b>${title}</b><small>${when}</small></div><div class="tl-text">${body}</div></div></div>`
}

// =====================================================================
// AI AGENT — drafts waiting, history, settings, knowledge base
// =====================================================================
let aiTab = 'pending'
async function renderAI(tab) {
  if (tab) aiTab = tab
  const [st, s] = await Promise.all([api('/ai/stats'), api('/settings')])
  const p = s.providers[s.ai_provider]
  $('#page').innerHTML = `
    <div class="page-head">
      <div><h1>AI Agent</h1><div class="pills"><span class="pill ${s.ai_enabled ? 'ok' : ''}"><span class="dot ${s.ai_enabled ? 'on' : ''}"></span>AI Agent ${s.ai_enabled ? 'on' : 'off'}</span><span class="pill"><em>Replies</em>${s.ai_mode === 'auto' ? 'Automatic' : 'Draft, you press Send'}</span><span class="pill"><em>Follow-ups</em>${s.followup_enabled ? (s.followup_mode === 'auto' ? 'Automatic' : 'Draft') : 'Off'}</span><span class="pill"><em>Model</em>${esc(p.label)}</span></div></div>
      <div class="spacer"></div>
      <details class="help"><summary>? How it works</summary><div>
        1. A lead sends a WhatsApp message.<br>2. The AI waits ${s.ai_wait_sec}s (in case they send more), then reads the chat, your products and knowledge base.<br>
        3. <b>Draft mode</b>: the reply waits here and in the Inbox for you to Send or Ignore. <b>Auto mode</b>: it sends by itself (max ${s.ai_daily_cap}/day, only ${s.send_hours[0]}:00–${s.send_hours[1]}:00, and not if you replied yourself in the last ${s.ai_human_pause_h}h).<br>
        4. If a lead goes quiet, it follows up on day ${s.followup_days.join(', ')}.</div></details>
    </div>
    <div class="page-body">
      <div class="kpis">
        <div class="kpi dark"><span>Waiting for you</span><b>${st.pending}</b></div>
        <div class="kpi"><span>7 days · drafts</span><b>${st.drafts7}</b></div>
        <div class="kpi"><span>7 days · sent</span><b>${st.sent7}</b></div>
        <div class="kpi"><span>7 days · ignored</span><b>${st.ignored7}</b></div>
        <div class="kpi"><span>7 days · follow-ups</span><b>${st.followups7}</b></div>
        <div class="kpi"><span>7 days · tokens</span><b>${(st.tokens7 / 1000).toFixed(1)}k</b></div>
      </div>
      <div class="tabs">${[['pending', 'Waiting'], ['sent', 'Sent'], ['ignored', 'Ignored'], ['settings', 'Settings'], ['kb', 'Knowledge base']]
        .map(([k, l]) => `<button data-tab="${k}" class="${k === aiTab ? 'on' : ''}">${l}</button>`).join('')}</div>
      <div id="aiBody"></div>
    </div>`
  $$('[data-tab]').forEach((b) => (b.onclick = () => { location.hash = '#/ai/' + b.dataset.tab }))
  if (['pending', 'sent', 'ignored'].includes(aiTab)) return aiDrafts(aiTab)
  if (aiTab === 'settings') return aiSettings(s)
  if (aiTab === 'kb') return aiKB(s)
}
async function aiDrafts(status) {
  const list = await api('/drafts?status=' + status)
  $('#aiBody').innerHTML = list.map((d) => `
    <div class="draft-card">
      <div><b>${esc(d.name || d.phone)}</b> ${stageTag(d.stage)}<br><small class="muted">${d.kind === 'followup' ? 'Follow-up' : 'Reply'} · ${ago(d.created_at)}</small>
        ${d.last_in ? `<p class="small muted" style="margin:8px 0 0">They said: “${esc(d.last_in)}”</p>` : ''}</div>
      ${status === 'pending' ? `<textarea rows="3" data-body="${d.id}">${esc(d.body)}</textarea>` : `<div style="white-space:pre-wrap">${esc(d.body)}</div>`}
      <div class="actions">
        ${status === 'pending' ? `<button class="btn primary sm" data-send="${d.id}">Send</button><button class="btn sm" data-ignore="${d.id}">Ignore</button>` : ''}
        <a class="btn sm" href="#/inbox/${d.lead_id}">Open chat</a>
      </div>
    </div>`).join('') || `<div class="card muted">${status === 'pending' ? 'Nothing waiting. New AI drafts will appear here.' : 'Nothing here yet.'}</div>`
  $$('[data-send]').forEach((b) => (b.onclick = run(async () => {
    await api(`/drafts/${b.dataset.send}/send`, { body: { body: $(`[data-body="${b.dataset.send}"]`).value } }); toast('Sent'); renderAI(); refreshBadges()
  })))
  $$('[data-ignore]').forEach((b) => (b.onclick = run(async () => {
    await api(`/drafts/${b.dataset.ignore}/ignore`, { body: {} }); renderAI(); refreshBadges()
  })))
}
function aiSettings(s) {
  $('#aiBody').innerHTML = `
    <div class="settings-grid">
      <div class="card">
        <h2>Replies</h2>
        <label class="switch"><input type="checkbox" id="aEn" ${s.ai_enabled ? 'checked' : ''}> AI Agent on</label>
        <div class="field"><span>When a lead messages</span><div class="chips">
          <span class="chip ${s.ai_mode === 'draft' ? 'on' : ''}" data-mode="draft">Draft — I press Send</span>
          <span class="chip ${s.ai_mode === 'auto' ? 'on' : ''}" data-mode="auto">Send automatically</span></div></div>
        <div class="grid2">
          <div class="field"><span>Wait before replying (seconds)</span><input id="aWait" type="number" value="${s.ai_wait_sec}"></div>
          <div class="field"><span>Max automatic sends per day</span><input id="aCap" type="number" value="${s.ai_daily_cap}"></div>
          <div class="field"><span>Pause AI if I replied in last (hours)</span><input id="aPause" type="number" value="${s.ai_human_pause_h}"></div>
          <div class="field"><span>Send only between (hours)</span><div class="row"><input id="aH1" type="number" value="${s.send_hours[0]}" style="width:70px"> – <input id="aH2" type="number" value="${s.send_hours[1]}" style="width:70px"></div></div>
        </div>
      </div>
      <div class="card">
        <h2>Follow-ups when a lead goes quiet</h2>
        <label class="switch"><input type="checkbox" id="fEn" ${s.followup_enabled ? 'checked' : ''}> Follow-ups on</label>
        <div class="field"><span>Mode</span><div class="chips">
          <span class="chip ${s.followup_mode === 'draft' ? 'on' : ''}" data-fmode="draft">Draft — I press Send</span>
          <span class="chip ${s.followup_mode === 'auto' ? 'on' : ''}" data-fmode="auto">Send automatically</span></div></div>
        <div class="field"><span>Follow up on day (counted from our last message)</span><input id="fDays" value="${s.followup_days.join(', ')}"></div>
        <small class="muted">Stops when the lead replies, or the stage is Won / Lost.</small>
        <div><button class="btn primary" id="aSave">Save</button></div>
      </div>
    </div>`
  let mode = s.ai_mode, fmode = s.followup_mode
  $$('[data-mode]').forEach((c) => (c.onclick = () => { mode = c.dataset.mode; $$('[data-mode]').forEach((x) => x.classList.toggle('on', x === c)) }))
  $$('[data-fmode]').forEach((c) => (c.onclick = () => { fmode = c.dataset.fmode; $$('[data-fmode]').forEach((x) => x.classList.toggle('on', x === c)) }))
  $('#aSave').onclick = run(async () => {
    await api('/settings', { method: 'PUT', body: {
      ai_enabled: $('#aEn').checked, ai_mode: mode, ai_wait_sec: $('#aWait').value, ai_daily_cap: $('#aCap').value,
      ai_human_pause_h: $('#aPause').value, send_hours: [Number($('#aH1').value), Number($('#aH2').value)],
      followup_enabled: $('#fEn').checked, followup_mode: fmode,
      followup_days: $('#fDays').value.split(',').map(Number).filter((n) => n > 0).sort((a, b) => a - b),
    } })
    toast('Saved'); renderAI()
  })
}
function aiKB(s) {
  $('#aiBody').innerHTML = `
    <div class="settings-grid">
      <div class="card">
        <h2>Who the AI is</h2>
        <div class="field"><span>Business name</span><input id="kName" value="${esc(s.business_name)}"></div>
        <div class="field"><span>Personality and rules</span><textarea id="kPersona" rows="8">${esc(s.ai_persona)}</textarea></div>
      </div>
      <div class="card">
        <h2>Knowledge base <details class="help"><summary>?</summary><div>Facts the AI may use: location, schedule, payment, refund policy, FAQ. One fact per line. Product names and prices are added automatically from Settings → Products. The AI is told never to invent anything not written here.</div></details></h2>
        <textarea id="kKB" rows="12" placeholder="Location: …&#10;Opening hours: …&#10;Payment: …">${esc(s.knowledge_base)}</textarea>
        <div><button class="btn primary" id="kSave">Save</button></div>
      </div>
    </div>`
  $('#kSave').onclick = run(async () => {
    await api('/settings', { method: 'PUT', body: { business_name: $('#kName').value, ai_persona: $('#kPersona').value, knowledge_base: $('#kKB').value } })
    toast('Saved'); loadMeta()
  })
}

// =====================================================================
// BROADCAST — drip messages to people who talked to you before
// =====================================================================
async function renderBroadcast() {
  const f = { stages: [], tags: [], products: [], areas: [], exclude_broadcasts: [], exclude_days: 7 }
  const chips = (key, items, label = (x) => x, val = (x) => x) =>
    items.length ? items.map((x) => `<span class="chip" data-k="${key}" data-v="${esc(val(x))}">${esc(label(x))}</span>`).join('') : '<small class="muted">None yet</small>'
  $('#page').innerHTML = `
    <div class="page-head">
      <div><h1>Broadcast</h1><div class="sub">Drip mode · one message at a time · only to leads who messaged you before</div></div>
      <div class="spacer"></div>
      <details class="help"><summary>? Why drip</summary><div>WhatsApp bans numbers that blast many messages quickly, or message people who never contacted them. This CRM only lets you broadcast to leads who already talked to you, and sends one message every N seconds.</div></details>
    </div>
    <div class="page-body bc">
      <div class="card">
        <h2>1 · Who gets it</h2>
        <div class="field"><span>Stage</span><div class="chips">${chips('stages', META.stages)}</div></div>
        <div class="field"><span>Interested in</span><div class="chips">${chips('products', META.products, (p) => p.name, (p) => p.id)}</div></div>
        <div class="field"><span>Area</span><div class="chips">${chips('areas', META.areas)}</div></div>
        <div class="field"><span>Tag</span><div class="chips">${chips('tags', META.tags)}</div></div>
        <div class="field"><span>Skip people who got these broadcasts</span><div class="chips">${chips('exclude_broadcasts', META.broadcasts, (b) => b.name, (b) => b.id)}</div></div>
        <div class="field"><span>Skip people who got any broadcast in the last (days)</span><input id="bDays" type="number" value="7" style="width:100px"></div>
        <div class="count-box" id="bCount">…</div>
      </div>
      <div class="bc-side">
      <div class="card">
        <h2>2 · Message</h2>
        <div class="field"><span>Name (only you see this)</span><input id="bName" placeholder="e.g. December promo"></div>
        <div class="field"><span>Message — use {{name}} for their name</span><textarea id="bBody" rows="5" placeholder="Hi {{name}}! …"></textarea></div>
        <div class="field"><span>Seconds between each message (min 20)</span><input id="bInt" type="number" value="60" style="width:100px"></div>
        <div><button class="btn primary" id="bStart">Start broadcast</button></div>
      </div>
      <div><h2>History</h2><div class="table-wrap"><table class="t"><thead><tr><th>Broadcast</th><th>Progress</th><th class="num">Replied</th><th></th></tr></thead><tbody id="bRows"></tbody></table></div></div>
      </div>
    </div>`
  const preview = run(async () => {
    f.exclude_days = Number($('#bDays').value) || 0
    const r = await api('/broadcasts/preview', { body: { filters: f } })
    $('#bCount').textContent = `${r.count} lead${r.count === 1 ? '' : 's'} will get this` + (r.sample.length ? ` — ${r.sample.map((x) => x.name || x.phone).slice(0, 5).join(', ')}${r.count > 5 ? '…' : ''}` : '')
  })
  $$('[data-k]').forEach((c) => (c.onclick = () => {
    c.classList.toggle('on')
    const arr = f[c.dataset.k], v = c.dataset.v
    c.classList.contains('on') ? arr.push(v) : arr.splice(arr.indexOf(v), 1)
    preview()
  }))
  $('#bDays').onchange = preview
  $('#bStart').onclick = run(async () => {
    const r = await api('/broadcasts', { body: { name: $('#bName').value, body: $('#bBody').value, filters: f, interval_sec: $('#bInt').value } })
    toast(`Started: ${r.recipients} leads`); renderBroadcast(); loadMeta()
  })
  preview()
  const rows = await api('/broadcasts')
  $('#bRows').innerHTML = rows.map((b) => `
    <tr><td><b>${esc(b.name)}</b><br><small class="muted">${new Date(b.created_at).toLocaleDateString()} · ${b.status}</small></td>
      <td><div class="progress"><i style="width:${b.total ? (b.sent / b.total) * 100 : 0}%"></i></div><small class="muted">${b.sent}/${b.total} sent${b.failed ? ` · <span style="color:var(--bad)">${b.failed} failed</span>` : ''}</small></td>
      <td class="num">${b.replied}</td>
      <td class="num">${b.status === 'sending' ? `<button class="btn sm" data-bp="${b.id}">Pause</button>` : b.status === 'paused' ? `<button class="btn sm" data-br="${b.id}">Resume</button>` : ''}</td></tr>`).join('')
    || '<tr><td colspan="4" class="muted">No broadcasts yet.</td></tr>'
  $$('[data-bp]').forEach((b) => (b.onclick = run(async () => { await api(`/broadcasts/${b.dataset.bp}/pause`, { body: {} }); renderBroadcast() })))
  $$('[data-br]').forEach((b) => (b.onclick = run(async () => { await api(`/broadcasts/${b.dataset.br}/resume`, { body: {} }); renderBroadcast() })))
}

// =====================================================================
// SETTINGS — WhatsApp, AI provider, products, Facebook ads, demo data
// =====================================================================
async function renderSettings() {
  const [s, products, ads] = await Promise.all([api('/settings'), api('/products'), api('/ads')])
  const prov = s.ai_provider
  $('#page').innerHTML = `
    <div class="page-head"><h1>Settings</h1></div>
    <div class="page-body settings-cols">
      <div class="card" id="waBox"></div>
      <div class="card">
        <h2>AI provider</h2>
        <div class="provider-grid">${Object.entries(s.providers).map(([k, p]) => `
          <div class="provider ${k === prov ? 'on' : ''}" data-prov="${k}">${esc(p.label.split(' ')[0])}<small>${s.ai_keys[k] ? 'key ' + esc(s.ai_keys[k]) : 'no key'}</small></div>`).join('')}</div>
        <div class="field"><span>API key for <b id="provName"></b></span><input id="aiKey" type="password" autocomplete="off"></div>
        <div class="field"><span>Model (leave empty for default)</span><input id="aiModel" value="${esc(s.ai_model)}"></div>
        <div class="row"><button class="btn primary" id="aiSave">Save</button><button class="btn" id="aiTest">Test connection</button><small id="aiTestRes" class="muted"></small></div>
      </div>
      <div class="card" id="botBox">
        <h2>Grok Bot connection <details class="help"><summary>?</summary><div>Let your own AI assistant (Grok Bot) work with this CRM. When a customer messages you, the CRM wakes your bot through its webhook (only the lead number is sent, never the message). Your bot then reads the chat and replies through this CRM with the token below. The bot can only read conversations and send text — it cannot delete, broadcast or change settings. If the CRM's own AI Agent is set to Auto, turn one of them off so customers don't get two replies.</div></details></h2>
        <label class="row"><input type="checkbox" id="botOn" ${s.bot_enabled ? 'checked' : ''}> Connected</label>
        <div class="field"><span>Bot webhook URL</span><input id="botUrl" placeholder="https://..." value="${esc(s.bot_wake_url)}"></div>
        <div class="field"><span>Webhook key</span><input id="botKey" type="password" autocomplete="off" placeholder="${s.bot_wake_key ? `Saved (${esc(s.bot_wake_key)}). Paste a new key to replace.` : 'From your bot'}"></div>
        <div class="field"><span>Token for your bot</span><div class="row" style="margin:0"><button class="btn" id="botTok">${s.bot_token_set ? 'Make a new token' : 'Make token'}</button><small class="muted">${s.bot_token_set ? 'A token is saved. A new one replaces it.' : 'No token yet.'}</small></div></div>
        <div id="botTokOut" hidden></div>
        <div class="row"><button class="btn primary" id="botSave">Save</button><button class="btn" id="botTest">Test wake</button><small id="botTestRes" class="muted"></small></div>
      </div>
      <div class="card">
        <h2>Products / services <details class="help"><summary>?</summary><div>What you sell. A lead's value = total price of products they're interested in. The AI also uses this list when replying.</div></details></h2>
        <table class="t"><thead><tr><th>Name</th><th class="num">Price (RM)</th><th class="num">Leads</th><th></th></tr></thead><tbody>
          ${products.map((p) => `<tr><td><input data-pn="${p.id}" value="${esc(p.name)}" style="width:100%"></td><td class="num"><input data-pp="${p.id}" type="number" value="${p.price}" style="width:90px;text-align:right"></td><td class="num">${p.leads}</td><td class="num"><button class="btn sm danger" data-pdel="${p.id}">Delete</button></td></tr>`).join('')}
          <tr><td><input id="npName" placeholder="New product name" style="width:100%"></td><td class="num"><input id="npPrice" type="number" placeholder="0" style="width:90px;text-align:right"></td><td></td><td class="num"><button class="btn sm primary" id="npAdd">Add</button></td></tr>
        </tbody></table>
      </div>
      <div class="card">
        <h2>Facebook ads → product <details class="help"><summary>?</summary><div>When someone clicks your Click-to-WhatsApp ad, their first message carries the ad ID. New ads appear here automatically after the first lead. Pick which product each ad sells, and every lead from that ad gets it automatically.</div></details></h2>
        <table class="t"><thead><tr><th>Ad</th><th>Sells</th><th class="num">Leads</th></tr></thead><tbody>
          ${ads.map((a) => `<tr><td><div class="trunc">${esc(a.name)}</div><small class="muted">${esc(a.ad_id || '')}</small></td><td><select data-ad="${a.id}"><option value="">—</option>${products.map((p) => `<option value="${p.id}" ${p.id === a.product_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td><td class="num">${a.leads}</td></tr>`).join('')
            || '<tr><td colspan="3" class="muted">No ads yet. They appear after the first lead from an ad.</td></tr>'}
        </tbody></table>
      </div>
      <div class="card">
        <h2>Practice & demo data</h2>
        <p class="small muted" style="margin:0">Pretend a customer clicked your ad and sent a WhatsApp message. Turn the AI Agent on first to watch it draft a reply.</p>
        <div class="row"><input id="simText" value="Hi, I saw your ad. How much is it?" style="flex:1"><button class="btn" id="simBtn">Simulate message</button></div>
        ${META.demo ? `<div><button class="btn danger" id="clearDemo">${icon('trash')} Delete all demo data</button></div><small class="muted">Do this before you connect your real WhatsApp. It cannot be undone.</small>` : '<small class="muted">Demo data has been cleared.</small>'}
      </div>
      <div class="card">
        <h2>Lists</h2>
        <div class="field"><span>Stages (comma separated)</span><input id="stStages" value="${esc(s.stages.join(', '))}"></div>
        <div class="field"><span>Areas (comma separated)</span><input id="stAreas" value="${esc(s.areas.join(', '))}"></div>
        <div class="field"><span>Time zone</span><input id="stTz" value="${esc(s.timezone)}"></div>
        <div><button class="btn primary" id="stSave">Save</button></div>
      </div>
    </div>`
  renderWaBox()

  // AI provider
  let chosen = prov
  const showProv = () => {
    const p = s.providers[chosen]
    $('#provName').textContent = p.label
    $('#aiKey').placeholder = s.ai_keys[chosen] ? `Saved (${s.ai_keys[chosen]}). Paste a new key to replace.` : p.keyHint
    $('#aiModel').placeholder = p.defaultModel
    $$('[data-prov]').forEach((x) => x.classList.toggle('on', x.dataset.prov === chosen))
  }
  showProv()
  $$('[data-prov]').forEach((x) => (x.onclick = () => { if (chosen !== x.dataset.prov) $('#aiModel').value = ''; chosen = x.dataset.prov; showProv() }))
  $('#aiSave').onclick = run(async () => {
    await api('/settings', { method: 'PUT', body: { ai_provider: chosen, ai_model: $('#aiModel').value.trim(), ai_key: $('#aiKey').value, ai_key_provider: chosen } })
    toast('Saved'); renderSettings()
  })
  $('#aiTest').onclick = run(async () => {
    $('#aiTestRes').textContent = 'Testing…'
    try { const r = await api('/ai/test', { body: {} }); $('#aiTestRes').innerHTML = `<span style="color:var(--ok)">${icon('check',14)} ${esc(r.reply)}</span>` }
    catch (e) { $('#aiTestRes').innerHTML = `<span style="color:var(--bad)">${icon('x',14)} ${esc(e.message)}</span>` }
  })

  // Grok Bot connection
  $('#botSave').onclick = run(async () => {
    await api('/settings', { method: 'PUT', body: { bot_enabled: $('#botOn').checked, bot_wake_url: $('#botUrl').value.trim(), bot_wake_key: $('#botKey').value } })
    toast('Saved'); renderSettings()
  })
  $('#botTok').onclick = run(async () => {
    if (s.bot_token_set && !confirm('Make a new token? The old one stops working right away.')) return
    const r = await api('/settings/bot/token', { body: {} })
    const out = $('#botTokOut'); out.hidden = false
    out.innerHTML = `<div class="field"><span>Copy this now — it is shown only once. Give it to your bot; never post it in a chat or on GitHub.</span><div class="row" style="margin:0"><input id="botTokVal" readonly value="${esc(r.token)}" style="flex:1;font-family:monospace"><button class="btn" id="botCopy">Copy</button></div></div>`
    $('#botCopy').onclick = () => { navigator.clipboard?.writeText(r.token); toast('Copied') }
    $('#botTok').textContent = 'Make a new token'; $('#botTok').nextElementSibling.textContent = 'New token made. The old one no longer works.'; s.bot_token_set = true
  })
  $('#botTest').onclick = run(async () => {
    $('#botTestRes').textContent = 'Calling your bot…'
    const r = await api('/settings/bot/test-wake', { body: {} })
    $('#botTestRes').innerHTML = r.ok ? `<span style="color:var(--ok)">${icon('check', 14)} Bot answered (${r.status})</span>`
      : `<span style="color:var(--bad)">${icon('x', 14)} ${r.status ? 'Bot answered ' + r.status + ' — check URL and key' : 'Could not reach your bot — check the URL (' + esc(r.error || 'no answer') + ')'}</span>`
  })

  // Products
  $$('[data-pn],[data-pp]').forEach((i) => (i.onchange = run(async () => {
    const id = i.dataset.pn || i.dataset.pp
    await api('/products/' + id, { method: 'PUT', body: { name: $(`[data-pn="${id}"]`).value, price: $(`[data-pp="${id}"]`).value } })
    toast('Saved'); loadMeta()
  })))
  $$('[data-pdel]').forEach((b) => (b.onclick = run(async () => {
    if (!confirm('Delete this product? Leads keep everything else.')) return
    await api('/products/' + b.dataset.pdel, { method: 'DELETE' }); await loadMeta(); renderSettings()
  })))
  $('#npAdd').onclick = run(async () => {
    await api('/products', { body: { name: $('#npName').value, price: $('#npPrice').value } }); await loadMeta(); renderSettings()
  })
  $$('[data-ad]').forEach((sel) => (sel.onchange = run(async () => {
    await api('/ads/' + sel.dataset.ad, { method: 'PUT', body: { product_id: sel.value || null } }); toast('Saved')
  })))

  // Demo
  $('#simBtn').onclick = run(async () => {
    const r = await api('/demo/simulate', { body: { text: $('#simText').value } })
    toast('Message received — opening Inbox'); await loadMeta(); location.hash = '#/inbox/' + r.leadId
  })
  if ($('#clearDemo')) $('#clearDemo').onclick = run(async () => {
    if (!confirm('Delete ALL demo leads, messages, products, ads and broadcasts? This cannot be undone.')) return
    await api('/demo/clear', { body: {} }); toast('Demo data deleted'); await loadMeta(); renderSettings(); refreshBadges()
  })

  $('#stSave').onclick = run(async () => {
    const list = (v) => v.split(',').map((x) => x.trim()).filter(Boolean)
    await api('/settings', { method: 'PUT', body: { stages: list($('#stStages').value), areas: list($('#stAreas').value), timezone: $('#stTz').value.trim() } })
    toast('Saved'); loadMeta()
  })
}

async function renderWaBox() {
  const box = $('#waBox'); if (!box) return
  const w = await api('/wa')
  const body = {
    connected: `<p><span class="dot on"></span>Connected as <b>+${esc(w.phone)}</b>. New messages arrive in the Inbox automatically.</p>
      <div><button class="btn danger" id="waOut">Disconnect</button></div>`,
    qr: `<div class="row" style="align-items:flex-start">
        <div class="qr">${w.qr ? `<img src="${w.qr}" alt="WhatsApp QR code">` : '…'}</div>
        <ol class="steps"><li>Open WhatsApp on the phone you want to use</li><li>Tap <b>⋮ / Settings → Linked devices</b></li><li>Tap <b>Link a device</b> and scan this code</li></ol></div>`,
    connecting: `<p class="muted">Connecting… this takes a few seconds.</p>`,
    off: `<p class="small muted" style="margin:0">Link your WhatsApp like WhatsApp Web. Use a spare or WhatsApp Business number. Only reply to people who message you — never blast strangers.</p>
      ${w.error ? `<p class="err">${esc(w.error)}</p>` : ''}
      <div><button class="btn primary" id="waGo">Show QR code</button></div>`,
  }[w.status]
  box.innerHTML = `<h2>WhatsApp</h2>${body}`
  if ($('#waGo')) $('#waGo').onclick = run(async () => { await api('/wa/connect', { body: {} }); setTimeout(renderWaBox, 1500) })
  if ($('#waOut')) $('#waOut').onclick = run(async () => { if (confirm('Disconnect this WhatsApp?')) { await api('/wa/logout', { body: {} }); renderWaBox() } })
  if (w.status === 'qr' || w.status === 'connecting') { clearTimeout(renderWaBox.t); renderWaBox.t = setTimeout(renderWaBox, 4000) }
}

boot().catch((e) => toast(e.message, true))
