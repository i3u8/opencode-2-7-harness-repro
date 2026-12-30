# OpenCode v2.7.0 vs v2.6.7 — Agent Harness Repro Sandbox

Reproducible benchmark and verification scripts comparing **OpenCode v2.6.7** and **OpenCode v2.7.0** (`anomalyco/opencode`) in fully isolated `HOME` / `XDG_*` sandboxes against a local mock OpenAI-compatible server (no external API keys or network LLM calls required).

## What This Verifies

1. **Tool catalog & `webfetch` removal (`scripts/02-full-matrix.mjs`, `scripts/03-permissions-and-abort.mjs`)**:
   - `webfetch` standalone tool removed from `build`, `explore`, `plan`, and custom agents.
   - Built-in `explore` gains `execute` by default (PR #77063).
   - Custom agents with `execute: deny` lose direct URL fetching.
   - `webfetch` permission rules still gate Code Mode `fetch()`.
   - `AbortSignal.timeout()` supported in Code Mode `fetch()` via `psychoscript` 0.21 (PR #75480).
2. **Code Mode `fetch("opencode:///api/...")` & `opencode_api` permission (PR #76688, #76081, #77067, #77072)**:
   - On by default in v2.7.0 (`build` returns `200`, `plan` denies `opencode_api` by default).
   - Non-allowlisted routes (e.g. `GET /api/fs/read`) and `permissions` body escalation rejected before execution.
   - Route-scoped rules (e.g. `POST /api/session: deny`), cross-directory `external_directory` checks, and proof that legacy `shell: "opencode api*"` deny rules do **not** block `fetch("opencode:///api/...")`.
3. **Graduated always-on flags (PR #75744, #75726, #75467)**:
   - `experimental.{opencode_api, codemode_shell_timeout, subagent_join, compaction_jobs}: false` are ignored in v2.7.0.
   - `tools.shell` timeout enforcement, `timeout: 0` disable, and `persistent: true` background shells.
4. **Permission hardening, CLI newline, Git project IDs & provider headers (`scripts/01-agents-and-api-newline.mjs`, `scripts/04-worktree-session-and-subagent.mjs`)**:
   - `opencode_worktree_create` hidden when `edit: deny` (PR #77044).
   - `opencode_session_create` checks `external_directory` (PR #77050).
   - `opencode api` non-TTY stdout omits trailing `\n` (PR #75796).
   - Git project ID normalization across mixed-case HTTPS and userless SCP remotes (PR #75880).
   - Custom provider `headers` overriding default `Authorization` and `Content-Type` (PR #76675).

## Quick Reproduction

Requirements: Linux x64, Node.js >= 20, `curl`, `git`.

```bash
# 1. Download isolated v2.6.7 and v2.7.0 binaries into ./tools/
mkdir -p tools/v2.6.7 tools/v2.7.0
curl -fsSL https://github.com/anomalyco/opencode/releases/download/v2.6.7/opencode-linux-x64.tar.gz | tar -xz -C tools/v2.6.7
curl -fsSL https://github.com/anomalyco/opencode/releases/download/v2.7.0/opencode-linux-x64.tar.gz | tar -xz -C tools/v2.7.0

# 2. Run the verification suite (all runs use isolated tmp-* dirs and dummy local keys)
node scripts/01-agents-and-api-newline.mjs
node scripts/02-full-matrix.mjs
node scripts/03-permissions-and-abort.mjs
node scripts/04-worktree-session-and-subagent.mjs
```

Recorded JSON outputs from our run are included under `results/` (hostnames sanitized).
