---
name: secrets-intake
description: DEPRECATED (2026-12-07) — do not use. The intake protocol now lives natively in pi's secret extension — use the secret tool's intake action (phone/Telegram approval; value stored in session memory, never in context). This skill and its intake.sh are kept for reference only and will be removed. It previously provided one-time phone-approved credential delivery via the secrets-intake server on the CI runner box.
compatibility: Requires the secrets-intake server running on the CI runner box (<SEARXNG_HOST>:4870 on the LAN; tunnel https://<SECRETS_INTAKE_HOST>). The script lives in this skill directory (git-synced) and reaches the server over the LAN, so it runs from any machine on the home network — it needs a git-ignored ~/.pi/agent/secrets-intake.json holding that machine's API key.
---

> **⚠️ DEPRECATED (2026-12-07) — do not use this skill anymore.**
> The intake protocol has been migrated into pi's `secret` extension
> (`extensions/secure-input.ts`). Use the **`secret` tool's `intake` action** —
> it is now native (no `intake.sh` subprocess) and stores the delivered value
> straight into session memory. This skill and its `intake.sh` are kept for
> reference only and will be removed. The secrets-intake **server** (the CI runner box)
> and the per-machine config (`~/.pi/agent/secrets-intake.json`) still exist and
> are still required by the tool's intake action.

# Secrets Intake

Per-read, phone-approved secret delivery. Use when you need a credential
(vault password, 2FA seed, API key, login) and the user is **not at the
terminal** — they deliver the value from their phone.

## When to use

- User says "I'm not at my terminal" / "I'm away" / "I'm on my phone"
- User says "get the key from me" / "request it remotely" / "use the remote request
  method" — this ALWAYS means secrets-intake, never the local `secret` tool
- You need a credential that is not stored on disk or in the `secret` store
- The user has approved the specific use (you tell them what you need and why)

## Hard rules (learned 2026-12-07, GB10 incident)

1. **Run `intake.sh` locally, on the machine that needs the secret.** Never run it
   elsewhere and ship the value back.
2. **Never copy `secrets-intake.json` (or any credential file) between machines.**
   The config is per-machine, git-ignored, and provisioned only by Mark.
3. **If the config is missing, STOP and report to Mark.** The script fails with a
   clear message — relay that verbatim and wait. Do not work around it, do not
   copy from another machine, do not fall back to the local `secret` tool.
4. If another agent claimed this machine was already registered and it isn't,
   report the discrepancy instead of trusting the claim.
5. **The returned value is RAM-only — never persist it, never let it reach the
   transcript.** Do not write it to any file, log, or shell history; do not
   `cat`/`echo` it; do NOT run `intake.sh` as a standalone command (its stdout
   lands in the agent transcript). Always capture and consume inside ONE bash
   invocation: `V=$(bash intake.sh ...); cmd "$V"; unset V`, or pipe it straight
   into the consuming command. If the credential must be reused across many
   commands, the options are: re-run intake per batch, or Mark loads it into
   pi's session secret store himself (`secret` tool → `{{secret:<name>}}`).
   The agent must never persist it anywhere. (GB10 incident 2026-12-07: agent
   wrote a key to `~/.secrets-local/` for convenience; both skills forbade it.)

## How to use

**Preferred: the `secret` tool's `intake` action.** pi's `secret` tool now has
`action: 'intake'` — it runs this skill's `intake.sh` in-process and stores the
delivered value directly into the session secret store (usable as
`{{secret:<name>}}` in bash). The value never enters the model context, the
transcript, or disk. Use it instead of running the script by hand, and prefer it
over `action: 'store'` whenever the user is away from the terminal or says
"get it from me" / "remote". It also works in headless/subagent modes where the
masked TUI prompt cannot.

**Manual fallback** (run this one command, path relative to this skill's directory):

```bash
bash <skill-dir>/intake.sh "<item>" "<reason>"
```

The script is versioned with this skill (git-synced to the agent repo), so every
machine with the agent home has it. It reaches the server **over the LAN**
(`http://<SEARXNG_HOST>:4870`) by default — no tunnel needed from the home network.
A `baseUrl` in the machine's config wins when present (the CI runner box uses loopback).

- `<item>` — short label shown on the phone (e.g. "UOB login password")
- `<reason>` — what you need it for (e.g. "Bank statement scrape")
- **stdout** — the secret value (on success)
- **stderr** — error message (on failure)
- **exit 0** — success, value on stdout
- **exit 1** — failure (server down, user didn't deliver, expired, etc.)

The script handles everything: health check, intake creation (API-key
authenticated), server-side Telegram notification, status polling, one-shot
value consumption. No other steps needed.

### One-liner pattern (value never hits the transcript)

When the value goes directly into a command (e.g. filling a browser form):

```bash
agent-browser --session pi-uob fill @eN "$(bash <skill-dir>/intake.sh 'UOB login' 'bank scrape')"
```

The value is substituted at execution time. The script's stdout is the raw
value; the double quotes keep it as one argument.

## What the script does (for reference)

1. Reads `API_KEY` (and optional `baseUrl`) from `~/.pi/agent/secrets-intake.json`;
   errors clearly if the machine has no config (not registered)
2. Finds `node` even in non-interactive shells (nvm PATH fallback)
3. Health-checks `$BASE_URL/healthz` (LAN default `http://<SEARXNG_HOST>:4870`)
4. `POST $BASE_URL/intake` with `Authorization: Bearer $API_KEY`
5. Server sends Telegram notification to the user's phone (automatic)
6. Polls `GET $BASE_URL/status/<token>` every 5s until `state=fulfilled`
7. `GET $BASE_URL/d/<token>` exactly once (one-shot, destroys the value)
8. Prints the value to stdout

## Prerequisites

- `~/.pi/agent/secrets-intake.json` exists (git-ignored, 600) — provisioned by Mark
  per machine; it does NOT sync via git. If missing: report to Mark, do not copy
  one from another machine.
- The script itself lives with this skill (`skills/secrets-intake/intake.sh`,
  git-synced). The old `~/Documents/projects/secrets-intake/intake.sh` copy is the
  pre-sync ancestor — never run it.
- Server running on the CI runner box (the script health-checks it)
- If the config file is missing, tell the user to register with the
  secrets-intake admin

## Security model

| Mechanism | Protection |
|-----------|------------|
| Intake API key | 128-bit static key, per-agent. Unauthorised → 401. |
| 128-bit deliver token | Unguessable — nobody can find the `/d/` URL without it |
| Single-use delivery | One GET, then destroyed. No replay. |
| 10-min TTL | Narrow window even if the token leaks |
| Value in RAM only | Never written to disk, logs, or the audit log |
| Server-side notification | Agent never handles the bot token |

**Multi-agent note (future):** each PI agent gets its own API key. A
`/register` endpoint and per-agent key management will be added later.

## Server details

- **Host:** the CI runner box (<SEARXNG_HOST>)
- **Docker Compose:** `~/projects/secrets-intake/` (container: `secrets-intake`)
- **Port:** 4870
- **Tunnel:** `https://<SECRETS_INTAKE_HOST>` → `http://<SEARXNG_HOST>:4870`
  (the old `<SECRETS_INTAKE_HOST>` hostname NEVER had a DNS record — it is
  dead; do not use it. The server's `PASTE_BASE` is env-overridable and defaults
  to the clean route, 2026-11-28)
- **LAN (preferred from home network):** `http://<SEARXNG_HOST>:4870` — the
  script's default when the machine config has no `baseUrl`
- **Health:** `curl -sS http://<SEARXNG_HOST>:4870/healthz` → `ok` (LAN; or via
  tunnel `https://<SECRETS_INTAKE_HOST>/healthz`)
- **Audit log:** `~/projects/secrets-intake/audit.jsonl` (append-only, never contains the value)
- **API key (server):** `.env` on the CI runner box (git-ignored, 600)
- **API key (agent):** `~/.pi/agent/secrets-intake.json` (git-ignored, 600)
- **Telegram bot:** @MarklauyqBot (server-side, in `.env`). NOT the PI agent's bot.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| "no config at ..." | machine not registered | Mark provisions the agent API key into `~/.pi/agent/secrets-intake.json` |
| "server is not healthy" | Container down | `ssh the CI runner box "cd ~/projects/secrets-intake && docker compose up -d"` |
| "record is expired" | User didn't deliver in 10 min | Re-run the script |
| "record is rejected" | User tapped Reject | Re-run the script, ask user to deliver |
| "timed out waiting" | 3 min poll window passed | Re-run the script |
| 401 from intake | Wrong API key | Check `~/.pi/agent/secrets-intake.json` |
| No Telegram notification | Bot token missing in server `.env` | Check `~/projects/secrets-intake/.env` on the CI runner box |

## Notes

- The deliver token appears in the agent's transcript (on disk). Acceptable:
  128-bit random, single-use, TTL-bounded.
- The script exits 1 on any failure. Check stderr for the reason.
- **The script**: `skills/secrets-intake/intake.sh` in the agent repo (git-synced;
  the old `~/Documents/projects/secrets-intake/intake.sh` copy on the CI runner box is the
  pre-sync ancestor and can be retired once this version is verified)
- **Server**: the CI runner box `~/projects/secrets-intake/` (docker compose, container
  `secrets-intake`, port 4870)
- Per-machine config (`~/.pi/agent/secrets-intake.json`, git-ignored, 600):
  `{"apiKey": "<128-bit hex>", "baseUrl": "<optional — LAN default otherwise>"}`.
  Machines without it are NOT registered; the script fails with a clear message.
