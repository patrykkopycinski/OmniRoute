# OmniRoute with the Cursor provider: team setup

This branch is OmniRoute v3.8.55 plus the fixes below. With them, the Cursor provider
works for coding agents (tool calls, long sessions, several agents at once). Building it
takes about 15 minutes. Most of that is the image build.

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
INITIAL_PASSWORD=$(openssl rand -base64 18)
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
  omniroute:cursor

curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:20128/api/health   # 200
```

Notes:

- Generate the secrets once and keep the file. `STORAGE_ENCRYPTION_KEY` and
  `API_KEY_SECRET` encrypt what is stored in the `omniroute-data` volume. If you
  change them, stored tokens and keys can no longer be read.
- `OMNIROUTE_MEMORY_MB=4096`: the image default of 1024 is too small for
  coding-agent traffic.
- The port is bound to `127.0.0.1` only. Expose it more widely only behind auth
  (`REQUIRE_API_KEY=true`).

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

## 5. Smoke test

Create a key under **API Keys** (needed only if you set `REQUIRE_API_KEY=true`), then:

```bash
KEY=<your key>
curl -s http://127.0.0.1:20128/v1/models -H "Authorization: Bearer $KEY" \
  | grep -o '"id":"cu/[^"]*"' | head

curl -s http://127.0.0.1:20128/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"cu/auto","messages":[{"role":"user","content":"Reply with the word pong."}]}'
```

To test tool calls end to end, point your agent (Claude Code, OpenCode, Codex, ...)
at `http://127.0.0.1:20128/v1` and ask it to read a file. The agent should make the
tool call, get the result back, and answer from it.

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

| Symptom                                                               | Cause                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Model list looks generic or stale                                     | The CLI is missing or not runnable. Run the `--version` check from step 2 |
| `cursor-agent is not authenticated`                                   | The provider connection has no valid token. Repeat **Login with Cursor**  |
| Build stops at `Creating an optimized production build` with no error | The build ran out of memory. Give Docker more memory                      |
| 429 or "usage exceeded" from `cu/<model>`                             | Your Cursor plan's premium usage is used up. Try `cu/auto`                |
