# n8n lead follow-up

A human-in-the-loop lead follow-up demo built in n8n: a lead arrives through a web form, a missed call or an optional email inbox; an AI scores it as hot, warm or cold and drafts a reply; Telegram and optionally Slack send a person to an approval form; only an approved response is sent, and the lead, decision and delivery results are logged in Postgres. The demo business, Summit Ridge Heating & Air, is fictional, and its services, area, hours and sign-off are editable in `config/business.json`.

**Video:** the owner's 2-minute walkthrough will be linked here.
<!-- Add the owner's video URL above before publication. -->

## Flow

```mermaid
flowchart LR
    Form[Web form] --> Intake[Validate and save lead]
    Call[Missed-call webhook] --> Intake
    Email[Optional lead inbox] --> Intake
    Intake --> AI[AI scores lead and drafts reply]
    AI --> Notify[Send approval notice to Telegram and optionally Slack]
    Notify --> Approval[Human opens approval form]
    Approval -->|Approve| Send[Send approved email reply]
    Approval -->|Reject| Reject[Record rejection; send nothing]
    AI -->|Invalid reply or provider error| Review[Mark needs_review]
    Send --> Log[(Postgres lead log)]
    Reject --> Log
    Review --> Log
    Notify -->|Wait expires| Expired[Mark expired; send nothing]
    Expired --> Log
```

A submitted form or missed call needs a contact email address for the reply to be sent. Missed-call and other phone-only leads exercise the scoring and approval flow, but this demo does not send SMS. Approved email replies go through the configured SMTP service; by default that is the included Mailpit test inbox, not a real mail provider.

## Requirements

- Docker with the Compose v2 plugin for the application stack.
- Node.js 22 or newer to build the workflows, run unit tests or run the evaluation locally.

## Run it

1. Copy the example environment file:

   ```sh
   cp .env.example .env
   ```

2. In `.env`, replace `N8N_ENCRYPTION_KEY` with a long random value and set `LLM_BASE_URL`, `LLM_API_KEY` and optionally `LLM_MODEL` for an OpenAI-compatible chat-completions endpoint. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` so approval notices have somewhere to go. Replace the sample database and missed-call passwords before using anything beyond a local demo.

3. Start Postgres, Mailpit and n8n:

   ```sh
   docker compose up -d --wait
   ```

4. Open the lead form at `http://localhost:5678/form/lead`, submit a lead, then use the approval link in Telegram. The default reply arrives in Mailpit at `http://localhost:18025`.

Other local endpoints:

- Missed-call webhook (Twilio-shaped, basic auth): `POST http://USER:PASSWORD@localhost:5678/webhook/missed-call`, using `MISSED_CALL_USER` and `MISSED_CALL_PASSWORD` from `.env`.
- n8n editor: `http://localhost:5678`; create the owner account on the first visit.
- Mailpit: `http://localhost:18025`.

To change the business in the demo, edit `config/business.json` and rebuild as described below.

### Optional email leads and Slack

Both are off until configured in `.env`:

- **Email leads:** set `LEADS_IMAP_USER` and `LEADS_IMAP_PASSWORD` (for Gmail, use an app password on a mailbox used only for leads). Auto-replies, bounces, no-reply senders and the business's own address are skipped. Contact-form relays are answered at their `Reply-To` address. Sender authentication reads only the `Authentication-Results` header from `AUTH_RESULTS_SERVER` (default `mx.google.com`), stores `pass`, `fail` or `unknown`, and adds "sender not verified" to approval messages on `fail` without rejecting the lead. Only headers and message text are read; attachments stay on the mail server and never enter n8n. Mail stays unread so it is picked up again after an interruption. A Message-ID, or a deterministic hash when that header is missing, prevents repeated fetches from creating duplicate leads.
- **Slack:** set `SLACK_BOT_TOKEN` (a bot with `chat:write`, invited to the channel) and `SLACK_CHANNEL_ID`. Slack gets the same approval link as Telegram. Each delivery result is saved in the lead's `notify_result`; one working channel keeps the approval flow available. If every configured channel fails, the lead becomes `needs_review` and n8n logs an alert with its lead number. Stored and logged provider errors are redacted.

### Change the workflow

The repository is the source of truth. Edit `workflows/src/` or `src/`, then run:

```sh
npm run build
```

Restart the stack to import the result. **Every start imports and publishes `workflows/dist/` again, overwriting matching workflow IDs, so edits made only in the n8n UI are lost on restart.** This is intentional, not an autosave mechanism; keep changes in Git instead.

Approved replies to email leads include `In-Reply-To` and `References` headers for the original message. Each reply's own Message-ID is stored in `demo.lead_replies`. A later customer response naming any stored reply in `In-Reply-To` or `References` is appended to the original lead's `notes` (capped at 4,000 characters) and announced on the configured channels instead of becoming a new lead. Each handled response ID is stored in `demo.reply_mail`, so fetching the same unread response again adds neither a second note nor a second notice. Replies handled before `demo.reply_mail` existed are announced once more on their first fetch after the upgrade. Mail without those threading headers remains a new lead.

## HTTPS behind a proxy

For a public address, put the stack behind a reverse proxy that terminates HTTPS, protects the n8n editor, rate-limits public endpoints and forwards only those endpoints to port 5678. The included owner guide is [`docs/deploy/traefik.md`](docs/deploy/traefik.md). Do not expose the n8n editor or database directly to the internet.

Set these in `.env`:

- `N8N_PUBLIC_URL`: the public HTTPS URL, for example `https://n8n.example.com/`. Approval links and the missed-call webhook use it.
- `N8N_SECURE_COOKIE=true`: the n8n login cookie is sent over HTTPS only.
- `N8N_PROXY_HOPS=1`: n8n trusts the one proxy in front of it for the client address and protocol.
- `MISSED_CALL_PASSWORD`: a long random password (for example, `openssl rand -hex 24`). With an HTTPS public URL, n8n refuses to start while this is still `change-me`.

The local defaults are `N8N_SECURE_COOKIE=false` and `N8N_PROXY_HOPS=0`.

An approval link stays open for `APPROVAL_WAIT_SECONDS` (default `604800`, seven days). If nobody decides in time, the lead becomes `expired`, Telegram and Slack (if configured) get one short note, and a late submit changes nothing.

If an approved reply cannot be sent, the lead keeps `sent_at` empty, its redacted `send_result` becomes `failed: <reason>`, and the configured channels get one short note. The send is not retried automatically; inspect the failure and send it by hand.

## Tests and evaluation

```sh
npm test                 # unit tests with at least 80% line coverage for src/
npm run e2e:up && npm run e2e && npm run e2e:down   # full stack with fake providers
LLM_BASE_URL=... LLM_API_KEY=... LLM_MODEL=... npm run eval  # 22 labelled leads against a live model
```

The end-to-end stack uses fake LLM, Telegram, Slack and test mail services. Always run `e2e:down` afterward because it removes that test stack's containers and volumes.

To run a second test stack on the same machine, give it its own project name and host ports. Export these in the shell used for every `e2e*` command:

```sh
export COMPOSE_PROJECT_NAME=lead-followup-2 N8N_HOST_PORT=25678 MAILPIT_HOST_PORT=28025 STUB_HOST_PORT=28080 GREENMAIL_HOST_PORT=23025
npm run e2e:up && npm run e2e && npm run e2e:down
```

In CI, `scripts/e2e-env.sh` derives project names and ports from the runner name. Legacy runner names ending in `-1` and `-2` retain their distinct projects and port ranges (21001–21004 and 22001–22004). Another non-empty name, including a GitHub-hosted runner's, uses project `n8n-lead-followup-ci-hosted` and the default ports; an empty name fails. Current GitHub-hosted CI jobs each get their own VM.

Before each end-to-end job, `node scripts/e2e-prune.mjs` removes cancelled CI stacks older than two hours when their compose project name starts with `n8n-lead-followup-ci-`. The npm scripts that invoke Compose all go through `scripts/e2e-compose.sh`.

### Latest recorded evaluation

On 2026-12-03, `glm-5.3-flash` via LiteLLM (Synthetic) scored **20 of 20 labelled leads correctly (100%), with 0 needs_review**. Calls took 3–20 seconds each.

All 20 leads are fictional and written for this repository, and most are clear cases. Treat this as a check that the prompt and parser work on this small set, not as an estimate of production accuracy on unseen leads.

## Limits

- This is a portfolio demo, not a complete CRM, ticketing system or unattended sales agent. A person must approve every reply.
- Scores and drafts can be wrong, biased or inappropriate for a real business. Test with representative leads before relying on them; the 22-case evaluation is not production validation.
- Replies are email only. Phone-only leads are not sent SMS, and a missing or unusable email address needs manual follow-up.
- The local defaults use test SMTP and sample credentials. Public deployment still requires HTTPS, strong secrets, editor authentication, network restrictions and rate limiting; the proxy guide is an example, not a managed deployment.
- Rate limiting belongs to the reverse proxy, not the n8n workflow. Without it, public forms and webhooks have no application-level spam or request throttle.
- Email sender verification depends on a trusted `Authentication-Results` header. Other servers and forged or absent headers are not independently verified by this flow.
- Email attachments are intentionally ignored. Delivery errors need manual handling, and an expired approval cannot be reopened by its old link.
- Keep secrets and personal data out of Git. The included lead data and business details are fictional; any real inbox, API token or customer data is the operator's responsibility.
