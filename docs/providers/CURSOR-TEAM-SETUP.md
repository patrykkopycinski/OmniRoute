# OmniRoute with the Cursor provider: team setup

This branch is OmniRoute v3.8.55 plus the fixes below. With them, the Cursor provider
works for coding agents (tool calls, long sessions, several agents at once). Building it
takes about 15 minutes. Most of that is the image build.

The guide also sets up two shared combos, `best-reasoning-paid` and `best-coding-paid`,
over Claude Code, GitHub Copilot, OpenAI Codex and Cursor, with a $1000 monthly cap on
metered spend. The only manual work is signing in to each provider.

Tested on Apple silicon Macs with Docker Desktop.

## What the branch changes

| Problem on stock v3.8.55                                                                                                                                                                                                      | Fix                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model sync in Docker falls back to the static catalog, because the container cannot find or run `cursor-agent`                                                                                                                | `CURSOR_AGENT_BINARY` points at a bind-mounted Linux `cursor-agent`. The connection's token is passed to it, and `--list-models` gets a 60 s timeout (a cold start takes ~30 s) |
| The stock `cursor-agent` launcher is a bash script, and the runtime image has no bash, so every spawn exits 127                                                                                                               | `scripts/docker/fetch-cursor-agent-linux.sh` installs the CLI with a POSIX `/bin/sh` launcher                                                                                   |
| Tool-call follow-ups start a new Cursor session each time: slow, and some models lose the thread                                                                                                                              | Tool results resume the paused session in place (inline resume, on by default)                                                                                                  |
| Clients that send no `conversation_id` get a session key derived from the system prompt plus the first user message. Two conversations with the same opening share it, so one evicts the other's paused session mid tool call | Follow-ups are matched by tool-call id, and each cold session gets its own key                                                                                                  |
| Large responses fail with a frame-size error                                                                                                                                                                                  | The frame ceiling is raised to 64 MiB (`CURSOR_MAX_FRAME_BYTES`)                                                                                                                |
| Some models write tool calls as prose instead of real tool calls                                                                                                                                                              | Those calls are recovered and turned into real tool calls                                                                                                                       |

## 1. Build the image

You need Docker with at least 12 GB of memory available to the build. Use
Docker Desktop → Settings → Resources and raise the limit if needed: the
upstream guide measured webpack at an 11.1 GiB peak, and at 8 GiB the build is
SIGKILLed.

Get the code in one of two ways:

```bash
# a) from the shared branch
git clone --branch share/cursor-rel3855 <REPO_URL> omniroute-cursor

# b) or from upstream plus the patch files (they apply on the v3.8.55 tag or the release/v3.8.55 branch)
git clone --branch v3.8.55 https://github.com/diegosouzapw/OmniRoute.git omniroute-cursor
git -C omniroute-cursor am /path/to/cursor-share-patches/*.patch
```

Then build:

```bash
cd omniroute-cursor
docker build --target runner-base -t omniroute:cursor .
```

`runner-base` is enough for the Cursor provider. Build `runner-cli` instead if you also
want the bundled Claude Code / Codex CLIs (see `docs/guides/DOCKER_GUIDE.md`).

## 2. Install the Linux cursor-agent

The container runs Linux, so it needs the Linux build of the CLI. Never mount the
macOS `cursor-agent` into the container: it will not run there.

```bash
sh scripts/docker/fetch-cursor-agent-linux.sh ~/.omniroute/cursor-agent-linux
```

By default the script downloads the version that `cursor.com/install` currently
ships, for your CPU (Apple silicon → `arm64`, Intel/AMD → `x64`). To pin either one:
`... <dest> arm64 2026.12.04-3564be9`.

Check that the launcher works inside the image:

```bash
docker run --rm --entrypoint /bin/sh \
  -v ~/.omniroute/cursor-agent-linux:/opt/cursor-agent:ro \
  omniroute:cursor -c '/opt/cursor-agent/cursor-agent --version'
# prints the version, e.g. 2026.12.04-3564be9
```

If it prints `env: can't execute 'bash'`, you mounted the stock CLI. Rerun the
script.

## 3. Run it

```bash
docker network create omniroute 2>/dev/null || true
docker run -d --name omniroute-redis --network omniroute --restart unless-stopped redis:7-alpine

cat > ~/.omniroute/omniroute.env <<EOF
JWT_SECRET=$(openssl rand -base64 48)
API_KEY_SECRET=$(openssl rand -hex 32)
STORAGE_ENCRYPTION_KEY=$(openssl rand -hex 32)
INITIAL_PASSWORD=$(openssl rand -hex 16)
REQUIRE_API_KEY=true
EOF
chmod 600 ~/.omniroute/omniroute.env
grep INITIAL_PASSWORD ~/.omniroute/omniroute.env   # your first dashboard login

docker run -d --name omniroute --network omniroute \
  --restart unless-stopped --stop-timeout 40 \
  --env-file ~/.omniroute/omniroute.env \
  -e REDIS_URL=redis://omniroute-redis:6379 \
  -e OMNIROUTE_MEMORY_MB=4096 \
  -e CURSOR_AGENT_BINARY=/opt/cursor-agent/cursor-agent \
  -v omniroute-data:/app/data \
  -v ~/.omniroute/cursor-agent-linux:/opt/cursor-agent:ro \
  -p 127.0.0.1:20128:20128 \
  -p 127.0.0.1:1455:1455 \
  omniroute:cursor

curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:20128/api/health   # 200
```

Notes:

- Generate the secrets once and keep the file. `STORAGE_ENCRYPTION_KEY` and
  `API_KEY_SECRET` encrypt what is stored in the `omniroute-data` volume. If you
  change them, stored tokens and keys can no longer be read.
- `OMNIROUTE_MEMORY_MB=4096`: the image default of 1024 is too small for
  coding-agent traffic.
- `REQUIRE_API_KEY=true`: requests without an API key are refused. The spending cap
  is set per key, so a keyless request would skip it.
- Both ports are bound to `127.0.0.1` only. `1455` receives the Codex sign-in
  callback (step 5).

## 4. Connect your Cursor account

1. Open http://127.0.0.1:20128 and log in with `INITIAL_PASSWORD`.
2. Go to **Providers → Cursor → Login with Cursor**. Approve in the browser that
   opens and return to the dashboard. OmniRoute stores the access and refresh
   tokens and renews them itself.
3. On the same provider page, click **Available Models / Sync**. With the CLI
   mounted, the list should match what your Cursor plan offers, and not the
   static fallback catalog.

If browser login is not possible, `docs/providers/CURSOR-DOCKER.md` → _Manual Token
Import_ explains how to copy the tokens from the Cursor IDE.

## 5. Connect Claude Code, GitHub Copilot and Codex

All three are under **Providers**. Each uses your own account.

- **Claude Code**: click **Login**. The browser ends on a `platform.claude.com` page
  that shows a code. Copy it and paste it into the dashboard dialog.
- **GitHub Copilot**: click **Login**. The dialog shows a short code. Open the
  GitHub link, enter the code and approve. The dashboard picks it up by itself.
- **OpenAI Codex**: click **Login** and approve in the browser. It returns to
  `http://localhost:1455/auth/callback`, which reaches the container through the
  `1455` port from step 3. If that page does not load, open the provider's
  **Import** dialog instead and upload or paste `~/.codex/auth.json` from a
  machine where the Codex CLI is signed in.

A provider you skip is fine: the combos just use the others.

## 6. Shared combos, pricing and the spending cap

Run these from the host (the container has no `curl`). First sign in with the
dashboard password, keeping the session cookie:

```bash
cd omniroute-cursor
OR=http://127.0.0.1:20128
PW=$(sed -n 's/^INITIAL_PASSWORD=//p' ~/.omniroute/omniroute.env)
curl -s -c /tmp/or.jar -H 'Content-Type: application/json' \
  -d "{\"password\":\"$PW\"}" $OR/api/auth/login          # {"success":true}
```

If you changed the password in the dashboard, put the new one in `PW`.

**Import the combos.** This adds `best-reasoning-paid` and `best-coding-paid` and
leaves your other combos alone. You can also use **Combos → Import** in the
dashboard with the same file.

```bash
curl -s -b /tmp/or.jar -H 'Content-Type: application/json' \
  -d @docs/providers/cursor-team-combos.json $OR/api/combos/import
```

The reply lists `created` and `warnings`. A warning names a provider in the combo
that you have not connected. The combo still works and skips that step. The
`openai-compatible-chat-elsgw` steps belong to an internal gateway that is set up
separately; without it they are skipped.

**Apply the prices.** The cap counts metered calls at these prices. They cover
every metered model in the two combos:

```bash
curl -s -X PATCH -b /tmp/or.jar -H 'Content-Type: application/json' \
  -d @docs/providers/cursor-team-pricing.json $OR/api/pricing
```

**Create the API key your agents use, and cap it at $1000 a month:**

```bash
KEY_JSON=$(curl -s -b /tmp/or.jar -H 'Content-Type: application/json' \
  -d '{"name":"agents"}' $OR/api/keys)
KEY_ID=$(echo "$KEY_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
echo "$KEY_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["key"])'  # save this key

curl -s -b /tmp/or.jar -H 'Content-Type: application/json' \
  -d "{\"apiKeyId\":\"$KEY_ID\",\"monthlyLimitUsd\":1000,\"resetInterval\":\"monthly\"}" \
  $OR/api/usage/budget                                   # {"success":true,...}
rm /tmp/or.jar
```

In the dashboard the same settings are under **API Keys → Create API Key** and
**Costs → Budget** (select the key, set **Monthly $** to 1000 and the reset
interval to **Monthly**, then **Save Limits**). The note there that hard caps are
"coming soon" is outdated: the budget does refuse requests.

How the cap behaves:

- It counts metered providers only: Cursor, GitHub Copilot, Codex and the gateway.
  Claude Code is a flat-rate subscription, so its calls cost $0 against it.
- When the month's metered spend passes $1000, metered steps are refused and the
  combos fall through to the Claude steps. Months are calendar months in UTC.
- If a metered model without a price is used, the spend can no longer be trusted,
  so metered steps stay refused for the rest of the month. Saving the budget again
  reopens it. `GET /api/pricing/unpriced-usage` lists what was unpriced; add a price
  for it with `PATCH /api/pricing`. Setting the `USAGE_LIMIT_IGNORE_UNPRICED` feature
  flag counts unpriced calls as $0 instead, which weakens the cap.
- The cap belongs to the key. Each extra key needs its own budget.

## 7. Smoke test

```bash
KEY=<the key from step 6>
curl -s http://127.0.0.1:20128/v1/models -H "Authorization: Bearer $KEY" \
  | grep -o '"id":"cu/[^"]*"' | head

curl -s http://127.0.0.1:20128/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"cu/claude-sonnet-5-5","messages":[{"role":"user","content":"Reply with the word pong."}]}'

curl -s http://127.0.0.1:20128/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"best-coding-paid","messages":[{"role":"user","content":"Reply with the word pong."}]}'
```

To test tool calls end to end, point your agent (Claude Code, OpenCode, Codex, ...)
at `http://127.0.0.1:20128/v1` with the key, use model `best-coding-paid` or
`best-reasoning-paid`, and ask it to read a file. The agent should make the tool
call, get the result back, and answer from it.

## Settings

| Env var                          | Default | When to change it                                                                                                                |
| -------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `CURSOR_AGENT_BINARY`            | unset   | Required in Docker. Point it at the mounted CLI                                                                                  |
| `OMNIROUTE_CURSOR_INLINE_RESUME` | on      | Set to `0` to make tool follow-ups start a new session (the old behaviour). Use it only to rule this feature out while debugging |
| `CURSOR_MAX_FRAME_BYTES`         | 64 MiB  | Raise it only if you see frame-size errors                                                                                       |
| `CURSOR_AGENT_CLI_VERSION`       | auto    | Overrides the client version that OmniRoute reports to Cursor                                                                    |

## Updating cursor-agent

Rerun the fetch script into a new folder, point the mount at it, and recreate the
container (`docker rm -f omniroute`, then repeat the `docker run`). Keep the old
folder until the new one works. The data volume keeps your login.

## Troubleshooting

| Symptom                                                               | Cause                                                                         |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Model list looks generic or stale                                     | The CLI is missing or not runnable. Run the `--version` check from step 2     |
| `cursor-agent is not authenticated`                                   | The provider connection has no valid token. Repeat **Login with Cursor**      |
| Build stops at `Creating an optimized production build` with no error | The build ran out of memory. Give Docker more memory                          |
| 429 or "usage exceeded" from `cu/<model>`                             | Your Cursor plan's premium usage is used up. Use a combo, or another provider |
| 429 `budget exceeded` or `budget cannot be enforced`                  | The $1000 cap is reached, or an unpriced model was used (step 6)              |
| 401 from `/v1/...`                                                    | `REQUIRE_API_KEY=true` and the request has no valid key                       |
