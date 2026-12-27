import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "@agenttrace/core";

/**
 * Claude Code lifecycle events the adapter understands. Registering a hook
 * for an event the installed Claude Code version does not emit is harmless —
 * it simply never fires.
 */
export const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "StopFailure",
  "SessionEnd",
] as const;

export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number];

/** Matches any command line this adapter could have been installed as. */
const AGENTTRACE_COMMAND_PATTERN =
  /agenttrace-claude-hook|adapters[/\\]claude-code[/\\]dist[/\\]hook\.js/;

export function isAgentTraceHookCommand(command: unknown): command is string {
  return typeof command === "string" && AGENTTRACE_COMMAND_PATTERN.test(command);
}

interface HookHandler {
  type?: unknown;
  command?: unknown;
  [key: string]: unknown;
}

interface HookGroup {
  matcher?: unknown;
  hooks?: unknown;
  [key: string]: unknown;
}

interface ClaudeSettings {
  hooks?: unknown;
  [key: string]: unknown;
}

export interface HookInstallOptions {
  /** Path to the Claude Code settings.json to modify. */
  settingsPath: string;
  /** Shell command Claude Code should run for each hook event. */
  command: string;
  /** Events to register. Defaults to all events the adapter handles. */
  events?: readonly string[] | undefined;
}

export interface HookMutationResult {
  settingsPath: string;
  /** Events that gained (register) or lost (unregister) an AgentTrace hook. */
  events: string[];
  /** True when the settings file was created by this call. */
  created: boolean;
}

function defaultSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME ?? env.USERPROFILE;
  if (!home) {
    throw new Error("Cannot resolve home directory for Claude settings path");
  }
  return path.join(home, ".claude", "settings.json");
}

function readSettings(settingsPath: string): { settings: ClaudeSettings; created: boolean } {
  if (!existsSync(settingsPath)) {
    return { settings: {}, created: true };
  }
  const raw = readFileSync(settingsPath, "utf8");
  if (raw.trim().length === 0) {
    return { settings: {}, created: false };
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Refusing to modify malformed Claude settings file: ${settingsPath}`);
  }
  return { settings: parsed as ClaudeSettings, created: false };
}

function writeSettingsAtomic(settingsPath: string, settings: ClaudeSettings): void {
  // Preserve the existing file's permission bits; new files get 0600.
  let mode = 0o600;
  try {
    mode = statSync(settingsPath).mode & 0o777;
  } catch {
    // File did not exist yet.
  }
  writeFileAtomic(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, mode);
}

function hooksMap(settings: ClaudeSettings): Record<string, unknown> {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    settings.hooks = {};
    return settings.hooks as Record<string, unknown>;
  }
  return hooks as Record<string, unknown>;
}

function isOurHandler(handler: unknown): boolean {
  return (
    !!handler &&
    typeof handler === "object" &&
    isAgentTraceHookCommand((handler as HookHandler).command)
  );
}

function groupHasOurHook(group: unknown): boolean {
  if (!group || typeof group !== "object") {
    return false;
  }
  const handlers = (group as HookGroup).hooks;
  return Array.isArray(handlers) && handlers.some(isOurHandler);
}

/**
 * Registers the AgentTrace hook command for every supported Claude Code
 * lifecycle event in the given settings file. Idempotent: existing AgentTrace
 * entries are replaced, and unrelated hooks/settings are preserved untouched.
 * Never fires during registration — it only edits JSON.
 */
export function registerAgentTraceHooks(
  options: HookInstallOptions,
): HookMutationResult {
  const settingsPath = options.settingsPath;
  const { settings, created } = readSettings(settingsPath);
  const hooks = hooksMap(settings);
  const events = options.events ?? CLAUDE_HOOK_EVENTS;
  const changed: string[] = [];

  for (const event of events) {
    const existing = Array.isArray(hooks[event]) ? (hooks[event] as HookGroup[]) : [];

    // Already installed exactly as requested? Leave the event untouched.
    const ourHandlers = existing.flatMap((group) =>
      group && typeof group === "object" && Array.isArray((group as HookGroup).hooks)
        ? ((group as HookGroup).hooks as HookHandler[]).filter(isOurHandler)
        : [],
    );
    const groupsWithOurs = existing.filter(groupHasOurHook).length;
    if (
      groupsWithOurs === 1 &&
      ourHandlers.length === 1 &&
      ourHandlers[0]!.command === options.command
    ) {
      continue;
    }

    // Otherwise strip every AgentTrace handler in this event, drop groups
    // left empty, then append a single canonical entry.
    const kept = existing
      .map((group) => {
        if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
          return group;
        }
        const remaining = (group.hooks as HookHandler[]).filter((h) => !isOurHandler(h));
        if (remaining.length === (group.hooks as unknown[]).length) {
          return group;
        }
        if (remaining.length === 0) {
          return null;
        }
        return { ...group, hooks: remaining };
      })
      .filter((group): group is HookGroup => group !== null);

    kept.push({ hooks: [{ type: "command", command: options.command }] });
    hooks[event] = kept;
    changed.push(event);
  }

  if (changed.length > 0) {
    writeSettingsAtomic(settingsPath, settings);
  }
  return { settingsPath, events: changed, created };
}

/**
 * Removes every AgentTrace hook entry from the settings file, across all
 * events (not just the registered set). Empty hook groups and empty event
 * arrays are pruned; unrelated configuration is preserved.
 */
export function unregisterAgentTraceHooks(options: {
  settingsPath: string;
}): HookMutationResult {
  const settingsPath = options.settingsPath;
  const { settings, created } = readSettings(settingsPath);
  const hooks = hooksMap(settings);
  const changed: string[] = [];

  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      continue;
    }
    const kept = value
      .map((group) => {
        if (!group || typeof group !== "object") {
          return group;
        }
        const g = group as HookGroup;
        if (!Array.isArray(g.hooks)) {
          return group;
        }
        const remaining = g.hooks.filter((h) => !isOurHandler(h));
        if (remaining.length === g.hooks.length) {
          return group;
        }
        if (remaining.length === 0) {
          return null; // drop emptied group
        }
        return { ...g, hooks: remaining };
      })
      .filter((group): group is HookGroup => group !== null);

    if (kept.length !== value.length || JSON.stringify(kept) !== JSON.stringify(value)) {
      changed.push(event);
    }
    if (kept.length === 0) {
      delete hooks[event];
    } else {
      hooks[event] = kept;
    }
  }

  if (Object.keys(hooks).length === 0) {
    delete settings.hooks;
  }

  if (changed.length > 0) {
    writeSettingsAtomic(settingsPath, settings);
  }
  return { settingsPath, events: changed, created };
}

/** Lists events in a settings file that currently contain an AgentTrace hook. */
export function listAgentTraceHookEvents(settingsPath: string): string[] {
  if (!existsSync(settingsPath)) {
    return [];
  }
  let settings: ClaudeSettings;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8")) as ClaudeSettings;
  } catch {
    return [];
  }
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    return [];
  }
  const events: string[] = [];
  for (const [event, value] of Object.entries(hooks as Record<string, unknown>)) {
    if (Array.isArray(value) && value.some(groupHasOurHook)) {
      events.push(event);
    }
  }
  return events.sort();
}

export { defaultSettingsPath };
