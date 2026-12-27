import os from "node:os";
import path from "node:path";

/** Resolves the AgentTrace state directory from flag/env/default. */
export function resolveStateDir(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    flag ||
    env.AGENTTRACE_STATE_DIR ||
    path.join(env.HOME ?? os.homedir(), ".agenttrace")
  );
}

export function resolveCursorHooksPath(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (flag) {
    return flag;
  }
  const configDir = env.CURSOR_CONFIG_DIR;
  if (configDir) {
    return path.join(configDir, "hooks.json");
  }
  const home = env.HOME ?? os.homedir();
  return path.join(home, ".cursor", "hooks.json");
}

export function resolveCodexConfigPath(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (flag) {
    return flag;
  }
  if (env.CODEX_HOME) {
    return path.join(env.CODEX_HOME, "config.toml");
  }
  const home = env.HOME ?? os.homedir();
  return path.join(home, ".codex", "config.toml");
}

export function resolveClaudeSettingsPath(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (flag) {
    return flag;
  }
  const claudeDir = env.CLAUDE_CONFIG_DIR;
  if (claudeDir) {
    return path.join(claudeDir, "settings.json");
  }
  const home = env.HOME ?? os.homedir();
  return path.join(home, ".claude", "settings.json");
}
