-- Lead log for the demo. n8n keeps its own tables in the public schema.
CREATE SCHEMA IF NOT EXISTS demo;

CREATE TABLE IF NOT EXISTS demo.leads (
  id           BIGSERIAL PRIMARY KEY,
  source       TEXT NOT NULL CHECK (source IN ('form', 'missed_call')),
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  name         TEXT,
  email        TEXT,
  phone        TEXT,
  message      TEXT,
  external_id  TEXT,
  priority     TEXT CHECK (priority IN ('hot', 'warm', 'cold')),
  reason       TEXT,
  draft        TEXT,
  status       TEXT NOT NULL DEFAULT 'new'
               CHECK (status IN ('new', 'awaiting_approval', 'needs_review', 'approved', 'rejected')),
  decision     TEXT CHECK (decision IN ('approve', 'reject')),
  decided_at   TIMESTAMPTZ,
  sent_at      TIMESTAMPTZ,
  send_result  TEXT,
  notify_result TEXT,
  sender_auth  TEXT NOT NULL DEFAULT 'unknown'
);

-- A retried missed-call webhook (same CallSid) must not make a second lead.
CREATE UNIQUE INDEX IF NOT EXISTS leads_external_id_key
  ON demo.leads (external_id) WHERE external_id IS NOT NULL;

-- Branch 2: email leads. Safe to run again on an existing database.
ALTER TABLE demo.leads ADD COLUMN IF NOT EXISTS subject TEXT;
-- Customer responses to outgoing replies are appended here, not saved as new leads.
ALTER TABLE demo.leads ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE demo.leads ADD COLUMN IF NOT EXISTS notify_result TEXT;
ALTER TABLE demo.leads ADD COLUMN IF NOT EXISTS sender_auth TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE demo.leads DROP CONSTRAINT IF EXISTS leads_sender_auth_check;
ALTER TABLE demo.leads ADD CONSTRAINT leads_sender_auth_check
  CHECK (sender_auth IN ('pass', 'fail', 'unknown'));
ALTER TABLE demo.leads DROP CONSTRAINT IF EXISTS leads_source_check;
ALTER TABLE demo.leads ADD CONSTRAINT leads_source_check
  CHECK (source IN ('form', 'missed_call', 'email'));

-- Epic 3: a lead whose approval wait times out becomes 'expired'.
ALTER TABLE demo.leads DROP CONSTRAINT IF EXISTS leads_status_check;
ALTER TABLE demo.leads ADD CONSTRAINT leads_status_check
  CHECK (status IN ('new', 'awaiting_approval', 'needs_review', 'approved', 'rejected', 'expired'));

-- Every outgoing reply keeps its own Message-ID for threading later responses.
CREATE TABLE IF NOT EXISTS demo.lead_replies (
  lead_id     BIGINT NOT NULL REFERENCES demo.leads(id) ON DELETE CASCADE,
  message_id  TEXT NOT NULL UNIQUE
);

-- Lead mail stays unread and is fetched again; a customer reply is handled once.
CREATE TABLE IF NOT EXISTS demo.reply_mail (
  external_id  TEXT PRIMARY KEY,
  lead_id      BIGINT NOT NULL REFERENCES demo.leads(id) ON DELETE CASCADE
);
