// Demo data: a made-up business so you can see how everything connects
// before plugging in your real WhatsApp. All rows are marked is_demo = TRUE.
import { q, one, all, setSetting, getSetting } from './db.js'

const PRODUCTS = [
  ['Baking Class (1 day)', 380],
  ['Coffee Workshop', 480],
  ['Cafe Business Bootcamp', 1280],
]
const ADS = [
  ['120000000000000001', 'Ad: Learn baking in 1 day', 0],
  ['120000000000000002', 'Ad: Barista weekend workshop', 1],
  ['120000000000000003', 'Ad: Start your own cafe', 2],
]
const NAMES = [
  'Aisyah', 'Jason Tan', 'Mei Ling', 'Kumar', 'Siti Nur', 'Daniel Lim', 'Wong Kar Yan', 'Farah', 'Ah Hock', 'Priya',
  'Lee Chong', 'Nurul Huda', 'Michelle Ng', 'Ravi', 'Chloe Teo', 'Hafiz', 'Grace Ong', 'Vincent Chua', 'Amira', 'Kelvin Yap',
  'Joanne Lau', 'Azman', 'Sherlyn Koh', 'Bala', 'Yvonne Chin', 'Irfan', 'Rachel Goh', 'Zul', 'Fiona Ho', 'Eric Low',
]
const STAGES = ['New', 'New', 'New', 'Following Up', 'Following Up', 'Potential', 'Won', 'Lost']
const AREAS = ['Central', 'Central', 'Central', 'Northern', 'Southern', 'East Coast', 'East Malaysia']
const TAGS = [[], [], ['VIP'], ['Referral'], [], ['Price sensitive'], []]

// Short conversation scripts. {p} = product name, {price} = price.
const SCRIPTS = [
  [['in', 'Hi, can I know more about {p}?'], ['out', 'Hi {n}! Sure 😊 {p} is RM{price}. Next class is this Saturday 10am. Would you like a seat?'], ['in', 'Where is the location?'], ['out', 'We are at Petaling Jaya, near the LRT. I can send the map 👍']],
  [['in', '你好，我想问 {p} 几时开课？'], ['out', '你好 {n}！下一班是本周六早上10点，学费 RM{price}。要帮你留位吗？'], ['in', '可以分期吗？']],
  [['in', 'Hello, is {p} suitable for beginners?'], ['out', 'Yes! Most of our students are beginners. Everything is hands-on.'], ['in', 'Ok let me check with my husband first']],
  [['in', 'Saya nak tanya pasal {p}'], ['out', 'Hai {n}! {p} RM{price}, kelas hujung minggu ni. Nak saya simpan tempat?'], ['in', 'Ok boleh, saya nak daftar'], ['out', 'Terima kasih! Saya hantar link bayaran ya 🙏'], ['in', 'Dah bayar, terima kasih']],
  [['in', 'Price?']],
  [['in', 'Hi I saw your ad. Got weekday class?'], ['out', 'Hi {n}! Currently weekend only, but we open a weekday class if 6 people sign up. Shall I put you on the list?']],
]

export async function hasDemo() {
  return !!(await one('SELECT 1 FROM leads WHERE is_demo LIMIT 1'))
}

export async function seedDemo() {
  if (await getSetting('demo_seeded')) return // only once; "Clear demo data" won't bring it back
  console.log('[demo] adding demo data…')
  await clearDemo() // in case an earlier attempt stopped half-way
  const productIds = []
  for (const [name, price] of PRODUCTS) {
    productIds.push((await one('INSERT INTO products(name, price, is_demo) VALUES($1,$2,TRUE) RETURNING id', [name, price])).id)
  }
  const adIds = []
  for (const [adId, name, pi] of ADS) {
    adIds.push((await one('INSERT INTO ads(ad_id, name, product_id, is_demo) VALUES($1,$2,$3,TRUE) RETURNING id', [adId, name, productIds[pi]])).id)
  }
  const now = Date.now()
  for (let i = 0; i < NAMES.length; i++) {
    const n = NAMES[i]
    const pi = i % 3
    const fromAd = i % 5 !== 4 // most leads come from ads, some messaged directly
    const startedHoursAgo = 2 + i * 11
    const script = SCRIPTS[i % SCRIPTS.length]
    const stage = script.length >= 5 ? 'Won' : STAGES[i % STAGES.length] === 'Won' ? 'Potential' : STAGES[i % STAGES.length]
    const lead = await one(
      `INSERT INTO leads(phone, jid, name, stage, area, tags, ad_id, ad_title, is_demo, created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9) RETURNING id`,
      [`+60100000${String(i).padStart(3, '0')}`, null, n, stage, AREAS[i % AREAS.length], TAGS[i % TAGS.length],
        fromAd ? adIds[pi] : null, fromAd ? ADS[pi][1] : '', new Date(now - startedHoursAgo * 3600e3)],
    )
    await q('INSERT INTO lead_products(lead_id, product_id, auto) VALUES($1,$2,$3)', [lead.id, productIds[pi], fromAd])
    if (i % 7 === 3) await q('INSERT INTO lead_products(lead_id, product_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [lead.id, productIds[(pi + 2) % 3]])

    let t = now - startedHoursAgo * 3600e3
    let lastIn = null, lastOut = null
    for (const [dir, tpl] of script) {
      t += (5 + (i % 4) * 7) * 60e3
      const body = tpl.replaceAll('{p}', PRODUCTS[pi][0]).replaceAll('{price}', PRODUCTS[pi][1]).replaceAll('{n}', n.split(' ')[0])
      await q('INSERT INTO messages(lead_id, direction, body, sent_by, is_demo, created_at) VALUES($1,$2,$3,$4,TRUE,$5)',
        [lead.id, dir, body, dir === 'in' ? 'lead' : (i % 2 ? 'ai' : 'human'), new Date(t)])
      if (dir === 'in') lastIn = t; else lastOut = t
    }
    // Stage history for the Profile timeline.
    const path = { 'Following Up': ['Following Up'], Potential: ['Following Up', 'Potential'], Won: ['Following Up', 'Potential', 'Won'], Lost: ['Following Up', 'Lost'] }[stage] || []
    let prev = 'New', et = now - startedHoursAgo * 3600e3 + 20 * 60e3
    for (const st of path) {
      et += 40 * 60e3
      await q("INSERT INTO lead_events(lead_id, kind, detail, is_demo, created_at) VALUES($1,'stage',$2,TRUE,$3)", [lead.id, `${prev} → ${st}`, new Date(Math.min(et, now))])
      prev = st
    }
    const unread = script[script.length - 1][0] === 'in' ? 1 : 0
    await q('UPDATE leads SET last_message_at=$2, last_in_at=$3, last_out_at=$4, unread=$5 WHERE id=$1',
      [lead.id, new Date(t), lastIn && new Date(lastIn), lastOut && new Date(lastOut), i < 10 ? unread : 0])

    // Leads whose last message is from them get an AI draft waiting for you.
    const first = n.split(' ')[0], prod = PRODUCTS[pi][0], price = PRODUCTS[pi][1]
    const DRAFTS = {
      1: `可以的 ${first}！${prod} 可以分 2 期，每期 RM${price / 2}。要帮你留本周六的位子吗？`,
      2: `No problem ${first}, take your time 😊 Shall I send you the class photos so you can show him?`,
      3: `Terima kasih ${first}! Bayaran diterima. Jumpa Sabtu ni, 10 pagi 🙏`,
      4: `Hi ${first}! ${prod} is RM${price}, all materials included. Next class is this Saturday 10am – want me to save you a seat? 😊`,
    }
    if (unread && i < 14 && DRAFTS[i % SCRIPTS.length]) {
      await q('INSERT INTO ai_drafts(lead_id, kind, body, tokens, is_demo) VALUES($1,$2,$3,$4,TRUE)', [lead.id, 'reply', DRAFTS[i % SCRIPTS.length], 1800])
    }
  }
  // Two finished broadcasts so you can see the history.
  for (const [name, body, days] of [
    ['Weekend class promo', 'Hi {{name}}! This Saturday\'s baking class has 3 seats left. Reply YES to book 🎂', 8],
    ['Bootcamp reminder', 'Hi {{name}}, the Cafe Business Bootcamp starts next month. Want the full schedule?', 2],
  ]) {
    // Only leads who already existed on the broadcast date.
    const leads = await all("SELECT id FROM leads WHERE is_demo AND created_at < NOW() - ($1 || ' days')::interval ORDER BY id", [String(days + 0.5)])
    const b = await one(`INSERT INTO broadcasts(name, body, filters, interval_sec, status, is_demo, created_at)
                         VALUES($1,$2,'{}',60,'done',TRUE,$3) RETURNING id`, [name, body, new Date(now - days * 864e5)])
    for (const l of leads) {
      await q("INSERT INTO broadcast_recipients(broadcast_id, lead_id, status, sent_at) VALUES($1,$2,'sent',$3)", [b.id, l.id, new Date(now - days * 864e5)])
    }
  }
  await setSetting('business_name', 'Demo Baking Academy')
  await setSetting('knowledge_base', [
    'Location: Petaling Jaya, 5 min walk from LRT.',
    'Classes run Saturday 10am–5pm. Weekday class opens when 6 people sign up.',
    'All materials included. Beginners welcome.',
    'Instalment: 2 payments allowed. Refund: full refund up to 7 days before class.',
  ].join('\n'))
  await setSetting('demo_seeded', true)
}

export async function clearDemo() {
  await q('DELETE FROM broadcasts WHERE is_demo')
  await q('DELETE FROM leads WHERE is_demo') // messages, drafts, products-of-interest are removed with them
  await q('DELETE FROM ads WHERE is_demo')
  await q('DELETE FROM products WHERE is_demo')
  await setSetting('business_name', 'My Business')
  await setSetting('knowledge_base', '')
}
