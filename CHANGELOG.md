# Changelog

## Unreleased

- Rewrite the public README with a Mermaid flow diagram, complete local and HTTPS setup guidance, test instructions and the recorded evaluation, explicit limits, a video placeholder; technical debt stays in the private planning repo; document that restarts overwrite n8n UI edits. (epic 2)

- HTTPS behind a proxy: `N8N_SECURE_COOKIE` (default `false`) and `N8N_PROXY_HOPS` (default `0`) are read from `.env`, and n8n refuses to start with an `https://` `N8N_PUBLIC_URL` while `MISSED_CALL_PASSWORD` is still `change-me`. LAN setups are unchanged. (epic 2)
- Add an owner-run Traefik configuration and `curl` checklist for publishing `n8n.example.com`: Authelia protects the editor, only the lead, missed-call and waiting-approval endpoints are public, approval signatures are checked, and one per-client rate limit covers all public routes. (epic 2)
- CI runs on GitHub-hosted runners (`ubuntu-latest`) again. `scripts/e2e-env.sh` gives a runner name not ending in `-1` or `-2` the default ports and project `n8n-lead-followup-ci-hosted`; an empty name still fails. (epic 2)

- A customer reply mail fetched again (it stays unread) no longer appends the same note or sends the same Telegram and Slack reply notice again; handled reply IDs are recorded in `demo.reply_mail`. Replies handled before this version were never recorded, so each is appended and announced once more on its first fetch after the upgrade, then never again. A re-fetched lead mail or retried missed call that is already saved no longer reaches the AI or sends a blank `New lead #undefined` notice. (epic 3)
- Clean lead text: HTML-only email decodes common named and numeric entities (`&amp;`, `&#39;`, `&eacute;`), U+2028, U+2029 and U+0085 are removed, and a phone extension ("ext 5", "x5") no longer joins the number. (epic 4)
- Send SMS drafts over 300 characters to review and prepend fixed evacuation advice for gas, CO, smoke, burning-smell and spark leads whenever the model omits it, including outside the service area. (epic 4)
- Cut the sender's signature (a `-- ` block, a "Sent from my ..." footer, or a closing contact block that repeats the sender's name or address) from the message the AI scores, so a city in a signature no longer decides the score; the lead row keeps the full text. (epic 4)
- Record trusted SPF, DKIM and DMARC sender authentication on email leads and warn in approval messages only when it fails. (epic 4)
- Keep lead email unread so n8n picks it up again after an interruption; Message-IDs and deterministic fallback IDs for mail without one prevent duplicate leads on repeated fetches. (epic 3)
- Thread approved email replies under the customer's original message and record each reply's Message-ID in `demo.lead_replies`.
- Attach customer replies to any stored outgoing reply to the original lead's capped notes and notify the configured channels instead of creating another lead. (epic 4)
- Record Telegram and Slack approval delivery results on each lead, redact provider errors, and mark leads `needs_review` with a lead-numbered log alert when no configured channel delivers the message. (epic 3)
- Expire a lead whose approval wait times out (`APPROVAL_WAIT_SECONDS`, default 7 days): its status becomes `expired`, the channels get one short note through the checked delivery path, and a late submit changes nothing. (epic 3)
- Record a failed email send instead of stopping silently: the lead's `send_result` becomes `failed: <reason>` (redacted), `sent_at` stays empty, and the channels get one note with the lead number through the checked delivery path. (epic 3)
- Show the real LLM error on needs_review leads: when the `Ask AI` call fails, Telegram and Slack say `LLM error <status>: <message>` (redacted) instead of "empty model reply". (epic 3)
