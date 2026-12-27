# AgentTrace

> One telemetry schema for every agent on your machine, with sensitive data excluded by default — Claude Code, Cursor, and Codex today, whatever you run next.

AgentTrace is a local, privacy-first OpenTelemetry instrumentation layer for AI coding agents. It normalizes telemetry from multiple coding agents into a shared GenAI semantic representation, enforces strict privacy filtering **before** persistence or export, and exports traces to Sentry over OTLP/HTTP.

## Status: foundation implemented; MVP incomplete

The repository contains the T-6 local telemetry foundation, an initial Claude Code hook adapter, Cursor and Codex adapters, and first-class MCP span support. The MVP is still incomplete: end-to-end acceptance against live agent sessions and native OTLP input are unverified. Automated integration tests still use a mock OTLP collector. A manual live check on 2026-12-19 confirmed that one span sent through daemon → privacy filter → disk queue → `SentryOtlpExporter` arrived in a real Sentry project, with its GenAI and provenance attributes intact. Trace hierarchy, conversation grouping, token display, and error/issue grouping are not yet verified against a real project.

- **`@agenttrace/core`** — Canonical `AgentSpan` model (Zod-validated), GenAI semantic convention constants, token accounting (`normalizeTokenUsage`), provenance/coverage tracking, and OTLP/HTTP JSON conversion (`toOtlpExportRequest` / `fromOtlpExportRequest`).
- **`@agenttrace/privacy`** — Strict allowlist-first default privacy policy, secret/path/error sanitization, `filterSpan`, and `validatePrivacy` gate. Prompts, assistant messages, tool arguments, tool outputs, transcripts, and unknown attributes are excluded by default.
- **`@agenttrace/exporter-sentry`** — Sentry OTLP/HTTP traces exporter using `x-sentry-auth: sentry sentry_key=<PUBLIC_KEY>`, DSN-to-OTLP URL derivation (treating DSN strictly as an ingestion identifier), bounded timeouts, retryability classification, and key redaction in errors.
- **`@agenttrace/queue`** — Persistent on-disk span queue (atomic record files, deduplication, bounded size/retention, dead-lettering, restart recovery) plus `QueueingSpanExporter`, a `SpanExporter` decorator that acknowledges spans once durably queued and drains them to the backend with exponential backoff and jitter.
- **`@agenttrace/exporter-otlp`** — Generic OTLP/HTTP traces exporter for any compliant collector (Jaeger, Tempo, a local mock, etc.). Accepts an arbitrary endpoint plus optional headers, applies the same retryability classification and partial-success handling as the Sentry exporter, and is used by the daemon when no Sentry DSN is configured.
- **`@agenttrace/daemon`** — Local OTLP/HTTP receiver bound exclusively to `127.0.0.1`, authenticated with a `0600` bearer token, atomic runtime discovery file, bounded body sizes/timeouts, schema validation, privacy enforcement, and authenticated `/health` telemetry coverage snapshot. When the configured exporter exposes `stats()`/`dispose()` (e.g. `QueueingSpanExporter`), queue health is surfaced in `/health` and the pump is stopped gracefully on shutdown. Persistent configuration is read from `<stateDir>/config.json` (written by `agenttrace configure`) as a fallback below `SENTRY_DSN`, `AGENTTRACE_OTLP_ENDPOINT`, and explicit options.
- **`@agenttrace/cli`** — `agenttrace` management CLI: `launch` (open Claude Code or Codex with tracing already active, starting the daemon when needed), `install` (user service via systemd/launchd, with manual fallback), `configure` (DSN/OTLP endpoint/port → `config.json`, `0600`), `instrument`/`uninstrument` (idempotent Claude Code `settings.json` hook registration that preserves unrelated settings), `daemon` (foreground runner used by the service), `doctor` (read-only checks: config, token, discovery, live `/health`, queue backlog, hook registration, service status), and `uninstall` (`--purge` removes state).
- **MCP support** — `@agenttrace/core` models Model Context Protocol traffic as spans that follow the OpenTelemetry GenAI MCP conventions: `mcp.method.name`, `gen_ai.tool.name`, `gen_ai.prompt.name`, `mcp.protocol.version`, `mcp.resource.uri`, `mcp.session.id`, `jsonrpc.request.id`. `McpSpanRecorder` matches JSON-RPC requests and responses by id (handles `initialize`, `tools/*`, `resources/*`, `prompts/*`, notifications, JSON-RPC errors, and tool `isError` results) and builds client spans with the documented name precedence. Request arguments and results are never copied into spans; `mcp.resource.uri` is scrubbed like an error message.
- **Cursor hook adapter** — `packages/adapters/cursor` translates Cursor agent hooks (`sessionStart`, `beforeSubmitPrompt`, `preToolUse`, `postToolUse`, `postToolUseFailure`, `subagentStart`, `subagentStop`, `stop`, `sessionEnd`, and opt-in `beforeMCPExecution`/`afterMCPExecution`) into the shared lifecycle pipeline, labelled `cursor`. Registers hooks in `.cursor/hooks.json`.
- **Codex notify adapter** — `packages/adapters/codex` consumes the JSON that OpenAI Codex CLI appends to its `notify` command and emits one turn span per finished turn (`thread-id` becomes the conversation id). Codex reports only the completion moment, so the span is zero-duration and marked `inferred`; an `agenttrace-codex-notify` bin is provided.
- **Claude Code hook adapter** — Present in `packages/adapters/claude-code`: parses lifecycle events, maps turn/tool/subagent spans, stores session state, extracts usage/model metadata from transcripts, and fails open when delivery fails. Transcript usage enrichment is bounded and reconciled: a turn span that finds no usage at close is held in the outbox and retried on subsequent hook invocations within a 120s/30-attempt window (one last attempt at `SessionEnd`), then marked `unavailable` rather than lost. Undelivered spans persist in per-session state for later invocations. Usage reconciliation against a live `/usage` session is still unverified.

`createDaemonRuntime` (in `@agenttrace/daemon`) wires the full pipeline: receiver → privacy filter → persistent disk queue → OTLP exporter. It creates the auth token, discovery file, and queue under `AGENTTRACE_STATE_DIR` (default `~/.agenttrace`). The downstream exporter is a `SentryOtlpExporter` when a DSN resolves, otherwise an `OtlpHttpExporter` pointed at a generic OTLP/HTTP endpoint; a `downstreamExporter` option overrides both.

## Installation

### Requirements

- Node.js 20 or later
- npm
- Linux with systemd or macOS with launchd for the background service (`agenttrace install`); other systems can run `agenttrace daemon` manually

### Install from source

AgentTrace is not published to npm yet. Build it from the repository:

```bash
git clone <repository-url> agenttrace
cd agenttrace
npm install
npm run build
```

`npm install` links these commands into `node_modules/.bin`:

| Command | Purpose |
| --- | --- |
| `agenttrace` | Management CLI |
| `agenttrace-claude-hook` | Claude Code hook runner |
| `agenttrace-cursor-hook` | Cursor hook runner |
| `agenttrace-codex-notify` | Codex `notify` runner |

Run the CLI from the repository with `npx agenttrace`, or add it to your `PATH`:

```bash
export PATH="$PWD/node_modules/.bin:$PATH"
```

To keep it available in new shells, add that line to your shell profile. `npm link --workspace @agenttrace/cli` also installs the `agenttrace` command globally.

### First-time setup

1. Set the Sentry DSN. See the [Sentry setup guide](docs/sentry-setup.md) for how to choose a project and get the DSN.

   ```bash
   agenttrace configure --dsn 'https://<key>@<host>/<project-id>'
   ```

   This writes `<stateDir>/config.json` with mode `0600`. The default state directory is `~/.agenttrace`. You can also set `SENTRY_DSN` instead; see [Configuration](#configuration) for precedence.

2. Install and start the background daemon service.

   ```bash
   agenttrace install
   ```

   Add `--no-start` to install the unit without starting it. On systems without systemd or launchd, the command prints manual instructions.

3. Register hooks for your harness. Do one of the following.

   ```bash
   agenttrace instrument                        # Claude Code (~/.claude/settings.json)
   agenttrace instrument --harness cursor       # Cursor (~/.cursor/hooks.json)
   agenttrace instrument --harness codex        # Codex: prints setup for ~/.codex/config.toml
   ```

   Or start a single traced session without changing your harness config:

   ```bash
   agenttrace launch claude
   agenttrace launch codex -- --full-auto
   ```

4. Check that the daemon and hooks work.

   ```bash
   agenttrace doctor
   ```

### Update

Pull the new code, rebuild, and restart the daemon. The service runs the built files, so a rebuild needs a restart:

```bash
git pull
npm install
npm run build
systemctl --user restart agenttrace          # Linux (systemd)
launchctl kickstart -k gui/$(id -u)/ai.agenttrace.daemon   # macOS (launchd)
```

Run `agenttrace doctor` after the restart to confirm the daemon is healthy. If you changed hook code, run `agenttrace instrument` again. Existing hooks already point at the built hook files.

### Uninstall

```bash
agenttrace uninstrument                    # remove Claude Code hooks
agenttrace uninstrument --harness cursor   # remove Cursor hooks
agenttrace uninstall                       # remove the service and hooks
agenttrace uninstall --purge               # also delete <stateDir>
```

## Configuration

AgentTrace reads the state directory from `--state-dir`, then `AGENTTRACE_STATE_DIR`, then defaults to `~/.agenttrace`.

For the export backend, the daemon uses the first value it finds in this order:

1. An explicit `downstreamExporter` passed to `createDaemonRuntime`
2. A Sentry DSN: the `dsn` option, then `SENTRY_DSN`, then `dsn` in `<stateDir>/config.json`
3. A generic OTLP/HTTP endpoint: the `otlpEndpoint` option, then `AGENTTRACE_OTLP_ENDPOINT`, then `otlpEndpoint` in `<stateDir>/config.json`

A DSN always wins over an OTLP endpoint when both are configured. Non-loopback endpoints must use `https://`; `http://` is allowed only for loopback collectors.

Run `agenttrace configure` to change the stored values:

```bash
agenttrace configure --dsn 'https://<key>@<host>/<project-id>'   # Sentry (preferred)
agenttrace configure --otlp-endpoint 'http://localhost:4318/v1/traces'  # any OTLP collector
agenttrace configure --port 4318                              # optional daemon port
```

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Live Sentry check

`scripts/sentry-smoke.mjs` sends a two-span trace (a parent `invoke_agent` turn and a child `execute_tool` span) through the full stack (daemon receiver → privacy filter → persistent queue → Sentry OTLP exporter) to a real Sentry project. Build first, then run it with a project DSN:

```bash
npm run build
SENTRY_DSN='https://<key>@<host>/<project-id>' node scripts/sentry-smoke.mjs
```

Add `--verify` to poll the Sentry CLI until the trace is queryable (ingestion is asynchronous and can take a couple of minutes) and confirm the two-span hierarchy:

```bash
SENTRY_DSN='https://<key>@<host>/<project-id>' node scripts/sentry-smoke.mjs --verify
```

`--verify` needs an authenticated `sentry` CLI; without one it prints the trace ID and exits successfully. The DSN is an ingestion key, not an admin token; do not commit it.

## Privacy Defaults

Under `DEFAULT_PRIVACY_POLICY`:

| Data | Default behavior |
| --- | --- |
| Prompt content / assistant messages | Excluded |
| Tool arguments / tool outputs / file contents | Excluded |
| Transcript content / unapproved attributes | Excluded |
| Model, agent, tool name, timing, token usage | Allowed |
| Session/conversation ID (when genuine) | Allowed |
| Error category (`error.type`) | Allowed |
| Error message (`error.message`, `status.message`) | Sanitized (secrets, paths, multiline dumps, truncated) |

## Remaining MVP work

1. Basic Sentry ingestion is proven, and the smoke script now sends a two-span trace that `--verify` confirms has the correct parent/child hierarchy. Still to verify against a real project from a live agent session: conversation grouping, token display, and error/issue grouping.
2. Claude integration is installed via `agenttrace install` + `agenttrace instrument`, or for one session with `agenttrace launch claude`. Still to verify in a real session: usage reconciliation against `/usage`, and enrichment behavior when the transcript lags `Stop`.
3. Codex: the `notify` adapter and guidance for native OTLP export are in place; verify native OTLP input against a live Codex payload (the daemon accepts OTLP/HTTP JSON, not protobuf).
4. ~~Management CLI + OS service entry~~ — shipped as `@agenttrace/cli` (`install`, `configure`, `instrument`, `doctor`, `uninstall`, `daemon`). Verify the systemd/launchd units on a real desktop session.
5. Run end-to-end acceptance for outage retry, restart recovery, queue bounds, duplicate handling, privacy defaults, and fail-open agent behavior.

## Adapters

| Harness | Instrument | Notes |
| --- | --- | --- |
| Claude Code | `agenttrace instrument` | Hooks in `~/.claude/settings.json` (all lifecycle events) |
| Cursor | `agenttrace instrument --harness cursor` | Hooks in `~/.cursor/hooks.json` |
| Codex CLI | `agenttrace instrument --harness codex` | Prints `notify`/OTLP setup for `~/.codex/config.toml` |

Use `--harness <name>` with `uninstrument` too. `--hooks <path>` / `--settings <path>` override the target file. The Cursor adapter's default event set excludes `beforeMCPExecution`/`afterMCPExecution` because Cursor also raises the generic tool events for MCP calls; register `CURSOR_MCP_HOOK_EVENTS` yourself if you want the MCP-specific pair instead.

### Launch with tracing already on

`agenttrace launch` arms tracing and then opens the harness, so tracing starts with the first turn and you do not run `instrument` first:

```bash
agenttrace launch claude                  # open Claude Code with hooks for this session
agenttrace launch claude --model sonnet   # extra arguments go to Claude Code
agenttrace launch codex -- --full-auto    # extra arguments go to Codex
```

Before the harness starts, `launch` checks the daemon. If none is live, it starts one detached in the background. It then sets up the hooks for the session:

- **Claude Code** — writes a temporary settings file and passes it with `--settings`. The hooks last for that session, and the file is deleted when the session ends. `~/.claude/settings.json` is not changed. If that file already has AgentTrace hooks, launch uses them and does not add a second set.
- **Codex** — builds an AgentTrace-owned `CODEX_HOME` at `<stateDir>/harness/codex`. It copies `auth.json` from `~/.codex` and writes your `config.toml` with a top-level `notify`. `~/.codex` is not changed. The directory is stable, so session history and `codex resume` keep working.

`agenttrace claude` and `agenttrace codex` are shortcuts for `agenttrace launch claude` and `agenttrace launch codex`. Put `--state-dir <dir>` before the harness name; arguments after the harness name go to the harness.

If no export backend is configured (no Sentry DSN and no OTLP endpoint), `launch` warns and opens the agent anyway, but spans are not delivered. Run `agenttrace configure --dsn ...` or `agenttrace configure --otlp-endpoint ...` first.

For instructions on choosing a Sentry project, configuring its DSN, checking delivery, and understanding account/email linking, see the [Sentry setup and usage guide](docs/sentry-setup.md).

### MCP usage

Wrap any MCP client or server transport with the recorder:

```ts
import { McpSpanRecorder } from "@agenttrace/core";

const recorder = new McpSpanRecorder({ serverName: "weather" });
const id = recorder.recordRequest(requestMessage);      // JSON-RPC request
const span = recorder.recordResponse(responseMessage);  // matched by id
if (span) await exporter.export([span]);
```

The recorder keeps only ids, method names, safe target identifiers (tool name, prompt name, resource URI), and timings.

## Install and instrument Claude Code

```bash
npm run build
agenttrace configure --dsn 'https://<key>@<host>/<project-id>'   # or set SENTRY_DSN
agenttrace install          # user service (systemd/launchd); --no-start to skip
agenttrace instrument       # registers hooks in ~/.claude/settings.json
agenttrace doctor           # verify the whole pipeline
agenttrace uninstall        # remove service + hooks (--purge also deletes state)
```

`agenttrace daemon` runs the receiver in the foreground for debugging. Hook commands resolve via `AGENTTRACE_HOOK_COMMAND`, then `agenttrace-claude-hook` on `PATH`, then the repo build output. Claude Code hook payloads still fail open: a hook invocation reads one JSON object from stdin and exits successfully even if the daemon is unavailable.
