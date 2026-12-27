import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "@agenttrace/core";

/**
 * Cursor events this adapter understands. `beforeMCPExecution` and
 * `afterMCPExecution` are offered separately because Cursor also raises the
 * generic `preToolUse`/`postToolUse` events for MCP tools; registering both
 * would double count, so the default set leaves the MCP-specific pair out.
 */
export const CURSOR_HOOK_EVENTS = [
  "sessionStart",
  "sessionEnd",
  "beforeSubmitPrompt",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
  "stop",
] as const;

/** Opt-in MCP hook events (do not combine with the generic tool events). */
export const CURSOR_MCP_HOOK_EVENTS = [
  "beforeMCPExecution",
  "afterMCPExecution",
] as const;

const AGENTTRACE_COMMAND_PATTERN =
  /agenttrace-cursor-hook|adapters[/\\]cursor[/\\]dist[/\\]hook\.js/;

export function isAgentTraceCursorCommand(command: unknown): command is string {
  return typeof command === "string" && AGENTTRACE_COMMAND_PATTERN.test(command);
}

interface CursorHookDef {
  command?: unknown;
  [key: string]: unknown;
}

interface CursorHooksFile {
  version?: unknown;
  hooks?: unknown;
  [key: string]: unknown;
}

export interface CursorHookInstallOptions {
  /** Path to `.cursor/hooks.json`. */
  hooksPath: string;
  /** Shell command Cursor should run for each hook event. */
  command: string;
  events?: readonly string[] | undefined;
}

export interface CursorHookMutationResult {
  hooksPath: string;
  events: string[];
  created: boolean;
}

function readHooks(hooksPath: string): { data: CursorHooksFile; created: boolean } {
  if (!existsSync(hooksPath)) {
    return { data: { version: 1 }, created: true };
  }
  const raw = readFileSync(hooksPath, "utf8");
  if (raw.trim().length === 0) {
    return { data: { version: 1 }, created: false };
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Refusing to modify malformed Cursor hooks file: ${hooksPath}`);
  }
  const data = parsed as CursorHooksFile;
  if (data.version === undefined) {
    data.version = 1;
  }
  return { data, created: false };
}

function writeHooksAtomic(hooksPath: string, data: CursorHooksFile): void {
  let mode = 0o600;
  try {
    mode = statSync(hooksPath).mode & 0o777;
  } catch {
    // New file.
  }
  writeFileAtomic(hooksPath, `${JSON.stringify(data, null, 2)}\n`, mode);
}

function hooksMap(data: CursorHooksFile): Record<string, unknown> {
  const hooks = data.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    data.hooks = {};
    return data.hooks as Record<string, unknown>;
  }
  return hooks as Record<string, unknown>;
}

function isOurEntry(entry: unknown): boolean {
  return (
    !!entry && typeof entry === "object" && isAgentTraceCursorCommand((entry as CursorHookDef).command)
  );
}

function eventHasOurHook(value: unknown): boolean {
  return Array.isArray(value) && value.some(isOurEntry);
}

export function registerCursorHooks(options: CursorHookInstallOptions): CursorHookMutationResult {
  const hooksPath = options.hooksPath;
  const { data, created } = readHooks(hooksPath);
  const hooks = hooksMap(data);
  const events = options.events ?? CURSOR_HOOK_EVENTS;
  const changed: string[] = [];

  for (const event of events) {
    const existing = Array.isArray(hooks[event]) ? (hooks[event] as CursorHookDef[]) : [];
    const ours = existing.filter(isOurEntry);
    if (ours.length === 1 && ours[0]!.command === options.command) {
      continue;
    }
    const kept = existing.filter((entry) => !isOurEntry(entry));
    kept.push({ command: options.command });
    hooks[event] = kept;
    changed.push(event);
  }

  if (changed.length > 0) {
    writeHooksAtomic(hooksPath, data);
  }
  return { hooksPath, events: changed, created };
}

export function unregisterCursorHooks(options: { hooksPath: string }): CursorHookMutationResult {
  const hooksPath = options.hooksPath;
  const { data, created } = readHooks(hooksPath);
  const hooks = hooksMap(data);
  const changed: string[] = [];

  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      continue;
    }
    const kept = value.filter((entry) => !isOurEntry(entry));
    if (kept.length !== value.length) {
      changed.push(event);
      if (kept.length === 0) {
        delete hooks[event];
      } else {
        hooks[event] = kept;
      }
    }
  }

  if (Object.keys(hooks).length === 0) {
    delete data.hooks;
  }
  if (changed.length > 0) {
    writeHooksAtomic(hooksPath, data);
  }
  return { hooksPath, events: changed, created };
}

export function listCursorHookEvents(hooksPath: string): string[] {
  if (!existsSync(hooksPath)) {
    return [];
  }
  let data: CursorHooksFile;
  try {
    data = JSON.parse(readFileSync(hooksPath, "utf8")) as CursorHooksFile;
  } catch {
    return [];
  }
  const hooks = data.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    return [];
  }
  const events: string[] = [];
  for (const [event, value] of Object.entries(hooks as Record<string, unknown>)) {
    if (eventHasOurHook(value)) {
      events.push(event);
    }
  }
  return events.sort();
}

export function defaultCursorHooksPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME ?? env.USERPROFILE;
  if (!home) {
    throw new Error("Cannot resolve home directory for Cursor hooks path");
  }
  const configDir = env.CURSOR_CONFIG_DIR ?? path.join(home, ".cursor");
  return path.join(configDir, "hooks.json");
}
