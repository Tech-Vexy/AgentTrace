#!/usr/bin/env node
import { runCodexNotify } from "./runner.js";

/**
 * Codex `notify` entry point. Codex appends the JSON payload as the final
 * argument; stdin is accepted as a fallback. Always exits 0.
 */
async function main(): Promise<void> {
  let raw = process.argv[2] ?? "";
  if (raw.trim().length === 0) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk as Buffer);
      if (Buffer.concat(chunks).length > 1024 * 1024) {
        break;
      }
    }
    raw = Buffer.concat(chunks).toString("utf8");
  }
  if (raw.trim().length === 0) {
    return;
  }
  try {
    await runCodexNotify(raw, {});
  } catch {
    // Fail-open: telemetry errors must never surface to the agent.
  }
}

main().finally(() => process.exit(0));
