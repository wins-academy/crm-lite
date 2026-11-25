// Everything that happens when a message comes in or goes out.
import { q, one } from './db.js'
import { bus } from './bus.js'
import { sendWhatsApp } from './whatsapp.js'

// A WhatsApp message arrived (from the lead, or typed by you on your phone).
export async function recordInbound({ jid, phone, name, text, fromMe, waId, at, ad, isDemo = false }) {
  if (waId && await one('SELECT 1 FROM messages WHERE wa_id=$1', [waId])) return null // already saved (echo of our own send)

  // Find the lead by phone number; if WhatsApp hid the number (@lid), by chat id.
  let lead = phone ? await one('SELECT * FROM leads WHERE phone=$1', [phone]) : null
  if (!lead && jid) lead = await one('SELECT * FROM leads WHERE jid=$1', [jid])
  if (lead && phone && lead.phone.startsWith('lid:')) {
    await q('UPDATE leads SET phone=$2 WHERE id=$1', [lead.id, phone]) // number now known
    lead.phone = phone
  }
  if (!lead) {
    if (fromMe) return null // you messaged someone who isn't a lead: ignore (this CRM only tracks people who contacted you)
    const ph = phone || 'lid:' + String(jid).split('@')[0] // number hidden by WhatsApp
    lead = await one('INSERT INTO leads(phone, jid, name, is_demo) VALUES($1,$2,$3,$4) ON CONFLICT(phone) DO UPDATE SET jid=EXCLUDED.jid RETURNING *', [ph, jid, name || '', isDemo])
  } else if (!fromMe && (name && !lead.name)) {
    await q('UPDATE leads SET name=$2 WHERE id=$1', [lead.id, name])
  }
  if (jid && jid !== lead.jid) await q('UPDATE leads SET jid=$2 WHERE id=$1', [lead.id, jid])

  // Came from a Click-to-WhatsApp ad? Remember the ad and auto-pick its product.
  if (ad && !lead.ad_id) {
    let adRow = ad.sourceId
      ? await one('SELECT * FROM ads WHERE ad_id=$1', [ad.sourceId])
      : await one('SELECT * FROM ads WHERE ad_id IS NULL AND name=$1', [ad.title])
    if (!adRow) adRow = await one('INSERT INTO ads(ad_id, name) VALUES($1,$2) ON CONFLICT(ad_id) DO UPDATE SET ad_id=EXCLUDED.ad_id RETURNING *', [ad.sourceId || null, ad.title])
    await q('UPDATE leads SET ad_id=$2, ad_title=$3 WHERE id=$1', [lead.id, adRow.id, ad.title])
    if (adRow.product_id) {
      await q('INSERT INTO lead_products(lead_id, product_id, auto) VALUES($1,$2,TRUE) ON CONFLICT DO NOTHING', [lead.id, adRow.product_id])
    }
  }

  await q(
    'INSERT INTO messages(lead_id, direction, body, sent_by, wa_id, created_at, is_demo) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (wa_id) DO NOTHING',
    [lead.id, fromMe ? 'out' : 'in', text, fromMe ? 'human' : 'lead', waId, at || new Date(), lead.is_demo],
  )
  if (fromMe) {
    await q('UPDATE leads SET last_message_at=$2, last_out_at=$2, human_out_at=$2 WHERE id=$1', [lead.id, at])
  } else {
    await q(
      `UPDATE leads SET last_message_at=$2, last_in_at=$2, unread=unread+1, followups_sent=0,
         stage = CASE WHEN stage='Lost' THEN 'Following Up' ELSE stage END WHERE id=$1`,
      [lead.id, at],
    )
  }
  bus.emit('event', { type: 'message', leadId: lead.id })
  return { leadId: lead.id, fromMe }
}

// Send a message to a lead through WhatsApp and save it.
// sentBy: human | ai | followup | broadcast | bot (your Grok Bot, through server/botlink.js)
// Returns the WhatsApp message id (null for demo leads).
export async function sendToLead(leadId, text, sentBy = 'human') {
  const lead = await one('SELECT * FROM leads WHERE id=$1', [leadId])
  if (!lead) throw new Error('Lead not found')
  let waId = null
  if (lead.is_demo) {
    // Demo leads are fake people: we pretend to send so you can try every button safely.
  } else {
    waId = await sendWhatsApp(lead.jid || `${lead.phone.replace('+', '')}@s.whatsapp.net`, text)
  }
  await q('INSERT INTO messages(lead_id, direction, body, sent_by, wa_id, is_demo) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (wa_id) DO NOTHING',
    [leadId, 'out', text, sentBy, waId, lead.is_demo])
  // A person (or your own Grok Bot) replied: the CRM's AI Agent pauses for this lead.
  const human = sentBy === 'human' || sentBy === 'bot' ? ', human_out_at=NOW()' : ''
  await q(`UPDATE leads SET last_message_at=NOW(), last_out_at=NOW(), unread=0 ${human},
           stage = CASE WHEN stage='New' THEN 'Following Up' ELSE stage END WHERE id=$1`, [leadId])
  bus.emit('event', { type: 'message', leadId })
  return waId
}
