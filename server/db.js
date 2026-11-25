// Database connection + settings helpers.
import pg from 'pg'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is missing. On Railway: add a Postgres database and set DATABASE_URL=${{Postgres.DATABASE_URL}} on this service.')
  process.exit(1)
}

const isLocal = /localhost|127\.0\.0\.1|\.railway\.internal/.test(process.env.DATABASE_URL)
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: 5,
})

export const q = (text, params) => pool.query(text, params)
export const one = async (text, params) => (await pool.query(text, params)).rows[0] || null
export const all = async (text, params) => (await pool.query(text, params)).rows

export async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8')
  await pool.query(sql)
}

// ---- Settings (one row per key, stored as JSON) ----
export const DEFAULTS = {
  // AI Agent
  ai_enabled: false,            // master switch
  ai_mode: 'draft',             // draft = you press Send; auto = AI sends by itself
  ai_provider: 'grok',          // grok | claude | openai | gemini
  ai_model: '',                 // empty = provider default
  ai_keys: {},                  // { grok: 'xai-...', claude: 'sk-ant-...', ... }
  ai_wait_sec: 45,              // wait for the lead to finish typing before replying
  ai_human_pause_h: 12,         // if a person replied recently, AI does not auto-send
  ai_daily_cap: 80,             // max automatic sends per day
  business_name: 'My Business',
  ai_persona: 'You are a friendly sales assistant. Reply in the same language the customer uses. Keep replies short (1-3 sentences), like a real person on WhatsApp. Never invent prices, dates or promises that are not in the knowledge base. If you do not know, say a colleague will follow up.',
  knowledge_base: '',
  // Follow-ups
  followup_enabled: false,
  followup_mode: 'draft',       // draft | auto
  followup_days: [2, 5, 10],    // days after OUR last message with no reply
  send_hours: [9, 21],          // only send between these hours (local time)
  timezone: 'Asia/Kuala_Lumpur',
  // Leads
  stages: ['New', 'Following Up', 'Potential', 'Won', 'Lost'],
  areas: ['Central', 'Northern', 'Southern', 'East Coast', 'East Malaysia'],
  // Grok Bot connection (server/botlink.js) — off until you turn it on in Settings
  bot_enabled: false,
  bot_wake_url: '',             // your bot's webhook URL (https://...)
  bot_wake_key: '',             // the webhook's secret key
  bot_token_hash: '',           // fingerprint of the token your bot uses for /api/bot (the token itself is never stored)
  // Login
  session_secret: null,
}

export async function getSetting(key) {
  const row = await one('SELECT value FROM settings WHERE key=$1', [key])
  return row ? row.value : DEFAULTS[key]
}
export async function getSettings(keys = Object.keys(DEFAULTS)) {
  const rows = await all('SELECT key, value FROM settings WHERE key = ANY($1)', [keys])
  const out = {}
  for (const k of keys) out[k] = DEFAULTS[k]
  for (const r of rows) out[r.key] = r.value
  return out
}
export async function setSetting(key, value) {
  await q(
    'INSERT INTO settings(key, value) VALUES($1, $2::jsonb) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value',
    [key, JSON.stringify(value)],
  )
}
