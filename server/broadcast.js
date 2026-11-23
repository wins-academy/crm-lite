// Broadcast (drip mode): sends ONE message every N seconds to lower the risk of a ban.
// Only people who have messaged you before can be selected. This is not for cold blasting.
import { q, one, all } from './db.js'
import { sendToLead } from './leads.js'
import { inSendHours } from './agent.js'
import { wa } from './whatsapp.js'

// filters: { stages:[], tags:[], products:[], areas:[], exclude_broadcasts:[], exclude_days: 7 }
export async function matchLeads(f = {}) {
  const where = ['l.last_in_at IS NOT NULL'] // must have talked to you
  const p = []
  const add = (sql, v) => { p.push(v); where.push(sql.replace('$?', '$' + p.length)) }
  if (f.stages?.length) add('l.stage = ANY($?)', f.stages)
  if (f.tags?.length) add('l.tags && $?', f.tags)
  if (f.areas?.length) add('l.area = ANY($?)', f.areas)
  if (f.products?.length) add('EXISTS (SELECT 1 FROM lead_products lp WHERE lp.lead_id=l.id AND lp.product_id = ANY($?))', f.products.map(Number))
  if (f.exclude_broadcasts?.length) add('NOT EXISTS (SELECT 1 FROM broadcast_recipients r WHERE r.lead_id=l.id AND r.broadcast_id = ANY($?))', f.exclude_broadcasts.map(Number))
  if (Number(f.exclude_days) > 0) {
    add(`NOT EXISTS (SELECT 1 FROM broadcast_recipients r WHERE r.lead_id=l.id AND r.status='sent' AND r.sent_at > NOW() - ($? || ' days')::interval)`, String(Number(f.exclude_days)))
  }
  return all(`SELECT l.id, l.name, l.phone FROM leads l WHERE ${where.join(' AND ')} ORDER BY l.id`, p)
}

export async function createBroadcast({ name, body, filters, interval_sec }) {
  const leads = await matchLeads(filters)
  if (!leads.length) throw new Error('No leads match these filters.')
  const b = await one('INSERT INTO broadcasts(name, body, filters, interval_sec) VALUES($1,$2,$3,$4) RETURNING *',
    [name || 'Untitled', body, filters, Math.max(20, Number(interval_sec) || 60)])
  for (const l of leads) await q('INSERT INTO broadcast_recipients(broadcast_id, lead_id) VALUES($1,$2)', [b.id, l.id])
  return { ...b, recipients: leads.length }
}

let busy = false
export async function broadcastTick() {
  if (busy) return
  busy = true
  try {
    // A send that was cut off by a restart: mark it failed instead of leaving it stuck.
    await q("UPDATE broadcast_recipients SET status='failed' WHERE status='sending' AND sent_at < NOW() - INTERVAL '5 minutes'")
    const list = await all("SELECT * FROM broadcasts WHERE status='sending' ORDER BY id")
    for (const b of list) {
      const last = await one("SELECT MAX(sent_at) AS t FROM broadcast_recipients WHERE broadcast_id=$1", [b.id])
      if (last.t && Date.now() - new Date(last.t) < b.interval_sec * 1000) continue
      const peek = await one(`SELECT l.is_demo FROM broadcast_recipients r JOIN leads l ON l.id=r.lead_id
                              WHERE r.broadcast_id=$1 AND r.status='queued' ORDER BY r.lead_id LIMIT 1`, [b.id])
      if (!peek) {
        if (!(await one("SELECT 1 FROM broadcast_recipients WHERE broadcast_id=$1 AND status='sending'", [b.id]))) {
          await q("UPDATE broadcasts SET status='done' WHERE id=$1", [b.id])
        }
        continue
      }
      if (!peek.is_demo && (wa.status !== 'connected' || !(await inSendHours()))) continue // wait
      // Claim one recipient first, so two copies of the server can never send the same message twice.
      const next = await one(`UPDATE broadcast_recipients r SET status='sending', sent_at=NOW()
        FROM leads l WHERE l.id=r.lead_id AND (r.broadcast_id, r.lead_id) = (
          SELECT broadcast_id, lead_id FROM broadcast_recipients WHERE broadcast_id=$1 AND status='queued'
          ORDER BY lead_id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING r.lead_id, l.name, l.is_demo`, [b.id])
      if (!next) continue
      const text = b.body.replaceAll('{{name}}', next.name || 'there')
      try {
        await sendToLead(next.lead_id, text, 'broadcast')
        await q("UPDATE broadcast_recipients SET status='sent', sent_at=NOW() WHERE broadcast_id=$1 AND lead_id=$2", [b.id, next.lead_id])
      } catch (e) {
        console.error('[broadcast] send failed:', e.message)
        if (!next.is_demo && wa.status !== 'connected') {
          // WhatsApp dropped: put this person back in the queue and try again when it reconnects.
          await q("UPDATE broadcast_recipients SET status='queued', sent_at=NULL WHERE broadcast_id=$1 AND lead_id=$2", [b.id, next.lead_id])
        } else {
          await q("UPDATE broadcast_recipients SET status='failed', sent_at=NOW() WHERE broadcast_id=$1 AND lead_id=$2", [b.id, next.lead_id])
        }
      }
    }
  } finally { busy = false }
}
