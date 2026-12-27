#!/usr/bin/env node
import { runHookPayload } from "./hook-runner.js";

/**
 * Claude Code lifecycle hook entry point. Reads one JSON payload from stdin,
 * forwards normalized telemetry to the local AgentTrace daemon, and always
 * exits 0 — instrumentation must never block or break the agent.
 */
async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  let total = 0;
  const MAX_STDIN_BYTES = 1024 * 1024;

  for await (const chunk of process.stdin) {
    total += (chunk as Buffer).length;
    if (total > MAX_STDIN_BYTES) {
      break;
    }
    chunks.push(chunk as Buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim().length === 0) {
    return;
  }

  try {
    await runHookPayload(raw, { stateDir: "" });
  } catch {
    // Fail-open: telemetry errors must never surface to the agent.
  }
}

main().finally(() => process.exit(0));
