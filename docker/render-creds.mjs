// Prints n8n credentials JSON built from env vars. Used by bootstrap.sh only.
// Output goes to a temp file that bootstrap deletes right after import.
const env = process.env;
const need = ['PG_HOST', 'PG_DB', 'PG_USER', 'PG_PASSWORD', 'SMTP_HOST', 'SMTP_PORT', 'MISSED_CALL_USER', 'MISSED_CALL_PASSWORD'];
const missing = need.filter((k) => !env[k]);
if (missing.length) {
  console.error(`render-creds: missing env ${missing.join(', ')}`);
  process.exit(1);
}

const creds = [
  {
    id: 'pgLeads0001',
    name: 'Leads Postgres',
    type: 'postgres',
    data: {
      host: env.PG_HOST,
      port: 5432,
      database: env.PG_DB,
      user: env.PG_USER,
      password: env.PG_PASSWORD,
      ssl: 'disable',
    },
  },
  {
    id: 'smtpOut0001',
    name: 'Outgoing SMTP',
    type: 'smtp',
    data: {
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT),
      user: env.SMTP_USER || '',
      password: env.SMTP_PASSWORD || '',
      secure: env.SMTP_SECURE === 'true',
      disableStartTls: env.SMTP_HOST === 'mailpit',
    },
  },
  {
    id: 'callAuth0001',
    name: 'Missed call basic auth',
    type: 'httpBasicAuth',
    data: { user: env.MISSED_CALL_USER, password: env.MISSED_CALL_PASSWORD },
  },
];

// The lead inbox is optional. Without it, the email-in workflow is not published.
if (env.LEADS_IMAP_USER && env.LEADS_IMAP_PASSWORD) {
  creds.push({
    id: 'imapLeads0001',
    name: 'Lead inbox IMAP',
    type: 'imap',
    data: {
      user: env.LEADS_IMAP_USER,
      password: env.LEADS_IMAP_PASSWORD,
      host: env.LEADS_IMAP_HOST || 'imap.gmail.com',
      port: Number(env.LEADS_IMAP_PORT || 993),
      secure: env.LEADS_IMAP_SECURE !== 'false',
      allowUnauthorizedCerts: false,
    },
  });
}

process.stdout.write(JSON.stringify(creds));
