# Publish n8n through Traefik

This exposes `n8n.example.com` through the existing Traefik proxy. The n8n editor and every path not explicitly listed as public stay behind Authelia. Only `/webhook/`, `/form/` and `/form-waiting/` bypass Authelia.

The missed-call webhook still requires its n8n basic-auth credential, and a waiting-approval form still requires its valid n8n signature. The public rate limit is an additional control, not a replacement for either one.

## Owner prerequisites

- Finish every old pending approval (approve or reject it), or cancel its waiting n8n execution, **before** setting the public base URL. Do not carry old waiting executions into the cutover.
- Run n8n 3.4.3 and make `http://<n8n-host>:5678` reachable from `<proxy-host>`. Keep port 5678 available only to the proxy and trusted management networks, not to the public internet.
- Point the public DNS `A` and/or `AAAA` record for `n8n.example.com` at `<proxy-host>`. Publish only address families on which the proxy actually accepts public HTTPS traffic.
- Arrange a TLS certificate covering `n8n.example.com`, using either the existing certificate resolver or the existing wildcard certificate.
- Copy the HTTPS entrypoint, Authelia middleware and TLS resolver names from the live `dynamic.yml`. Provider suffixes such as `@docker` are part of a middleware name and must be retained.
- When making the application cutover, set `N8N_PUBLIC_URL=https://n8n.example.com/` so newly issued approval links use the public URL. The old pending approvals must already be finished or retired as described above.

## Add the dynamic configuration

Replace these placeholders before applying the configuration:

| Placeholder | Value to copy or supply |
| --- | --- |
| `<https-entrypoint>` | The existing public HTTPS entrypoint in the live `dynamic.yml` |
| `<authelia-middleware>` | The existing Authelia middleware, including any provider suffix |
| `<tls-cert-resolver>` | The existing resolver that can issue the `n8n.example.com` certificate |
| `<n8n-host>` | The n8n host address reachable from the proxy |

```yaml
http:
  routers:
    # Public lead and approval endpoints share one rate-limit bucket per client.
    n8n-public:
      rule: Host(`n8n.example.com`) && (PathPrefix(`/webhook/`) || PathPrefix(`/form/`) || PathPrefix(`/form-waiting/`))
      priority: 200
      service: n8n
      entryPoints:
      - <https-entrypoint>
      middlewares:
      - n8n-public-ratelimit
      tls:
        certResolver: <tls-cert-resolver>

    # The editor and every other path require Authelia.
    n8n-editor:
      rule: Host(`n8n.example.com`)
      priority: 100
      service: n8n
      entryPoints:
      - <https-entrypoint>
      middlewares:
      - <authelia-middleware>
      tls:
        certResolver: <tls-cert-resolver>

  services:
    n8n:
      loadBalancer:
        servers:
        - url: http://<n8n-host>:5678

  middlewares:
    n8n-public-ratelimit:
      rateLimit:
        average: 5
        period: 1m
        burst: 10
        sourceCriterion:
          ipStrategy:
            depth: 0
            ipv6Subnet: 64
```

Merge the routers, service and middleware into the corresponding existing `http` sections on `<proxy-host>`; do not add a second top-level `http` mapping or replace unrelated routes. If the live wildcard setup omits `certResolver` on comparable routers, use the same `tls` settings here instead of adding a resolver. Apply and reload the file through the proxy host's normal Traefik file-provider process, then check the Traefik log for configuration errors.

The higher priority makes `n8n-public` win only for its three path prefixes. The trailing slashes are intentional: a path such as `/webhook` without the slash does not bypass Authelia. All requests matching the public router share the `n8n-public-ratelimit` middleware: an average of 5 requests per minute with a burst of 10, keyed by the direct peer IP (IPv6 clients are grouped by `/64`). `depth: 0` ignores client-supplied forwarding headers. `N8N_PROXY_HOPS` configures n8n; it does not change Traefik's source-IP selection.

## Verify from a fresh external client

Run these checks in Bash from a client outside the trusted Authelia session, using its normal direct connection to the proxy. Replace `<proxy-host>` in `--resolve` with the proxy address. This pins the request to the intended proxy while still sending the correct public Host header and TLS SNI.

Define the status helper once in the Bash shell used for every check:

```bash
status() {
  curl -sS -o /dev/null -w '%{http_code}\n' \
    --resolve "n8n.example.com:443:<proxy-host>" "$1"
}
```

### 1. Editor protection and public lead form

The root response must be 302, and its printed redirect location must be the existing Authelia sign-in URL. The lead form must be 200, not an Authelia redirect.

```bash
root_result=$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' \
  --resolve "n8n.example.com:443:<proxy-host>" https://n8n.example.com/)
printf 'GET / -> %s\n' "$root_result"
test "${root_result%% *}" = 302

test "$(status https://n8n.example.com/form/lead)" = 200
```

### 2. Approval-link authorization, before any burst test

Submit a test lead and copy a real, still-pending approval URL from its Telegram or Slack message. Store that exact URL and replace `<neighbouring-execution-id>` below with a guessed ID next to its execution ID. Do not approve or reject the test lead yet.

n8n 3.4.3 must answer 401 to all three invalid requests. A redirect, 200, 404 or any other response fails the check. The valid URL is included first as a 200 control.

```bash
approval_url='https://n8n.example.com/form-waiting/<execution-id>?signature=<real-signature>'

test "$(status "$approval_url")" = 200
test "$(status "${approval_url%%\?*}")" = 401
test "$(status "${approval_url/signature=/signature=changed-}")" = 401
test "$(status 'https://n8n.example.com/form-waiting/<neighbouring-execution-id>')" = 401
```

The second request removes the complete query string, including `signature`. The third retains the parameter but changes its value. The last has neither a valid signature nor an Authelia fallback.

### 3. Shared public rate limit

The earlier checks have already used this client's public-route allowance. Before continuing, either wait at least two quiet minutes with no requests to any of the three public prefixes, or copy the `status` helper and the remaining steps to a client with a fresh public IP. Do not try to simulate a fresh client with `X-Forwarded-For`; `depth: 0` ignores it.

Run all 11 GETs rapidly and sequentially. At least one response must be 429 on or before request 11; with an otherwise unused bucket, requests 1-10 normally return 200 and request 11 returns 429.

```bash
statuses=$(
  for request in {1..11}; do
    status https://n8n.example.com/form/lead
  done
)
printf '11 rapid GET /form/lead responses:\n%s\n' "$statuses"
printf '%s\n' "$statuses" | grep -qx 429
```

Immediately after that burst, both of these different public prefixes must return 429. This proves they share the exhausted bucket rather than receiving independent limits; without the limiter, these unauthenticated n8n requests would normally return 401.

```bash
test "$(status https://n8n.example.com/webhook/missed-call)" = 429
test "$(status https://n8n.example.com/form-waiting/0)" = 429
```

Any failed `test`, unexpected redirect, missing 429, or Traefik configuration error stops the checklist. Correct that result before considering the public cutover complete. Afterwards, approve or reject the test approval and allow the rate-limit bucket to recover before normal use.
