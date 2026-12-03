# Operations

## Deploying

The included [`docker-compose.yml`](../docker-compose.yml) is a hardened single-container setup:
- read-only root filesystem, all capabilities dropped, `no-new-privileges`;
- config directory mounted read-write, so the [settings page](#settings-page) can save it (add `:ro` to keep it read-only);
- state in a named volume.

The container listens on port 8000 and runs as uid 10001, so the mounted config must be readable by that uid, and writable by it if you want to save from the settings page: `setfacl -m u:10001:rw config/switchboard.yml`, or `chown 10001`. When it can't write the file, the settings page says so and only shows the settings.

Mount the config **directory**, not the file. Many editors save by writing a new file and renaming it over the old one. A single-file bind mount keeps pointing at the old file, so the live reload never sees the change.

| Environment variable | Default | Meaning |
|---|---|---|
| `SWITCHBOARD_CONFIG` | `/config/switchboard.yml` | Config path |
| `TZ` | `UTC` | Local midnight in this zone resets the daily spend caps |
| anything your config references as `${NAME}` | | |

CLI:

```
switchboard serve [--config PATH] [--host 0.0.0.0] [--port 8000]
switchboard check [--config PATH]
switchboard captures [--dir PATH] [list [--client NAME] [--day YYYY-MM-DD] [-n 20]]
switchboard captures [--dir PATH] show ID [--trim N] [--tools] [--json] [--upstream BLOCK]
```

## Pre-flight check

`switchboard check` validates the config, then probes every enabled block's models endpoint and prints the context window each one reports:

```
route default:
  local-gpu                openai    my-local-model                     OK  ctx 131072 (models endpoint)
  ollama                   openai    my-ollama-model:latest             OK  ctx 131072 (fallback)
  claude-haiku             anthropic claude-haiku-5-5                   OK  ctx 1000000 (anthropic models API)
```

| Exit code | Meaning | Suggested deploy action |
|---|---|---|
| 0 | Config valid, every block reachable | deploy |
| 1 | Config valid, at least one block unreachable right now | deploy anyway (that's what failover is for), but look |
| 2 | Config invalid | keep the old container |

## Request log

Every request writes one JSON line to stdout (`docker logs`) and to `state_dir/requests.jsonl`. The file keeps `server.request_log.retention_days` (default 7) days of lines; older ones are deleted at startup and then hourly. `docker logs` is rotated by the Docker log driver instead. A line looks like this:

```json
{"ts":"2026-01-15T03:00:12+0000","id":"53bb024bd378","client":"my-app","route":"default","api":"openai",
 "stream":false,"attempts":[{"block":"local-gpu","error":"ConnectError: All connection attempts failed","status":null,"ms":99},
 {"block":"claude-haiku","ok":true}],"served_by":"claude-haiku","status":200,"ms":1610,"tokens_in":59,"tokens_out":35,"cost_usd":0.000024}
```

| Field | Meaning |
|---|---|
| `api` | The client format: `openai` or `anthropic` |
| `attempts` | Every block tried or skipped, in order, with the error or skip reason |
| `served_by` | The block that answered, or `null` if all failed |
| `ttft_ms` | Streaming only: time until the request committed to a block |
| `cost_usd` | Only for blocks with `pricing` |
| `note` | Mid-stream problems (stall, upstream error) and client disconnects, before or during output. Status 499 means the client hung up. |
| `capture` | Only when the request was [captured](#capturing-prompts): its capture id |

The request log never contains prompts or responses. Those are only saved by capture, which is off unless you turn it on.

## Capturing prompts

Capture saves the exact messages that pass through the gateway, for debugging system prompts, tool definitions and agent loops. It is off by default. Turn it on for one client in the config (applied live, no restart):

```yaml
clients:
  - name: my-agent
    key: ${SWITCHBOARD_MY_AGENT_KEY}
    capture: true
```

An admin key can also capture a single request with `X-Switchboard-Capture: 1`, or skip one with `0`. The [inspector page](#request-inspector) has switches for each client and one for every client at once.

Each captured request is one file, `state_dir/captures/<day>/<id>.json.gz`, holding:

| Part | What it is |
|---|---|
| `request` | The body exactly as the client sent it |
| `attempts[].body` | What each tried block was actually sent: after translation, `defaults`, `overrides` and `drop_params`. Failed attempts are included, with their error. |
| `attempts[].response` | The upstream's own answer, when its format differs from the client's |
| `response` | What the client received. Streamed answers are put back together into one response; a stream cut off mid-way keeps what arrived. |
| `output_timeline` | Streamed answers only: runs of `thinking`, `answer` and `tool` output, each with `start_ms` and `end_ms` (from when the request was sent to that block) and its size in characters |
| everything else | The same fields as the request log line |

Read them with the CLI; inside Docker, run it with `docker exec`:

```bash
docker exec switchboard switchboard captures list --client my-agent
docker exec switchboard switchboard captures show 53bb024bd378            # readable transcript
docker exec switchboard switchboard captures show 53bb024bd378 --trim 500 # shorten long messages
docker exec switchboard switchboard captures show 53bb024bd378 --upstream claude-haiku   # exact upstream body (JSON)
docker exec switchboard switchboard captures show 53bb024bd378 --json | jq .request.system
```

The request log's `capture` field gives the id to look up.

**Disk use.** Agent loops resend the whole conversation on every turn. A capture therefore stores only the messages that an earlier capture of the same client doesn't already have, plus a reference to that capture, and it also reuses identical large fields such as the system prompt and tool list. `show` puts the full request back together. Files are gzip-compressed. Old days are deleted after `server.capture.retention_days`, and the oldest go first when `server.capture.max_mb` is exceeded. If a capture refers to one that has been deleted, `show` marks the missing part.

**Privacy.** Captures contain everything the client sent and received, which may include personal or confidential data. Files are readable only by the service user (mode 0600). Capture only the clients you are debugging, and turn it off afterwards. API keys and request headers are never captured.

## Web pages

Switchboard has three web pages on its API port, for admin keys: a status page, the request inspector and a settings page. They are off by default. Turn them on in the config (applied live):

```yaml
server:
  inspector:
    enabled: true
```

Then open `http://<switchboard host>:<port>/` and sign in with an admin client key. Switchboard then sets a session cookie that lasts 30 days, so every page and new tab stays signed in. The session ends early when you sign out, when that client's key changes, or when it is removed or stops being an admin.

### Status page

`/` shows:

- the model chain for each route, in the order Switchboard tries it, with each block's health (healthy, not used yet, cooling down, last attempt failed, spend cap reached, disabled), detected context window, requests answered and failed in the last hour, and spend against its cap;
- requests in progress right now, linked to the inspector;
- what is being logged: request-log and capture retention, and the capture switches (the same ones as on the inspector);
- clients, with their role, capture state, requests in the last hour and last request;
- uptime, totals, and whether the last config reload worked.

### Settings page

`/settings` edits `switchboard.yml`:

- **Models:** add, remove, reorder (▲ ▼), enable or disable blocks, and edit every block setting: connection, context window, timeouts, cooldown, failover on 400, pricing and spend cap, overrides, defaults, dropped parameters and headers. **Test connection** checks a block as it is on the page, saved or not, and reports its context window. Routes can be added, removed and renamed too.
- **Clients:** add (with a generated key), remove, rename, change keys, and set admin and capture.
- **Server:** the `server` settings, including log retention and these pages.

Keys and other secrets are never sent to the browser: the page shows "stored", and you can replace one with a new value or a `${VAR}` reference. `${VAR}` references are shown as written.

On **Save**, Switchboard checks the whole config first; if anything is wrong, it lists the problems and writes nothing. Otherwise it copies the current file to `state_dir/config-backups/` (the last 20 are kept), writes the new one in place keeping comments and layout (a comment above a block moves with the block), and reloads. If the file changed since the page loaded it, the save is refused so nothing is overwritten. The last admin client can't be removed. Turning off `server.inspector.enabled` takes the pages down as soon as you save.

### Request inspector

`/inspector` is a live view of the traffic, for diagnosing prompts and routing while you work on them.

![The inspector page: a list of requests on the left; on the right, one request's status, timing and token counts, a bar showing time spent waiting for the first token versus answering, and its prompt broken down, with tool definitions taking 91% and grouped by MCP server](images/inspector.png)

The page shows:

- **Requests in progress:** which block is working on each, whether it is still waiting for the first token or already answering, and for how long. Updated every two seconds.
- **Finished requests:** status, the block that answered, failovers, time and tokens. The last `server.inspector.history` requests are kept, and refilled from `requests.jsonl` after a restart.
- **For each request:**
  - where the time went: failed attempts, waiting for the first token (prompt reading), then answering;
  - time to first token and output speed.
- **For captured requests only, the prompt broken into parts,** with token estimates:
  - the system prompt;
  - tool definitions, grouped by name prefix (an MCP server's tools share one), with each tool's description, schema and copied `$defs` sizes;
  - documents (RAG `<source>` blocks and document attachments);
  - earlier conversation, the latest user message, and this turn's tool calls and results.

  You can also read every message, and the raw JSON: the request as the client sent it, the response as the client received it, the body each block was sent, each block's own answer when its format differs from the client's, and the whole capture file.
- **For captured requests, the response broken into parts:**
  - how the output tokens split between thinking, the answer and tool calls (the thinking count is the upstream's own when it reports one, as `completion_tokens_details.reasoning_tokens`);
  - for streamed answers, a timeline of when each part was produced: the wait for the first output, then each run of thinking, answer text and tool calls, in order;
  - the thinking, the answer, and each tool call with its arguments laid out as JSON;
  - a warning when the answer contains tool-call markup such as `<tool_call>` or `<function=…>` as plain text. That means the model tried to call a tool but the server didn't turn it into a real call, usually because the tool isn't in the request's `tools` list.

Requests from clients that aren't captured show timing and routing only, never prompt contents. The **Capture** panel turns capture on or off for each client, or for every client at once. These switches are saved in `state_dir/capture.json`, survive restarts, and win over `capture:` in the config until you reset them on the page. Each change is logged as a warning.

Token figures for the parts are estimates: the upstream's reported input-token count is divided between them by size, or about 4 characters per token before an answer arrives.

## Status

```bash
curl -s -H "Authorization: Bearer $KEY" http://localhost:8000/status | jq
```

For each block, `/status` shows:
- `cooling_down` and `cooldown_remaining_s`;
- `failures` (consecutive), `ok_count` and `error_count`;
- `last_error` and `last_error_at`, `last_ok_at`;
- `context_tokens` and `context_source`;
- `spend_usd_today`.

Admin keys also see each block's `base_url` and `model`.

## Testing one block

```bash
curl -s http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer $ADMIN_KEY" -H "X-Switchboard-Force: claude-haiku" \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"ping"}]}'
```

[`examples/smoke_test.py`](../examples/smoke_test.py) does this for each block you name. It exercises plain, streaming, tool-calling and JSON-schema requests through the official OpenAI and Anthropic SDKs.

## Changing config

Use the [settings page](#settings-page), or edit the file. A save from the page applies at once. After a hand edit, within 5 seconds the log shows `config reloaded (file changed)`, or the reason the edit was rejected, in which case the old config stays active. `docker kill -s HUP <container>` reloads at once.

Block state (cooldown, counts, spend, detected context) is keyed by block `id`. Renaming a block starts it fresh, and its spend for the day starts over.

## Security notes

- **TLS:** Switchboard serves plain HTTP. Keep it on a trusted network, or put a TLS-terminating reverse proxy in front of it.
- **Keys:**
  - Give every client its own key; revoke one by deleting it from the config (applied live).
  - Keys are compared in constant time.
  - Upstream keys never leave the gateway. Clients only ever see their own Switchboard key.
- **Config file:** it holds client keys and possibly upstream keys. Keep it out of version control (the repository's `.gitignore` already does), or keep only `${VARS}` in it and supply the values through the environment.
- **Captures:** when [capture](#capturing-prompts) is on, `state_dir/captures/` holds full prompts and responses. Treat the state volume as sensitive and back it up or share it accordingly. Request headers and API keys are never captured.
- **Web pages:** when enabled, the pages need an admin key; without a session they show only the sign-in form, and their scripts and stylesheet are the only files served without one. The session cookie is signed with a secret in `state_dir/session.key`, and is `HttpOnly` and `SameSite=Strict` (and `Secure` behind HTTPS, as reported by `X-Forwarded-Proto`). Requests that change something with the cookie must also carry an `X-Switchboard-UI: 1` header, which a cross-site form can't send. Scripts can still send the admin key as a bearer token instead. The pages show captured prompts and can rewrite the config, so treat an admin key as you would the config file. They send a strict Content-Security-Policy and render every value as text.
- **Unauthenticated access:** `/health` is the only endpoint open without a key. It reveals the version and the advertised context window.
