#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.js";

export * from "./cli.js";
export * from "./config.js";
export * from "./doctor.js";
export * from "./instrument.js";
export * from "./launch.js";
export * from "./paths.js";
export * from "./service.js";

// Auto-run only when executed directly (node dist/index.js or the
// `agenttrace` bin symlink). Imported as a library this stays inert.
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(
        `agenttrace: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    });
}
