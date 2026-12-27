import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  registerAgentTraceHooks,
  unregisterAgentTraceHooks,
  CLAUDE_HOOK_EVENTS,
  type HookMutationResult,
} from "@agenttrace/adapter-claude-code";
import {
  registerCursorHooks,
  unregisterCursorHooks,
  CURSOR_HOOK_EVENTS,
  type CursorHookMutationResult,
} from "@agenttrace/adapter-cursor";

/**
 * Resolves the argv Codex should run for `notify`. Codex takes an argv array,
 * not a shell string. Precedence: AGENTTRACE_CODEX_NOTIFY_COMMAND env →
 * agenttrace-codex-notify on PATH → workspace build output.
 */
export function resolveCodexNotifyArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.AGENTTRACE_CODEX_NOTIFY_COMMAND) {
    return splitCommandLine(env.AGENTTRACE_CODEX_NOTIFY_COMMAND);
  }
  const onPath = findOnPath("agenttrace-codex-notify", env.PATH);
  if (onPath) {
    return [onPath];
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const hookJs = path.resolve(here, "..", "..", "adapters", "codex", "dist", "hook.js");
  if (existsSync(hookJs)) {
    return [process.execPath, hookJs];
  }
  throw new Error(
    "Cannot locate the AgentTrace Codex notify executable. Build the workspace (npm run build) " +
      "or set AGENTTRACE_CODEX_NOTIFY_COMMAND.",
  );
}

/** Splits a command line into argv, honouring single and double quotes. */
export function splitCommandLine(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken || current.length > 0) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
    }
  }
  if (hasToken || current.length > 0) {
    args.push(current);
  }
  return args;
}

/**
 * Resolves the shell command Claude Code should execute for the hook.
 * Precedence: AGENTTRACE_HOOK_COMMAND env → agenttrace-claude-hook on PATH →
 * the workspace/repo build output next to this package.
 */
export function resolveHookCommand(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENTTRACE_HOOK_COMMAND) {
    return env.AGENTTRACE_HOOK_COMMAND;
  }

  const onPath = findOnPath("agenttrace-claude-hook", env.PATH);
  if (onPath) {
    return onPath;
  }

  // Repo layout: packages/cli/{src,dist}/<file> → packages/adapters/claude-code/dist/hook.js
  const here = path.dirname(fileURLToPath(import.meta.url));
  const hookJs = path.resolve(
    here,
    "..",
    "..",
    "adapters",
    "claude-code",
    "dist",
    "hook.js",
  );
  if (existsSync(hookJs)) {
    return `"${process.execPath}" "${hookJs}"`;
  }

  throw new Error(
    "Cannot locate the AgentTrace hook executable. Build the workspace (npm run build) " +
      "or install @agenttrace/adapter-claude-code so `agenttrace-claude-hook` is on PATH, " +
      "or set AGENTTRACE_HOOK_COMMAND.",
  );
}

/**
 * Resolves the shell command Cursor should execute for its hooks. Mirrors the
 * Claude resolution order: AGENTTRACE_CURSOR_HOOK_COMMAND env →
 * agenttrace-cursor-hook on PATH → workspace build output.
 */
export function resolveCursorHookCommand(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENTTRACE_CURSOR_HOOK_COMMAND) {
    return env.AGENTTRACE_CURSOR_HOOK_COMMAND;
  }
  const onPath = findOnPath("agenttrace-cursor-hook", env.PATH);
  if (onPath) {
    return onPath;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const hookJs = path.resolve(here, "..", "..", "adapters", "cursor", "dist", "hook.js");
  if (existsSync(hookJs)) {
    return `"${process.execPath}" "${hookJs}"`;
  }
  throw new Error(
    "Cannot locate the AgentTrace Cursor hook executable. Build the workspace (npm run build) " +
      "or set AGENTTRACE_CURSOR_HOOK_COMMAND.",
  );
}

function findOnPath(name: string, pathEnv: string | undefined): string | null {
  if (!pathEnv) {
    return null;
  }
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not executable or not present; keep looking.
    }
  }
  return null;
}

export interface InstrumentOptions {
  settingsPath: string;
  command?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export function instrumentClaude(options: InstrumentOptions): HookMutationResult & {
  command: string;
} {
  const command = options.command ?? resolveHookCommand(options.env ?? process.env);
  const result = registerAgentTraceHooks({
    settingsPath: options.settingsPath,
    command,
    events: CLAUDE_HOOK_EVENTS,
  });
  return { ...result, command };
}

export function uninstrumentClaude(options: {
  settingsPath: string;
}): HookMutationResult {
  return unregisterAgentTraceHooks({ settingsPath: options.settingsPath });
}

export interface InstrumentCursorOptions {
  hooksPath: string;
  command?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export function instrumentCursor(
  options: InstrumentCursorOptions,
): CursorHookMutationResult & { command: string } {
  const command = options.command ?? resolveCursorHookCommand(options.env ?? process.env);
  const result = registerCursorHooks({
    hooksPath: options.hooksPath,
    command,
    events: CURSOR_HOOK_EVENTS,
  });
  return { ...result, command };
}

export function uninstrumentCursor(options: { hooksPath: string }): CursorHookMutationResult {
  return unregisterCursorHooks({ hooksPath: options.hooksPath });
}
