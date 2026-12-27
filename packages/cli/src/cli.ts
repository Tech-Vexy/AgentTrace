import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createDaemonRuntime } from "@agenttrace/daemon";
import {
  readDaemonConfig,
  redactDsn,
  validateDsn,
  validateOtlpEndpoint,
  writeDaemonConfig,
} from "./config.js";
import { runDoctor } from "./doctor.js";
import {
  instrumentClaude,
  instrumentCursor,
  uninstrumentClaude,
  uninstrumentCursor,
} from "./instrument.js";
import { runLaunch } from "./launch.js";
import {
  resolveClaudeSettingsPath,
  resolveCodexConfigPath,
  resolveCursorHooksPath,
  resolveStateDir,
} from "./paths.js";
import { installService, uninstallService } from "./service.js";

const USAGE = `agenttrace — local telemetry daemon manager for AI coding agents

Usage: agenttrace <command> [options]

Commands:
  launch        Launch Claude Code or Codex with tracing already active
                (launch <claude|codex> [--] [harness args...])
  install       Create state dir and install the daemon as a user service
  configure     Store the Sentry DSN (and optional port/OTLP endpoint) in
                <stateDir>/config.json
  instrument    Register AgentTrace hooks (--harness claude-code|cursor)
  uninstrument  Remove AgentTrace hooks (--harness claude-code|cursor)
  daemon        Run the daemon in the foreground (used by the service)
  doctor        Run read-only health checks across the install
  uninstall     Remove service, hooks, and optionally purge state (--purge)

Global options:
  --state-dir <dir>   Override AGENTTRACE_STATE_DIR (~/.agenttrace)
  --help              Show this help

Shortcuts: "agenttrace claude" and "agenttrace codex" are the same as
"agenttrace launch claude" and "agenttrace launch codex".
`;

export interface ParsedArgs {
  command: string | null;
  flags: Record<string, string | true>;
}

const VALUE_FLAGS = new Set([
  "state-dir",
  "dsn",
  "port",
  "otlp-endpoint",
  "harness",
  "settings",
  "command",
  "hooks",
  "config",
  "cursor-hooks",
  "codex-config",
]);

const BOOLEAN_FLAGS = new Set(["help", "no-start", "purge"]);

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | true> = {};
  let command: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const name = arg.slice(2);
        if (BOOLEAN_FLAGS.has(name)) {
          flags[name] = true;
        } else if (VALUE_FLAGS.has(name)) {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith("--")) {
            flags[name] = next;
            i += 1;
          } else {
            flags[name] = true;
          }
        } else {
          // Unknown flags never consume the following token (which may be the
          // command name), matching the explicit flag allowlist behavior.
          flags[name] = true;
        }
      }
    } else if (command === null) {
      command = arg;
    }
  }
  return { command, flags };
}

function flagString(flags: ParsedArgs["flags"], name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function flagBool(flags: ParsedArgs["flags"], name: string): boolean {
  return flags[name] === true || flags[name] === "true";
}

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function cmdInstall(flags: ParsedArgs["flags"]): Promise<number> {
  const stateDir = resolveStateDir(flagString(flags, "state-dir"));
  const result = installService({ stateDir, noStart: flagBool(flags, "no-start") });
  out(`State directory: ${stateDir}`);
  out(`Service (${result.kind}): ${result.unitPath}`);
  for (const note of result.notes) {
    out(`  note: ${note}`);
  }

  const config = readDaemonConfig(stateDir);
  if (!config.dsn && !config.otlpEndpoint && !process.env.SENTRY_DSN && !process.env.AGENTTRACE_OTLP_ENDPOINT) {
    out("");
    out("No export backend configured yet. Run one of:");
    out("  agenttrace configure --dsn https://<key>@<host>/<project-id>");
    out("  agenttrace configure --otlp-endpoint http://localhost:4318/v1/traces");
    out("then restart the service so it picks up the config.");
  }
  return 0;
}

async function cmdConfigure(flags: ParsedArgs["flags"]): Promise<number> {
  const stateDir = resolveStateDir(flagString(flags, "state-dir"));
  const dsn = flagString(flags, "dsn");
  const portRaw = flagString(flags, "port");
  const otlpEndpoint = flagString(flags, "otlp-endpoint");
  const patch: { dsn?: string; port?: number; otlpEndpoint?: string } = {};

  if (dsn !== undefined) {
    validateDsn(dsn);
    patch.dsn = dsn.trim();
  }
  if (otlpEndpoint !== undefined) {
    validateOtlpEndpoint(otlpEndpoint);
    patch.otlpEndpoint = otlpEndpoint.trim();
  }
  if (portRaw !== undefined) {
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid port: ${portRaw}`);
    }
    patch.port = port;
  }
  if (
    patch.dsn === undefined &&
    patch.port === undefined &&
    patch.otlpEndpoint === undefined
  ) {
    throw new Error("Nothing to configure; pass --dsn, --port, and/or --otlp-endpoint");
  }

  const merged = writeDaemonConfig(stateDir, patch);
  out(`Wrote ${path.join(stateDir, "config.json")}`);
  if (merged.dsn) {
    out(`  dsn: ${redactDsn(merged.dsn)}`);
  }
  if (merged.port !== undefined) {
    out(`  port: ${merged.port}`);
  }
  if (merged.otlpEndpoint !== undefined) {
    out(`  otlp endpoint: ${merged.otlpEndpoint}`);
  }
  if (merged.dsn && merged.otlpEndpoint) {
    out("  note: the DSN takes precedence; the OTLP endpoint is only a fallback");
  }
  return 0;
}

function harnessFlag(flags: ParsedArgs["flags"]): string {
  return flagString(flags, "harness") ?? "claude-code";
}

async function cmdInstrument(flags: ParsedArgs["flags"]): Promise<number> {
  const harness = harnessFlag(flags);
  const command = flagString(flags, "command");

  if (harness === "cursor") {
    const hooksPath = resolveCursorHooksPath(flagString(flags, "hooks"));
    const result = instrumentCursor({
      hooksPath,
      ...(command !== undefined ? { command } : {}),
    });
    out(`Hooks: ${result.hooksPath}`);
    out(`Hook command: ${result.command}`);
    if (result.events.length === 0) {
      out("Already registered; nothing changed.");
    } else {
      out(`Registered ${result.events.length} event(s): ${result.events.join(", ")}`);
    }
    if (result.created) {
      out("(created new hooks file)");
    }
    return 0;
  }

  if (harness === "codex") {
    out("Codex is configured through ~/.codex/config.toml, not a settings file.");
    out(`Config: ${resolveCodexConfigPath(flagString(flags, "config"))}`);
    out("");
    out("Turn-completion notifications (one turn span per finished turn):");
    out('  notify = ["agenttrace-codex-notify"]');
    out("");
    out("Native OTLP export to the local daemon (JSON, not protobuf):");
    out('  otel.exporter = "otlp-http"');
    out('  otel.exporter.otlp-http.endpoint = "http://127.0.0.1:<port>/v1/traces"');
    out("  # add an authorization header with the daemon token from <stateDir>/daemon.token");
    return 0;
  }

  if (harness !== "claude-code") {
    throw new Error(`Unknown harness: ${harness} (expected claude-code, cursor, or codex)`);
  }

  const settingsPath = resolveClaudeSettingsPath(flagString(flags, "settings"));
  const result = instrumentClaude({
    settingsPath,
    ...(command !== undefined ? { command } : {}),
  });
  out(`Settings: ${result.settingsPath}`);
  out(`Hook command: ${result.command}`);
  if (result.events.length === 0) {
    out("Already registered; nothing changed.");
  } else {
    out(`Registered ${result.events.length} event(s): ${result.events.join(", ")}`);
  }
  if (result.created) {
    out("(created new settings file)");
  }
  return 0;
}

async function cmdUninstrument(flags: ParsedArgs["flags"]): Promise<number> {
  const harness = harnessFlag(flags);
  if (harness === "cursor") {
    const hooksPath = resolveCursorHooksPath(flagString(flags, "hooks"));
    const result = uninstrumentCursor({ hooksPath });
    out(`Hooks: ${result.hooksPath}`);
    out(
      result.events.length === 0
        ? "No AgentTrace hooks found."
        : `Removed hooks from: ${result.events.join(", ")}`,
    );
    return 0;
  }
  if (harness === "codex") {
    out("Remove the `notify` entry from ~/.codex/config.toml to stop Codex telemetry.");
    return 0;
  }
  if (harness !== "claude-code") {
    throw new Error(`Unknown harness: ${harness} (expected claude-code, cursor, or codex)`);
  }

  const settingsPath = resolveClaudeSettingsPath(flagString(flags, "settings"));
  const result = uninstrumentClaude({ settingsPath });
  out(`Settings: ${result.settingsPath}`);
  if (result.events.length === 0) {
    out("No AgentTrace hooks found.");
  } else {
    out(`Removed hooks from: ${result.events.join(", ")}`);
  }
  return 0;
}

async function cmdDaemon(flags: ParsedArgs["flags"]): Promise<number> {
  const stateDir = resolveStateDir(flagString(flags, "state-dir"));
  const dsn = flagString(flags, "dsn");
  const otlpEndpoint = flagString(flags, "otlp-endpoint");
  const portRaw = flagString(flags, "port");
  let port: number | undefined;
  if (portRaw !== undefined) {
    port = Number(portRaw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid port: ${portRaw}`);
    }
  }

  const runtime = createDaemonRuntime({
    stateDir,
    ...(dsn !== undefined ? { dsn } : {}),
    ...(otlpEndpoint !== undefined ? { otlpEndpoint } : {}),
    ...(port !== undefined ? { port } : {}),
  });
  const addr = await runtime.start();
  out(`AgentTrace daemon listening on ${addr.url}`);
  out(`State: ${stateDir}`);

  // Stay alive until SIGINT/SIGTERM; resolving earlier would let the CLI
  // entrypoint call process.exit() and kill the server.
  return new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      void runtime.stop().finally(() => resolve(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function cmdDoctor(flags: ParsedArgs["flags"]): Promise<number> {
  const stateDir = resolveStateDir(flagString(flags, "state-dir"));
  const settingsPath = flagString(flags, "settings");
  const cursorHooksPath = flagString(flags, "cursor-hooks");
  const codexConfigPath = flagString(flags, "codex-config");
  const checks = await runDoctor({
    stateDir,
    ...(settingsPath !== undefined ? { settingsPath } : {}),
    ...(cursorHooksPath !== undefined ? { cursorHooksPath } : {}),
    ...(codexConfigPath !== undefined ? { codexConfigPath } : {}),
  });
  let failures = 0;
  for (const check of checks) {
    out(`${check.ok ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}`);
    if (!check.ok) {
      failures += 1;
    }
  }
  return failures === 0 ? 0 : 1;
}

async function cmdUninstall(flags: ParsedArgs["flags"]): Promise<number> {
  const stateDir = resolveStateDir(flagString(flags, "state-dir"));
  const purge = flagBool(flags, "purge");

  const svc = uninstallService({ stateDir });
  out(
    svc.removed
      ? "Service removed."
      : "No service installation found.",
  );

  const settingsPath = resolveClaudeSettingsPath(flagString(flags, "settings"));
  const hooks = uninstrumentClaude({ settingsPath });
  out(
    hooks.events.length > 0
      ? `Removed AgentTrace hooks from ${settingsPath}.`
      : `No AgentTrace hooks in ${settingsPath}.`,
  );

  const cursorHooksPath = resolveCursorHooksPath(
    flagString(flags, "cursor-hooks") ?? flagString(flags, "hooks"),
  );
  const cursorHooks = uninstrumentCursor({ hooksPath: cursorHooksPath });
  if (cursorHooks.events.length > 0) {
    out(`Removed AgentTrace hooks from ${cursorHooksPath}.`);
  }

  const codexConfigPath = resolveCodexConfigPath(
    flagString(flags, "codex-config") ?? flagString(flags, "config"),
  );
  if (existsSync(codexConfigPath)) {
    try {
      if (readFileSync(codexConfigPath, "utf8").includes("agenttrace-codex-notify")) {
        out(
          `Codex config still references AgentTrace; remove the notify entry from ${codexConfigPath} manually.`,
        );
      }
    } catch {
      // Ignore unreadable Codex config during uninstall.
    }
  }

  if (purge) {
    const { rmSync } = await import("node:fs");
    rmSync(stateDir, { recursive: true, force: true });
    out(`Purged state directory: ${stateDir}`);
  } else {
    out(`State directory kept: ${stateDir} (use --purge to delete)`);
  }
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  // `launch` owns its own parsing so harness arguments (and `--help`) are
  // forwarded unchanged instead of being read as AgentTrace flags.
  const first = argv[0];
  if (first === "launch") {
    return runLaunch(argv.slice(1));
  }
  if (first === "claude" || first === "codex") {
    return runLaunch([first, ...argv.slice(1)]);
  }

  const { command, flags } = parseArgs(argv);
  if (flags.help === true || command === null || command === "help") {
    out(USAGE);
    return flags.help === true || command !== null ? 0 : 1;
  }

  switch (command) {
    case "install":
      return cmdInstall(flags);
    case "configure":
      return cmdConfigure(flags);
    case "instrument":
      return cmdInstrument(flags);
    case "uninstrument":
      return cmdUninstrument(flags);
    case "daemon":
      return cmdDaemon(flags);
    case "doctor":
      return cmdDoctor(flags);
    case "uninstall":
      return cmdUninstall(flags);
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}
