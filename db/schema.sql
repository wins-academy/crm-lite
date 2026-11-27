-- CRM Lite database schema. Runs automatically on every start (safe to re-run).
-- How the tables connect:
--   ads.product_id      -> which product an ad sells
--   leads.ad_id         -> which ad brought this lead in (Click to WhatsApp)
--   lead_products       -> products a lead is interested in (lead value = sum of prices)
--   messages.lead_id    -> the WhatsApp conversation of a lead
--   ai_drafts.lead_id   -> AI replies / follow-ups waiting for you
--   broadcast_recipients-> who received which broadcast
--   lead_events         -> history of a lead (stage changes) for the Profile timeline
--   bot_wake_log        -> each call that woke your Grok Bot (lead ids + result only, no text)

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  price      NUMERIC(12,2) NOT NULL DEFAULT 0,
  is_demo    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ads (
  id         SERIAL PRIMARY KEY,
  ad_id      TEXT UNIQUE,              -- Meta ad id (sourceId from Click to WhatsApp)
  name       TEXT NOT NULL,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  is_demo    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS leads (
  id              SERIAL PRIMARY KEY,
  phone           TEXT UNIQUE NOT NULL,
  jid             TEXT,                -- WhatsApp chat id used to reply
  name            TEXT NOT NULL DEFAULT '',
  stage           TEXT NOT NULL DEFAULT 'New',
  area            TEXT NOT NULL DEFAULT '',
  tags            TEXT[] NOT NULL DEFAULT '{}',
  notes           TEXT NOT NULL DEFAULT '',
  ad_id           INTEGER REFERENCES ads(id) ON DELETE SET NULL,
  ad_title        TEXT NOT NULL DEFAULT '',
  unread          INTEGER NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  last_in_at      TIMESTAMPTZ,         -- last message FROM the lead
  last_out_at     TIMESTAMPTZ,         -- last message FROM us
  human_out_at    TIMESTAMPTZ,         -- last message typed by a person (not AI)
  followups_sent  INTEGER NOT NULL DEFAULT 0,
  is_demo         BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lead_products (
  lead_id    INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  auto       BOOLEAN NOT NULL DEFAULT FALSE,  -- TRUE = picked automatically from the ad
  PRIMARY KEY (lead_id, product_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id         SERIAL PRIMARY KEY,
  lead_id    INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  direction  TEXT NOT NULL CHECK (direction IN ('in','out')),
  body       TEXT NOT NULL,
  sent_by    TEXT NOT NULL DEFAULT 'lead',   -- lead | human | ai | followup | broadcast
  wa_id      TEXT UNIQUE,
  is_demo    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS messages_lead_idx ON messages(lead_id, created_at);

CREATE TABLE IF NOT EXISTS ai_drafts (
  id         SERIAL PRIMARY KEY,
  lead_id    INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'reply',  -- reply | followup
  body       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending', -- pending | sent | ignored
  tokens     INTEGER NOT NULL DEFAULT 0,
  is_demo    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS broadcasts (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  body         TEXT NOT NULL,
  filters      JSONB NOT NULL DEFAULT '{}',
  interval_sec INTEGER NOT NULL DEFAULT 60,
  status       TEXT NOT NULL DEFAULT 'sending', -- sending | paused | done
  is_demo      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS broadcast_recipients (
  broadcast_id INTEGER NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
  lead_id      INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'queued', -- queued | sent | failed
  sent_at      TIMESTAMPTZ,
  PRIMARY KEY (broadcast_id, lead_id)
);

-- WhatsApp login keys (so you don't need to re-scan after every deploy)
CREATE TABLE IF NOT EXISTS wa_auth (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- History of changes on a lead (stage changes, product changes…), shown on the lead Profile timeline
CREATE TABLE IF NOT EXISTS lead_events (
  id         SERIAL PRIMARY KEY,
  lead_id    INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,            -- stage | created
  detail     TEXT NOT NULL DEFAULT '',
  is_demo    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS lead_events_lead_idx ON lead_events(lead_id, created_at);

-- Grok Bot wake (server/botlink.js): added later, so existing databases get it too.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS bot_woken_at TIMESTAMPTZ;  -- last customer message the bot was woken for
CREATE TABLE IF NOT EXISTS bot_wake_log (
  id       SERIAL PRIMARY KEY,
  at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source   TEXT NOT NULL,                 -- live | sweep
  lead_ids INTEGER[] NOT NULL DEFAULT '{}',
  result   TEXT NOT NULL                  -- ok | retry_500 | refused_401 | gave_up | skipped_cap
);
CREATE INDEX IF NOT EXISTS bot_wake_log_at_idx ON bot_wake_log(at);
