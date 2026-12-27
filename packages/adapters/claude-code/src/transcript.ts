import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { TokenUsageInput } from "@agenttrace/core";

export interface TranscriptUsage {
  usage: TokenUsageInput;
  model?: string;
  /** Number of distinct assistant messages summed into `usage`. */
  messagesFound: number;
}

/** Extracts turn usage from a transcript; injected for testability. */
export type EnrichFn = (
  transcriptPath: string,
  sinceMs: number,
  untilMs?: number,
) => TranscriptUsage | null;

const DEFAULT_TAIL_BYTES = 512 * 1024;
const MAX_LINE_BYTES = 256 * 1024;

interface TranscriptUsageRaw {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  reasoning_output_tokens?: unknown;
}

function asTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

/**
 * Reads the tail of a Claude Code transcript JSONL file and sums assistant
 * message usage for entries at or after `sinceMs`. Bounded: only the last
 * `maxTailBytes` are read and oversized lines are skipped. Returns null when
 * no usable usage is found. Never returns message content.
 */
export function extractTurnUsage(
  transcriptPath: string,
  sinceMs: number,
  maxTailBytesOrOptions:
    | number
    | { maxTailBytes?: number | undefined; untilMs?: number | undefined } = DEFAULT_TAIL_BYTES,
  untilMsParam?: number,
): TranscriptUsage | null {
  const maxTailBytes =
    typeof maxTailBytesOrOptions === "number"
      ? maxTailBytesOrOptions
      : (maxTailBytesOrOptions.maxTailBytes ?? DEFAULT_TAIL_BYTES);
  const untilMs =
    typeof maxTailBytesOrOptions === "number"
      ? untilMsParam
      : maxTailBytesOrOptions.untilMs;
  let size: number;
  try {
    size = statSync(transcriptPath).size;
  } catch {
    return null;
  }
  if (size === 0) {
    return null;
  }

  const readBytes = Math.min(size, maxTailBytes);
  const offset = size - readBytes;
  const buffer = Buffer.alloc(readBytes);
  let fd: number;
  try {
    fd = openSync(transcriptPath, "r");
  } catch {
    return null;
  }
  try {
    readSync(fd, buffer, 0, readBytes, offset);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }

  const text = buffer.toString("utf8");
  // If we read a tail, the first line is probably truncated — drop it. When
  // the tail has no newline at all, drop the whole (partial) line.
  const firstNewline = text.indexOf("\n");
  const lines =
    offset > 0
      ? (firstNewline === -1 ? [] : text.slice(firstNewline + 1).split("\n"))
      : text.split("\n");

  const seen = new Set<string>();
  const totals: Required<{
    [K in keyof TokenUsageInput]-?: number;
  }> = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
  };
  const has: Record<keyof TokenUsageInput, boolean> = {
    inputTokens: false,
    outputTokens: false,
    cacheReadInputTokens: false,
    cacheCreationInputTokens: false,
    reasoningOutputTokens: false,
  };
  let model: string | undefined;
  let messagesFound = 0;

  for (const line of lines) {
    if (line.length === 0 || line.length > MAX_LINE_BYTES) {
      continue;
    }
    let entry: {
      type?: unknown;
      timestamp?: unknown;
      uuid?: unknown;
      requestId?: unknown;
      message?: { model?: unknown; usage?: TranscriptUsageRaw };
    };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    if (entry.type !== "assistant" || typeof entry.timestamp !== "string") {
      continue;
    }
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts) || ts < sinceMs) {
      continue;
    }
    if (untilMs !== undefined && ts > untilMs) {
      continue;
    }

    const dedupKey =
      typeof entry.uuid === "string"
        ? entry.uuid
        : typeof entry.requestId === "string"
          ? entry.requestId
          : null;
    if (dedupKey !== null) {
      if (seen.has(dedupKey)) {
        continue;
      }
      seen.add(dedupKey);
    }

    const usage = entry.message?.usage;
    if (!usage || typeof usage !== "object") {
      continue;
    }

    const input = asTokenCount(usage.input_tokens);
    const output = asTokenCount(usage.output_tokens);
    const cacheRead = asTokenCount(usage.cache_read_input_tokens);
    const cacheCreation = asTokenCount(usage.cache_creation_input_tokens);
    const reasoning = asTokenCount(usage.reasoning_output_tokens);

    if (input !== undefined) {
      totals.inputTokens += input;
      has.inputTokens = true;
    }
    if (output !== undefined) {
      totals.outputTokens += output;
      has.outputTokens = true;
    }
    if (cacheRead !== undefined) {
      totals.cacheReadInputTokens += cacheRead;
      has.cacheReadInputTokens = true;
    }
    if (cacheCreation !== undefined) {
      totals.cacheCreationInputTokens += cacheCreation;
      has.cacheCreationInputTokens = true;
    }
    if (reasoning !== undefined) {
      totals.reasoningOutputTokens += reasoning;
      has.reasoningOutputTokens = true;
    }

    if (typeof entry.message?.model === "string" && entry.message.model.length > 0) {
      model = entry.message.model;
    }
    messagesFound += 1;
  }

  if (messagesFound === 0) {
    return null;
  }

  const result: TokenUsageInput = {};
  if (has.inputTokens) result.inputTokens = totals.inputTokens;
  if (has.outputTokens) result.outputTokens = totals.outputTokens;
  if (has.cacheReadInputTokens) result.cacheReadInputTokens = totals.cacheReadInputTokens;
  if (has.cacheCreationInputTokens) {
    result.cacheCreationInputTokens = totals.cacheCreationInputTokens;
  }
  if (has.reasoningOutputTokens) {
    result.reasoningOutputTokens = totals.reasoningOutputTokens;
  }

  return {
    usage: result,
    ...(model !== undefined ? { model } : {}),
    messagesFound,
  };
}
