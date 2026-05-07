# claude-max-proxy

A small HTTP proxy that lets your apps call Claude using your **Claude.ai Max
plan** quota instead of pay-as-you-go API credits.

It uses the
[Claude Agent SDK](https://docs.anthropic.com/en/docs/agents-and-tools/agent-sdk),
which authenticates through the OAuth token created by `claude login`. As long
as that token belongs to a Max-plan account, every request the proxy makes
draws from your Max-plan usage budget — no separate
`console.anthropic.com` billing required.

> **Why this exists.** Claude.ai subscriptions (Pro, Max) and the Anthropic
> API (`api.anthropic.com`) are billed separately. If you pay for Max, your
> mobile/web/script apps still can't call the API directly without buying API
> credits on top. This proxy bridges the two: your app talks to the proxy
> with a simple Bearer token, and the proxy uses the Max-plan OAuth on your
> behalf.

---

## Architecture

```
                  ┌─────────────────────────────────────────────┐
                  │                  Your VPS                    │
                  │                                              │
  Mobile/Web ──►──┤  Caddy (HTTPS)  ──►  claude-max-proxy        │
  (Bearer token)  │   :443                  │                    │
                  │                         ▼                    │
                  │                   Claude Agent SDK           │
                  │                   (uses ~/.claude/           │
                  │                    OAuth token)              │
                  └─────────────────────────┬────────────────────┘
                                            ▼
                               api.anthropic.com (Max plan quota)
```

- **Caddy** terminates TLS and obtains a free Let's Encrypt certificate.
- **claude-max-proxy** (this project) is a thin Express server that
  authenticates clients via `Authorization: Bearer <PROXY_TOKEN>` and forwards
  prompts to Claude through the Agent SDK.
- The Agent SDK reads the OAuth token saved by `claude login`, which lives on
  a Docker volume so it survives container restarts.

---

## Endpoints

All authenticated endpoints require:

```
Authorization: Bearer <PROXY_TOKEN>
Content-Type: application/json
```

### `GET /healthz`

Liveness probe (no auth).

```bash
curl https://your.domain.tld/healthz
# → {"ok":true,"model":"claude-haiku-4-5","ts":1730000000000}
```

### `POST /v1/messages` — generic

Send any prompt, get text back.

**Request body:**

| Field      | Type    | Required | Notes                                                                |
| ---------- | ------- | -------- | -------------------------------------------------------------------- |
| `prompt`   | string  | yes      | The full user prompt. Max size controlled by `MAX_PROMPT_BYTES` env. |
| `system`   | string  | no       | Optional system prompt.                                              |
| `model`    | string  | no       | Override `CLAUDE_MODEL` for this call.                               |
| `maxTurns` | integer | no       | Defaults to `1`. Increase only if you actually need multi-turn.      |

**Response (200):**

```json
{ "text": "<assistant's reply>" }
```

**Example:**

```bash
curl -sX POST https://your.domain.tld/v1/messages \
  -H "Authorization: Bearer $PROXY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Translate to French: Good morning, world."}'
# → {"text":"Bonjour, le monde."}
```

### `POST /parse-order` — domain-specific example

The endpoint used by the [DAMIU POS](https://github.com/ardika/) Android app.
It accepts a raw WhatsApp message plus product/customer catalogs and returns
a structured order JSON. **Treat it as a template** — copy `server.js`'s
`buildOrderParserPrompt()` and adapt it for your own structured-output use
case (extracting forms, classifying intents, summarizing emails, etc.).

**Request body:**

```json
{
  "senderName":  "Pak Budi",
  "senderPhone": "081234567890",
  "message":     "pesan ro 5 ya bro",
  "products":    [{ "name": "Galon RO", "hargaJual": 7000 }],
  "customers":   ["Pak Budi - 081234567890"]
}
```

**Response (200):**

```json
{
  "is_order":   true,
  "type":       "JUAL",
  "items":      [{ "product": "Galon RO", "qty": 5 }],
  "urgent":     false,
  "notes":      "",
  "confidence": 0.95
}
```

---

## Deployment

### Prerequisites

- A VPS with a public IPv4 (any provider — tested on a Domainesia Ubuntu 24.04
  box).
- A domain or sub-domain pointing to the VPS (so Caddy can issue a Let's
  Encrypt certificate). A free hostname like
  `<n>-<n>-<n>-<n>.your-vps-provider.io` also works as long as it resolves.
- Docker + Docker Compose v2 installed on the VPS.
- A
  [Claude.ai Max plan](https://www.anthropic.com/pricing#claude-max)
  subscription on the account you'll log in with. (Pro plan technically works
  too, but with a much smaller quota.)

### 1. Clone and configure

```bash
git clone https://github.com/ardika/claude-max-proxy.git
cd claude-max-proxy

# Generate a strong bearer token your clients will send
echo "PROXY_TOKEN=$(openssl rand -hex 32)" > .env
echo "CLAUDE_MODEL=claude-haiku-4-5"      >> .env

# Configure your hostname
cp Caddyfile.example Caddyfile
sed -i 's/your\.domain\.tld/proxy.example.com/' Caddyfile
```

### 2. Build and start the stack

```bash
docker compose up -d --build
```

This builds the proxy image (installs the Claude Code CLI inside it),
brings up Caddy, and creates a persistent `claude_creds` volume for the OAuth
credentials. Caddy will request a TLS cert on first request to your domain.

Verify it's up:

```bash
curl https://proxy.example.com/healthz
# → {"ok":true,"model":"claude-haiku-4-5","ts":...}
```

### 3. One-time: log in with your Max plan

The proxy can't call Claude until the Claude Code CLI inside the container
has a valid OAuth token. Run the login flow **once**:

```bash
docker exec -it claude-proxy claude /login
```

The CLI will:

1. Print a URL like
   `https://claude.ai/oauth/authorize?response_type=code&client_id=...&state=...`
2. Wait for you to paste back the authorization code.

Open the URL in any browser **on a device where you're already signed in to
your Claude.ai Max-plan account**, click **Authorize**, and copy the code that
appears on the success page. Paste it back into the SSH session and press
Enter.

You should see something like `Login successful — using Claude Max plan`.

The token is now persisted at `/home/node/.claude/.credentials.json` inside
the container, which is on the `claude_creds` Docker volume. It survives
restarts and image rebuilds; you only need to repeat this if you destroy the
volume or the token is revoked from claude.ai.

#### Verifying the login

```bash
docker exec -it claude-proxy claude /status
```

Should report your account email and Max-plan subscription. You can also
exercise the proxy end-to-end:

```bash
curl -sX POST https://proxy.example.com/v1/messages \
  -H "Authorization: Bearer $(grep PROXY_TOKEN .env | cut -d= -f2)" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Say hi in three languages."}'
```

### 4. Use it from your app

A minimal Java/Android client:

```java
URL url = new URL("https://proxy.example.com/v1/messages");
HttpURLConnection c = (HttpURLConnection) url.openConnection();
c.setRequestMethod("POST");
c.setRequestProperty("Content-Type", "application/json");
c.setRequestProperty("Authorization", "Bearer " + PROXY_TOKEN);
c.setDoOutput(true);
String body = "{\"prompt\":\"" + escape(promptText) + "\"}";
c.getOutputStream().write(body.getBytes(StandardCharsets.UTF_8));
// read c.getInputStream() and parse {"text": "..."}
```

A minimal JavaScript client:

```js
const res = await fetch('https://proxy.example.com/v1/messages', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${PROXY_TOKEN}`,
  },
  body: JSON.stringify({ prompt: 'Translate to French: ...' }),
});
const { text } = await res.json();
```

---

## Configuration reference

All configuration is via environment variables.

| Variable           | Default              | Description                                                              |
| ------------------ | -------------------- | ------------------------------------------------------------------------ |
| `PROXY_TOKEN`      | _(required)_         | Bearer token clients must send. Generate with `openssl rand -hex 32`.    |
| `CLAUDE_MODEL`     | `claude-haiku-4-5`   | Default model. Per-request override available via `model` body field.    |
| `PORT`             | `3000`               | TCP port the Express server binds to inside the container.               |
| `MAX_PROMPT_BYTES` | `65536`              | Max prompt size accepted by `/v1/messages` (defense against runaway use).|

---

## Updating the proxy

```bash
cd claude-max-proxy
git pull
docker compose up -d --build claude-proxy
```

The `claude_creds` volume persists, so you keep the OAuth token across
rebuilds.

---

## Operating notes

### Logs

```bash
docker logs -f claude-proxy
```

Successful `/parse-order` calls log `sender="..." took=Xms is_order=... confidence=...`.
Errors are logged with stack traces.

### Rotating the bearer token

```bash
# 1. Generate new token
NEW=$(openssl rand -hex 32)
sed -i "s/^PROXY_TOKEN=.*/PROXY_TOKEN=$NEW/" .env

# 2. Recreate the container with the new env
docker compose up -d claude-proxy

# 3. Update the token in every client that uses the proxy
echo "$NEW"
```

### Re-authenticating

If you change which Claude.ai account is logged in, or the token gets
revoked, just re-run the login flow:

```bash
docker exec -it claude-proxy claude /logout
docker exec -it claude-proxy claude /login
```

### Co-existing with other services on Caddy

If you already run other apps behind Caddy (e.g. n8n), you can route a
sub-path on the same hostname to this proxy. Example Caddyfile fragment:

```
proxy.example.com {
    encode zstd gzip

    handle /parse-order /v1/messages /healthz {
        reverse_proxy claude-proxy:3000
    }

    handle {
        reverse_proxy n8n:5678
    }
}
```

Make sure both `claude-proxy` and `n8n` are on the same Docker network as
`caddy`.

---

## Security considerations

- **The bearer token is the only thing protecting your Max-plan quota.** Keep
  `.env` out of version control (it's in `.gitignore`) and rotate the token
  if it leaks.
- **Don't ship the bearer token inside a public APK or a JS bundle** that
  ends up in users' devices. Treat it as a server-to-server secret. If you
  must use the proxy from a mobile app, ship the token only to trusted
  installations (e.g. signed enterprise builds or kiosk devices you control).
  For multi-tenant scenarios, put your own auth layer in front and scope
  per-user tokens.
- **The container has internet egress** so the SDK can reach
  `api.anthropic.com`. There's no need to expose port 3000 publicly — Caddy
  is the only public entrypoint.
- **Anthropic's terms of service** apply to whatever the Max plan covers.
  Using the SDK to power your own private app is within scope; reselling raw
  token access to third parties is not.

---

## Troubleshooting

### `/healthz` works but `/v1/messages` returns `502 claude_error`

The most common cause: `claude login` was never run, or the token expired.
Re-run:

```bash
docker exec -it claude-proxy claude /login
```

### `401 unauthorized` on every request

Your client's `Authorization: Bearer <…>` value doesn't match `PROXY_TOKEN`
in `.env`. Check both ends, and remember the prefix is literally `Bearer `
(with a space).

### `502 json_parse_failed` from `/parse-order`

Claude returned non-JSON despite the prompt instruction. Inspect the `raw`
field in the error response. If it happens often, switch to
`claude-sonnet-4-5` (more robust JSON adherence) or rework the prompt.

### Caddy keeps issuing fresh certs (rate-limit risk)

Make sure your DNS A record points to the VPS, port 80 is open, and only one
machine is using the same hostname. Caddy logs will show the ACME challenge
result.

---

## License

[MIT](LICENSE) © 2026 ardi
