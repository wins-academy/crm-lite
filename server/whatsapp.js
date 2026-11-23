// WhatsApp connection (scan a QR code, like WhatsApp Web).
// Uses Baileys, an UNOFFICIAL library: use a spare/business number, and only
// message people who talked to you first. Mass-messaging strangers gets numbers banned.
import makeWASocket, {
  BufferJSON, initAuthCreds, proto, DisconnectReason,
  fetchLatestBaileysVersion, makeCacheableSignalKeyStore,
} from 'baileys'
import pino from 'pino'
import crypto from 'node:crypto'
import QRCode from 'qrcode'
import { q, all } from './db.js'
import { bus } from './bus.js'

const logger = pino({ level: 'silent' })
export const wa = { status: 'off', qr: null, phone: '', sock: null, error: '' }
let onInbound = async () => {}
export function setInboundHandler(fn) { onInbound = fn }

// ---- Store WhatsApp login keys in Postgres (survives redeploys) ----
async function dbAuthState() {
  const read = async (key) => {
    const rows = await all('SELECT value FROM wa_auth WHERE key=$1', [key])
    return rows[0] ? JSON.parse(rows[0].value, BufferJSON.reviver) : null
  }
  const write = (key, val) => q(
    'INSERT INTO wa_auth(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',
    [key, JSON.stringify(val, BufferJSON.replacer)],
  )
  const creds = (await read('creds')) || initAuthCreds()
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {}
          for (const id of ids) {
            let v = await read(`${type}-${id}`)
            if (v && type === 'app-state-sync-key') v = proto.Message.AppStateSyncKeyData.fromObject(v)
            out[id] = v
          }
          return out
        },
        set: async (data) => {
          for (const type in data) {
            for (const id in data[type]) {
              const v = data[type][id]
              if (v) await write(`${type}-${id}`, v)
              else await q('DELETE FROM wa_auth WHERE key=$1', [`${type}-${id}`])
            }
          }
        },
      },
    },
    saveCreds: () => write('creds', creds),
  }
}

function setStatus(patch) {
  Object.assign(wa, patch)
  bus.emit('event', { type: 'wa', status: wa.status, phone: wa.phone })
}

let retries = 0
let stopping = false
const ownIds = new Set() // ids of messages we are sending right now (skip their echo)
export async function startWhatsApp() {
  if (wa.sock) return
  setStatus({ status: 'connecting', error: '' })
  const { state, saveCreds } = await dbAuthState()
  let version
  try { ({ version } = await fetchLatestBaileysVersion()) } catch {}
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    markOnlineOnConnect: false,
    browser: ['CRM Lite', 'Chrome', '1.0'],
  })
  wa.sock = sock
  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) setStatus({ status: 'qr', qr: await QRCode.toDataURL(qr, { width: 320, margin: 2 }) })
    if (connection === 'open') {
      retries = 0
      setStatus({ status: 'connected', qr: null, phone: (sock.user?.id || '').split(':')[0] })
      console.log('[whatsapp] connected as', wa.phone)
    }
    if (connection === 'close') {
      wa.sock = null
      if (stopping) return
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        await q('DELETE FROM wa_auth')
        setStatus({ status: 'off', qr: null, phone: '', error: 'Logged out from phone. Scan again to reconnect.' })
        return
      }
      retries++
      setStatus({ status: 'connecting', qr: null })
      setTimeout(() => startWhatsApp().catch(console.error), Math.min(30000, 2000 * retries))
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid || ''
        if (!jid || /@(g\.us|broadcast|newsletter)$/.test(jid)) continue // skip groups/status
        const text = extractText(msg.message)
        if (!text) continue
        if (msg.key.id && ownIds.has(msg.key.id)) continue // echo of a message the CRM just sent
        // New WhatsApp versions hide numbers behind "@lid"; find the real number.
        let pnJid = [msg.key.senderPn, msg.key.participantPn, msg.key.remoteJidAlt, jid]
          .find((j) => j && j.endsWith('@s.whatsapp.net'))
        if (!pnJid && jid.endsWith('@lid')) {
          try { pnJid = await sock.signalRepository.lidMapping.getPNForLID(jid) } catch {}
        }
        await onInbound({
          jid,
          phone: pnJid ? '+' + pnJid.split('@')[0].split(':')[0] : null, // null = number hidden, match by jid
          name: msg.key.fromMe ? '' : (msg.pushName || ''),
          text,
          fromMe: !!msg.key.fromMe,
          waId: msg.key.id,
          at: new Date((Number(msg.messageTimestamp) || Date.now() / 1000) * 1000),
          ad: extractAd(msg.message),
        })
      } catch (e) { console.error('[whatsapp] inbound error', e.message) }
    }
  })
}

// Close the connection without logging out (used when the server restarts).
export async function stopWhatsApp() {
  stopping = true
  try { wa.sock?.end(undefined) } catch {}
  wa.sock = null
}

export async function logoutWhatsApp() {
  try { await wa.sock?.logout() } catch {}
  wa.sock = null
  await q('DELETE FROM wa_auth')
  setStatus({ status: 'off', qr: null, phone: '', error: '' })
}

export async function sendWhatsApp(jid, text) {
  if (wa.status !== 'connected' || !wa.sock) throw new Error('WhatsApp is not connected. Go to Settings → WhatsApp and scan the QR code.')
  const id = '3EB0' + crypto.randomBytes(8).toString('hex').toUpperCase()
  ownIds.add(id)
  setTimeout(() => ownIds.delete(id), 60e3)
  const r = await wa.sock.sendMessage(jid, { text }, { messageId: id })
  return r?.key?.id || id
}

// Have we ever scanned before? Then reconnect automatically on start.
export async function hasSavedLogin() {
  return (await all("SELECT 1 FROM wa_auth WHERE key='creds'")).length > 0
}

function extractText(m) {
  if (!m) return ''
  if (m.ephemeralMessage) return extractText(m.ephemeralMessage.message)
  if (m.viewOnceMessage) return extractText(m.viewOnceMessage.message)
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption
    || m.videoMessage?.caption || m.documentMessage?.caption
    || (m.imageMessage ? '[photo]' : '') || (m.audioMessage ? '[voice message]' : '')
    || (m.videoMessage ? '[video]' : '') || (m.documentMessage ? '[document]' : '')
    || (m.stickerMessage ? '[sticker]' : '') || ''
}

// Click-to-WhatsApp ads attach the ad info to the first message.
function extractAd(m) {
  if (!m) return null
  for (const v of Object.values(m)) {
    const ci = v && typeof v === 'object' ? v.contextInfo : null
    const ar = ci?.externalAdReply
    if (ar) return { sourceId: String(ar.sourceId || ''), title: ar.title || ar.body || 'Facebook ad', url: ar.sourceUrl || '' }
  }
  return null
}
