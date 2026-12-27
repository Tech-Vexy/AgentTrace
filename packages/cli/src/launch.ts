import { spawn, type SpawnOptions } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDaemonDiscovery } from "@agenttrace/core";
import { loadDaemonConfig } from "@agenttrace/daemon";
import {
  CLAUDE_HOOK_EVENTS,
  listAgentTraceHookEvents,
} from "@agenttrace/adapter-claude-code";
import { resolveCodexNotifyArgs, resolveHookCommand } from "./instrument.js";
import { resolveClaudeSettingsPath, resolveStateDir } from "./paths.js";

export const LAUNCH_HARNESSES = ["claude", "codex"] as const;
export type LaunchHarness = (typeof LAUNCH_HARNESSES)[number];

export function isLaunchHarness(value: string): value is LaunchHarness {
  return (LAUNCH_HARNESSES as readonly string[]).includes(value);
}

export interface ParsedLaunchArgs {
  harness: LaunchHarness | null;
  /** Arguments passed through to the harness binary, unchanged. */
  args: string[];
  stateDir: string | undefined;
  help: boolean;
}

/**
 * Parses `agenttrace launch [--state-dir <dir>] <harness> [--] [harness args...]`.
 * Everything after the harness name is passed through untouched, so harness
 * flags (including their own `--help`) reach the harness.
 */
export function parseLaunchArgs(argv: readonly string[]): ParsedLaunchArgs {
  let stateDir: string | undefined;
  let help = false;
  const rest: string[] = [];
  let i = 0;

  // Only leading global flags are consumed; once the harness name is seen,
  // the remaining tokens belong to the harness.
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      i += 1;
      continue;
    }
    if (arg === "--state-dir") {
      stateDir = argv[i + 1];
      i += 2;
      continue;
    }
    if (arg.startsWith("--state-dir=")) {
      stateDir = arg.slice("--state-dir=".length);
      i += 1;
      continue;
    }
    break;
  }

  if (i < argv.length && argv[i] === "--") {
    i += 1;
  }
  const candidate = i < argv.length ? argv[i]! : undefined;
  const harness: LaunchHarness | null = candidate !== undefined && isLaunchHarness(candidate) ? candidate : null;
  if (harness) {
    i += 1;
    if (argv[i] === "--") {
      i += 1;
    }
    rest.push(...argv.slice(i));
  }
  return { harness, args: rest, stateDir, help };
}

/** Claude Code settings fragment that registers the AgentTrace hook. */
export function buildClaudeLaunchSettings(
  command: string,
  events: readonly string[] = CLAUDE_HOOK_EVENTS,
): { hooks: Record<string, { hooks: { type: "command"; command: string }[] }[]> } {
  const hooks: Record<string, { hooks: { type: "command"; command: string }[] }[]> = {};
  for (const event of events) {
    hooks[event] = [{ hooks: [{ type: "command", command }] }];
  }
  return { hooks };
}

/**
 * Writes a per-session Claude settings file (mode 0600) that adds the
 * AgentTrace hooks through `--settings`. The user's own settings are never
 * modified, and the file is removed when the session ends.
 */
export function createClaudeLaunchSettings(
  command: string,
  tmpRoot: string = os.tmpdir(),
): { settingsPath: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpRoot, "agenttrace-claude-"));
  const settingsPath = path.join(dir, "settings.json");
  writeFileSync(
    settingsPath,
    `${JSON.stringify(buildClaudeLaunchSettings(command), null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    settingsPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function tomlStringArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

function bracketBalance(line: string): number {
  let balance = 0;
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inString) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "[") {
      balance += 1;
    } else if (ch === "]") {
      balance -= 1;
    }
  }
  return balance;
}

/**
 * Returns `toml` with a single top-level `notify` key set to `argv`.
 * Any earlier top-level `notify` (including a multi-line array) is removed.
 * Keys that live inside a table, and every other line, are kept as-is.
 */
export function injectCodexNotify(toml: string, argv: readonly string[]): string {
  const kept: string[] = [];
  let inTable = false;
  let skipping = false;
  let depth = 0;

  for (const line of toml.split(/\r?\n/)) {
    const trimmed = line.trimStart();

    if (!inTable && /^\[/.test(trimmed)) {
      inTable = true;
    }

    if (skipping) {
      depth += bracketBalance(line);
      if (depth <= 0) {
        skipping = false;
      }
      continue;
    }

    if (!inTable && /^notify\s*=/.test(trimmed)) {
      depth = bracketBalance(line);
      if (depth > 0) {
        skipping = true;
      }
      continue;
    }

    kept.push(line);
  }

  // Drop the blank lines the removal may have left at the top so the new key
  // sits on the first line.
  while (kept.length > 0 && kept[0]!.trim() === "") {
    kept.shift();
  }

  const body = kept.join("\n").replace(/\n+$/, "");
  const notifyLine = `notify = ${tomlStringArray(argv)}`;
  return body.length > 0 ? `${notifyLine}\n${body}\n` : `${notifyLine}\n`;
}

export interface PrepareCodexHomeOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  notifyArgs: readonly string[];
  /** Source Codex home. Defaults to `CODEX_HOME` or `~/.codex`. */
  sourceHome?: string | undefined;
}

/**
 * Builds an AgentTrace-owned Codex home under the state directory, then
 * copies the user's credentials and config into it, adding the `notify` key.
 * The user's `~/.codex` is never modified. The directory is stable so Codex
 * sessions, history, and `codex resume` keep working across launches.
 */
export function prepareCodexHome(options: PrepareCodexHomeOptions): string {
  const env = options.env ?? process.env;
  const sourceHome =
    options.sourceHome ??
    env.CODEX_HOME ??
    path.join(env.HOME ?? os.homedir(), ".codex");
  const home = path.join(options.stateDir, "harness", "codex");
  mkdirSync(home, { recursive: true, mode: 0o700 });

  const authSource = path.join(sourceHome, "auth.json");
  if (existsSync(authSource)) {
    const authTarget = path.join(home, "auth.json");
    // Skip the copy when the content is unchanged so repeated launches do
    // not rewrite credentials (and bump mtime) on every start.
    const nextAuth = readFileSync(authSource);
    const currentAuth = existsSync(authTarget) ? readFileSync(authTarget) : null;
    if (currentAuth === null || !currentAuth.equals(nextAuth)) {
      writeFileSync(authTarget, nextAuth, { mode: 0o600 });
    }
    chmodSync(authTarget, 0o600);
  }

  const configSource = path.join(sourceHome, "config.toml");
  const original = existsSync(configSource) ? readFileSync(configSource, "utf8") : "";
  const next = injectCodexNotify(original, options.notifyArgs);
  const configTarget = path.join(home, "config.toml");
  const current = existsSync(configTarget) ? readFileSync(configTarget, "utf8") : null;
  if (current !== next) {
    writeFileSync(configTarget, next, { encoding: "utf8", mode: 0o600 });
  }
  return home;
}

export interface DaemonStatus {
  ok: boolean;
  /** Base URL of the running daemon, when one was found or started. */
  url?: string | undefined;
  started: boolean;
  /** Why the daemon is unavailable, when `ok` is false. */
  reason?: "not-configured" | "unreachable";
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function probeDaemon(
  stateDir: string,
  fetchFn: typeof fetch,
): Promise<string | null> {
  const discoveryPath = path.join(stateDir, "daemon.json");
  if (!existsSync(discoveryPath)) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(discoveryPath, "utf8"));
  } catch {
    return null;
  }
  const info = parseDaemonDiscovery(raw);
  if (!info) {
    return null;
  }
  if (info.pid !== undefined && !pidAlive(info.pid)) {
    return null;
  }
  let token: string;
  try {
    token = readFileSync(info.tokenPath, "utf8").trim();
  } catch {
    return null;
  }
  if (token.length === 0) {
    return null;
  }
  try {
    const res = await fetchFn(`http://${info.host}:${info.port}/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return null;
    }
  } catch {
    return null;
  }
  return `http://${info.host}:${info.port}`;
}

function cliEntrypoint(): string {
  // dist/index.js inside this package; works for both repo and global installs.
  return fileURLToPath(new URL("./index.js", import.meta.url));
}

export interface SpawnedDaemon {
  unref?: () => void;
  /** Optional ChildProcess event hook used to detect an early startup exit. */
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface EnsureDaemonOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  fetchFn?: typeof fetch | undefined;
  spawnDaemon?: ((command: string, args: string[], options: SpawnOptions) => SpawnedDaemon) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/**
 * Makes sure a daemon is reachable before the harness starts, so the first
 * hook fires against a live receiver. Starts a detached daemon when needed.
 * Returns `{ ok: false, reason: "not-configured" }` when no Sentry DSN is
 * available: the launch still proceeds, but no telemetry is delivered.
 */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<DaemonStatus> {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const existing = await probeDaemon(options.stateDir, fetchFn);
  if (existing) {
    return { ok: true, url: existing, started: false };
  }

  // Surface a corrupt config.json as an error instead of pretending no DSN is
  // configured. Callers that want to keep launching catch this and continue.
  const fileConfig = loadDaemonConfig(options.stateDir);
  const dsn = env.SENTRY_DSN ?? fileConfig.dsn;
  const otlpEndpoint = env.AGENTTRACE_OTLP_ENDPOINT ?? fileConfig.otlpEndpoint;
  if (!dsn && !otlpEndpoint) {
    return { ok: false, started: false, reason: "not-configured" };
  }

  const spawnDaemon = options.spawnDaemon ?? spawn;
  let child: SpawnedDaemon;
  try {
    child = spawnDaemon(
      process.execPath,
      [cliEntrypoint(), "daemon", "--state-dir", options.stateDir],
      {
        detached: true,
        stdio: "ignore",
        env: { ...env, AGENTTRACE_STATE_DIR: options.stateDir },
      },
    );
    child.unref?.();
  } catch {
    return { ok: false, started: false, reason: "unreachable" };
  }

  // If the daemon exits or fails to spawn, fail fast instead of polling the
  // full startup window. A concurrent launch may still have started a daemon,
  // so probe once more when the failure is observed.
  let exitedEarly = false;
  if (typeof child.once === "function") {
    const markExited = () => {
      exitedEarly = true;
    };
    child.once("error", markExited);
    child.once("exit", markExited);
  }

  for (let attempt = 0; attempt < 25; attempt++) {
    const url = await probeDaemon(options.stateDir, fetchFn);
    if (url) {
      return { ok: true, url, started: true };
    }
    if (exitedEarly) {
      return { ok: false, started: true, reason: "unreachable" };
    }
    if (attempt < 24) {
      // Poll quickly during the common startup path, then back off slightly.
      await sleep(attempt < 10 ? 100 : 200);
    }
  }
  return { ok: false, started: true, reason: "unreachable" };
}

export interface LaunchChild {
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface LaunchOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  /** Test seams. */
  fetchFn?: typeof fetch | undefined;
  spawnHarness?: ((command: string, args: readonly string[], options: SpawnOptions) => LaunchChild) | undefined;
  spawnDaemon?: EnsureDaemonOptions["spawnDaemon"];
  sleep?: EnsureDaemonOptions["sleep"];
  /** Directory for the temporary Claude settings file. */
  tmpRoot?: string | undefined;
  hooksCommand?: string | undefined;
  notifyArgs?: readonly string[] | undefined;
  write?: ((line: string) => void) | undefined;
}

export interface LaunchResult {
  exitCode: number;
  daemon: DaemonStatus;
  /** Claude settings the session used, when a temporary file was written. */
  settingsPath?: string | undefined;
  codexHome?: string | undefined;
}

function runHarness(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  spawnHarness: NonNullable<LaunchOptions["spawnHarness"]>,
): Promise<number> {
  return new Promise<number>((resolve) => {
    let child: LaunchChild;
    try {
      child = spawnHarness(command, args, {
        stdio: "inherit",
        env,
        shell: process.platform === "win32",
      });
    } catch {
      resolve(127);
      return;
    }

    const forward = (signal: NodeJS.Signals) => {
      try {
        child.kill(signal);
      } catch {
        // The child may already be gone.
      }
    };
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
    for (const signal of signals) {
      process.on(signal, forward);
    }

    const cleanup = () => {
      for (const signal of signals) {
        process.off(signal, forward);
      }
    };

    child.once("error", () => {
      cleanup();
      resolve(127);
    });
    child.once("exit", (code) => {
      cleanup();
      resolve(code ?? 1);
    });
  });
}

/**
 * Launches Claude Code or Codex with tracing already active: the daemon is
 * started (or reused), the harness gets its hooks from a temporary config,
 * and the child takes over the terminal.
 */
export async function launchHarness(
  harness: LaunchHarness,
  args: readonly string[],
  options: LaunchOptions,
): Promise<LaunchResult> {
  const env = options.env ?? process.env;
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const spawnHarness =
    options.spawnHarness ??
    ((command, argv, spawnOptions) => spawn(command, [...argv], spawnOptions));

  let daemon: DaemonStatus;
  let daemonConfigError: string | null = null;
  try {
    daemon = await ensureDaemon({
      stateDir: options.stateDir,
      env,
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options.spawnDaemon !== undefined ? { spawnDaemon: options.spawnDaemon } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    });
  } catch (error) {
    daemonConfigError = error instanceof Error ? error.message : String(error);
    daemon = { ok: false, started: false, reason: "unreachable" };
  }
  if (daemon.ok) {
    write(`AgentTrace daemon: ${daemon.url}${daemon.started ? " (started)" : ""}`);
  } else if (daemon.reason === "not-configured") {
    write(
      "AgentTrace: no export backend configured (Sentry DSN or OTLP endpoint); spans will not be delivered. " +
        "Run `agenttrace configure --dsn <dsn>` or `--otlp-endpoint <url>`, then launch again.",
    );
  } else if (daemonConfigError !== null) {
    write(`AgentTrace: cannot read daemon config (${daemonConfigError}); spans will not be delivered.`);
  } else {
    write("AgentTrace: the local daemon is not reachable; spans will not be delivered.");
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    AGENTTRACE_STATE_DIR: options.stateDir,
  };

  let cleanupSettings: (() => void) | undefined;
  try {
    if (harness === "claude") {
      let command: string | undefined;
      try {
        command = options.hooksCommand ?? resolveHookCommand(env);
      } catch (error) {
        // Fail open: a broken hook install must not block the harness.
        write(
          `AgentTrace: cannot resolve the Claude hook command (${error instanceof Error ? error.message : String(error)}); launching without hooks.`,
        );
      }
      let flags: string[] = [];
      let settingsPath: string | undefined;

      if (command !== undefined) {
        const userSettings = resolveClaudeSettingsPath(undefined, env);
        // Hooks that are already registered for every session must not be added
        // a second time, or every event would be counted twice.
        if (listAgentTraceHookEvents(userSettings).length > 0) {
          write(`AgentTrace hooks: using the existing hooks in ${userSettings}`);
        } else {
          const created = createClaudeLaunchSettings(command, options.tmpRoot ?? os.tmpdir());
          cleanupSettings = created.cleanup;
          settingsPath = created.settingsPath;
          flags = ["--settings", created.settingsPath];
          write(`AgentTrace hooks: temporary settings for this session (${created.settingsPath})`);
        }
      }

      write(`Launching Claude Code${args.length > 0 ? " with your arguments" : ""}...`);
      const exitCode = await runHarness("claude", [...flags, ...args], childEnv, spawnHarness);
      return {
        exitCode,
        daemon,
        ...(settingsPath !== undefined ? { settingsPath } : {}),
      };
    }

    let notifyArgs: readonly string[] | undefined;
    try {
      notifyArgs = options.notifyArgs ?? resolveCodexNotifyArgs(env);
    } catch (error) {
      write(
        `AgentTrace: cannot resolve the Codex notify command (${error instanceof Error ? error.message : String(error)}); launching without Codex hooks.`,
      );
    }
    if (notifyArgs === undefined) {
      write(`Launching Codex...`);
      const exitCode = await runHarness("codex", [...args], childEnv, spawnHarness);
      return { exitCode, daemon };
    }
    const codexHome = prepareCodexHome({
      stateDir: options.stateDir,
      env,
      notifyArgs,
    });
    childEnv.CODEX_HOME = codexHome;
    write(`AgentTrace hooks: Codex notify in ${path.join(codexHome, "config.toml")}`);
    write(`Launching Codex...`);
    const exitCode = await runHarness("codex", [...args], childEnv, spawnHarness);
    return { exitCode, daemon, codexHome };
  } finally {
    cleanupSettings?.();
  }
}

export interface RunLaunchDeps extends Omit<LaunchOptions, "stateDir"> {
  stateDir?: string | undefined;
}

/** CLI entry for `agenttrace launch <claude|codex> [args...]`. */
export async function runLaunch(
  argv: readonly string[],
  deps: RunLaunchDeps = {},
): Promise<number> {
  const parsed = parseLaunchArgs(argv);
  const write = deps.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  if (parsed.help || !parsed.harness) {
    write(
      [
        "Usage: agenttrace launch [--state-dir <dir>] <claude|codex> [--] [harness args...]",
        "",
        "Starts the local AgentTrace daemon when needed, arms tracing for the",
        "session, then opens the harness. Arguments after the harness name go",
        "to the harness unchanged.",
        "",
        "  agenttrace launch claude",
        "  agenttrace launch claude --model sonnet",
        "  agenttrace launch codex -- --full-auto",
      ].join("\n"),
    );
    return parsed.help ? 0 : 1;
  }

  const stateDir = deps.stateDir ?? resolveStateDir(parsed.stateDir);
  const result = await launchHarness(parsed.harness, parsed.args, {
    ...deps,
    stateDir,
  });
  return result.exitCode;
}

export { resolveCodexNotifyArgs };
