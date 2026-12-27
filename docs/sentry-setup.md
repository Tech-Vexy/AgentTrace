# Send AgentTrace traces to Sentry

AgentTrace exports OpenTelemetry traces to the Sentry project selected by its project DSN. Configure a DSN from your own Sentry project to deliver traces to your own account or team. AgentTrace does not currently sign in to Sentry, discover projects, or link an email address.

## 1. Copy a project DSN

In Sentry, open the project where you want AgentTrace traces to appear and copy its DSN from **Project Settings → Client Keys (DSN)**. Use a project you own or are authorized to send data to. If your team wants shared visibility, use the team's project DSN.

The DSN identifies a project and contains its public ingestion key. It is not a Sentry username/password or an administrative API token. Treat it as configuration: don't commit it to source control, paste it into public logs, or share it unnecessarily. A DSN can be used to submit data to its project, so rotate it in Sentry if it is exposed.

## 2. Configure AgentTrace

For a persistent local setup, pass the DSN to the CLI:

```bash
agenttrace configure --dsn 'https://<key>@<host>/<project-id>'
```

The CLI stores it in `~/.agenttrace/config.json` with owner-only permissions. Alternatively, set `SENTRY_DSN` in the environment where the AgentTrace daemon runs:

```bash
export SENTRY_DSN='https://<key>@<host>/<project-id>'
agenttrace doctor
```

An environment value takes precedence over the saved config. Avoid putting a real DSN directly in shell history or a checked-in `.env` file. For a one-off command, load it from your shell's secret manager or environment instead.

## 3. Start tracing and check delivery

For Claude Code, a typical setup is:

```bash
agenttrace install
agenttrace instrument
agenttrace doctor
agenttrace launch claude
```

For a one-session launch, `agenttrace launch claude` or `agenttrace launch codex` sets up tracing for that session. The daemon receives spans on loopback, filters them through the privacy policy, stores them in a local disk queue, then exports them to the configured Sentry project over HTTPS. The local daemon has its own bearer token; this token protects local AgentTrace endpoints and is separate from the Sentry DSN.

Check the Sentry project you selected and open its tracing/Agents views. Ingestion can take a short time. `agenttrace doctor` checks local configuration and daemon health; it does not prove that Sentry has indexed a trace. The repository also includes an optional live smoke check in the README's [Live Sentry check](../README.md#live-sentry-check) section.

## What is sent

The default privacy policy excludes prompts, assistant messages, tool arguments, tool outputs, transcript content, file contents, and unapproved attributes before spans are persisted or exported. It allows operational metadata such as model and agent names, tool names, timing, token usage, and session identifiers; error messages are sanitized. Review [Privacy Defaults](../README.md#privacy-defaults) before enabling tracing in an environment with additional data-handling rules.

## Email and account linking

AgentTrace routes traces using the configured project DSN, not an email address. Sentry alert emails and notification recipients are configured in Sentry itself. A future **Connect Sentry** flow would require a Sentry OAuth integration to authorize an account and let the user choose a project; that flow is not implemented today. The existing DSN-based setup already sends traces directly to the user's chosen Sentry project without routing them through an AgentTrace-hosted collector.

## Changing projects

Configure the new project's DSN and restart the AgentTrace daemon so it uses the updated destination. The local queue retries spans while Sentry is unavailable; if changing projects, check for queued spans with `agenttrace doctor` and let the queue drain first when you need to keep older traces in the original project. Queued spans are exported using the daemon's currently configured destination.
