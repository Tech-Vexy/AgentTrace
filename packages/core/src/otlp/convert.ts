import { GEN_AI_ATTRS, SENTRY_ATTRS, inferGenAiProvider } from "../schema/attributes.js";
import {
  AgentSpanSchema,
  type AgentSpan,
  type CoverageLevel,
  SpanKind,
  SpanStatusCode,
} from "../schema/span.js";
import { attachProvenanceAttributes } from "../provenance/coverage.js";

export interface OtlpAnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  arrayValue?: { values: OtlpAnyValue[] };
  kvlistValue?: { values: OtlpKeyValue[] };
}

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: number;
  startTimeUnixNano: string;
  endTimeUnixNano?: string;
  attributes?: OtlpKeyValue[];
  status?: {
    code?: number;
    message?: string;
  };
}

export interface OtlpScopeSpans {
  scope?: {
    name?: string;
    version?: string;
  };
  spans?: OtlpSpan[];
}

export interface OtlpResourceSpans {
  resource?: {
    attributes?: OtlpKeyValue[];
  };
  scopeSpans?: OtlpScopeSpans[];
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: OtlpResourceSpans[];
}

export interface ToOtlpOptions {
  serviceName?: string;
  serviceVersion?: string;
  scopeName?: string;
  scopeVersion?: string;
  inferSentryOp?: boolean;
}

export interface FromOtlpResult {
  spans: AgentSpan[];
  errors: string[];
}

export function encodeAnyValue(value: unknown): OtlpAnyValue {
  if (typeof value === "string") {
    return { stringValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { stringValue: String(value) };
    }
    if (Number.isInteger(value)) {
      return { intValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === "bigint") {
    return { intValue: value.toString() };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeAnyValue) } };
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    return {
      kvlistValue: {
        values: entries.map(([key, v]) => ({ key, value: encodeAnyValue(v) })),
      },
    };
  }
  return { stringValue: String(value) };
}

export function decodeAnyValue(anyValue: OtlpAnyValue | undefined): unknown {
  if (!anyValue || typeof anyValue !== "object") {
    return undefined;
  }
  if (anyValue.stringValue !== undefined) {
    return anyValue.stringValue;
  }
  if (anyValue.boolValue !== undefined) {
    return anyValue.boolValue;
  }
  if (anyValue.intValue !== undefined) {
    const parsed = Number(anyValue.intValue);
    return Number.isSafeInteger(parsed) ? parsed : anyValue.intValue;
  }
  if (anyValue.doubleValue !== undefined) {
    return anyValue.doubleValue;
  }
  if (anyValue.arrayValue !== undefined) {
    return (anyValue.arrayValue.values ?? []).map(decodeAnyValue);
  }
  if (anyValue.kvlistValue !== undefined) {
    const obj: Record<string, unknown> = {};
    for (const kv of anyValue.kvlistValue.values ?? []) {
      if (kv && typeof kv.key === "string") {
        obj[kv.key] = decodeAnyValue(kv.value);
      }
    }
    return obj;
  }
  return undefined;
}

/**
 * Maps known OpenTelemetry GenAI operation names to Sentry's `sentry.op` span operation.
 */
export function inferSentryOp(operationName: unknown): string | undefined {
  if (typeof operationName !== "string") {
    return undefined;
  }
  switch (operationName) {
    case "invoke_agent":
      return "gen_ai.invoke_agent";
    case "execute_tool":
      return "gen_ai.execute_tool";
    case "chat":
      return "gen_ai.chat";
    case "text_completion":
      return "gen_ai.text_completion";
    case "embeddings":
      return "gen_ai.embeddings";
    default: {
      // Sentry derives the op for GenAI spans as `gen_ai.<operation.name>`.
      // Cover operations not listed above (e.g. generate_content,
      // create_agent, invoke_workflow) so Sentry never falls back to `default`.
      const op = operationName.trim();
      if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(op)) {
        return undefined;
      }
      return `gen_ai.${op}`;
    }
  }
}

export function toOtlpExportRequest(
  spans: readonly AgentSpan[],
  options: ToOtlpOptions = {},
): OtlpExportTraceServiceRequest {
  const serviceName = options.serviceName ?? "agenttrace";
  const serviceVersion = options.serviceVersion ?? "0.1.0";
  const scopeName = options.scopeName ?? "agenttrace";
  const scopeVersion = options.scopeVersion ?? "0.1.0";
  const shouldInferSentryOp = options.inferSentryOp ?? true;

  const resourceAttributes: OtlpKeyValue[] = [
    { key: "service.name", value: { stringValue: serviceName } },
    { key: "service.version", value: { stringValue: serviceVersion } },
  ];

  const otlpSpans: OtlpSpan[] = spans.map((rawSpan) => {
    const span = attachProvenanceAttributes(rawSpan);
    const attrs: Record<string, unknown> = { ...span.attributes };

    if (shouldInferSentryOp && attrs[SENTRY_ATTRS.OP] === undefined) {
      const inferred = inferSentryOp(attrs[GEN_AI_ATTRS.OPERATION_NAME]);
      if (inferred !== undefined) {
        attrs[SENTRY_ATTRS.OP] = inferred;
      }
    }

    // Sentry's AI agent views group and price model calls by provider. Fill it
    // in from the model name when the adapter did not supply one.
    if (attrs[GEN_AI_ATTRS.PROVIDER_NAME] === undefined) {
      const provider = inferGenAiProvider(
        attrs[GEN_AI_ATTRS.REQUEST_MODEL] ?? attrs[GEN_AI_ATTRS.RESPONSE_MODEL],
      );
      if (provider !== undefined) {
        attrs[GEN_AI_ATTRS.PROVIDER_NAME] = provider;
      }
    }

    const kvAttributes: OtlpKeyValue[] = Object.entries(attrs)
      .filter(([, v]) => v !== undefined)
      .map(([key, value]) => ({ key, value: encodeAnyValue(value) }));

    const otlpSpan: OtlpSpan = {
      traceId: span.traceId,
      spanId: span.spanId,
      name: span.name,
      kind: span.kind,
      startTimeUnixNano: span.startTimeUnixNano,
      attributes: kvAttributes,
    };

    if (span.parentSpanId !== undefined) {
      otlpSpan.parentSpanId = span.parentSpanId;
    }
    if (span.endTimeUnixNano !== undefined) {
      otlpSpan.endTimeUnixNano = span.endTimeUnixNano;
    }
    if (span.status !== undefined) {
      otlpSpan.status = {
        code: span.status.code,
        ...(span.status.message !== undefined ? { message: span.status.message } : {}),
      };
    }

    return otlpSpan;
  });

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes },
        scopeSpans: [
          {
            scope: { name: scopeName, version: scopeVersion },
            spans: otlpSpans,
          },
        ],
      },
    ],
  };
}

function isCoverageLevel(value: unknown): value is CoverageLevel {
  return value === "direct" || value === "enriched" || value === "inferred";
}

const SPAN_KIND_BY_NAME: Record<string, number> = {
  SPAN_KIND_UNSPECIFIED: SpanKind.UNSPECIFIED,
  SPAN_KIND_INTERNAL: SpanKind.INTERNAL,
  SPAN_KIND_SERVER: SpanKind.SERVER,
  SPAN_KIND_CLIENT: SpanKind.CLIENT,
  SPAN_KIND_PRODUCER: SpanKind.PRODUCER,
  SPAN_KIND_CONSUMER: SpanKind.CONSUMER,
  UNSPECIFIED: SpanKind.UNSPECIFIED,
  INTERNAL: SpanKind.INTERNAL,
  SERVER: SpanKind.SERVER,
  CLIENT: SpanKind.CLIENT,
  PRODUCER: SpanKind.PRODUCER,
  CONSUMER: SpanKind.CONSUMER,
};

/** Accepts OTLP JSON numeric kinds and proto-JSON enum names. */
function parseSpanKind(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 5) {
    return raw;
  }
  if (typeof raw === "string") {
    const byName = SPAN_KIND_BY_NAME[raw.trim().toUpperCase()];
    if (byName !== undefined) {
      return byName;
    }
    if (/^[0-5]$/.test(raw.trim())) {
      return Number(raw.trim());
    }
  }
  return undefined;
}

const STATUS_CODE_BY_NAME: Record<string, number> = {
  STATUS_CODE_UNSET: SpanStatusCode.UNSET,
  STATUS_CODE_OK: SpanStatusCode.OK,
  STATUS_CODE_ERROR: SpanStatusCode.ERROR,
  UNSET: SpanStatusCode.UNSET,
  OK: SpanStatusCode.OK,
  ERROR: SpanStatusCode.ERROR,
};

/** Accepts OTLP JSON numeric status codes and proto-JSON enum names. */
function parseStatusCode(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 2) {
    return raw;
  }
  if (typeof raw === "string") {
    const byName = STATUS_CODE_BY_NAME[raw.trim().toUpperCase()];
    if (byName !== undefined) {
      return byName;
    }
    if (/^[0-2]$/.test(raw.trim())) {
      return Number(raw.trim());
    }
  }
  return undefined;
}

function decodeKeyValues(list: readonly OtlpKeyValue[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(list)) {
    return out;
  }
  for (const item of list) {
    if (item && typeof item.key === "string") {
      const decoded = decodeAnyValue(item.value);
      if (decoded !== undefined) {
        out[item.key] = decoded;
      }
    }
  }
  return out;
}

/**
 * Parses an OTLP/HTTP JSON `ExportTraceServiceRequest` into validated canonical `AgentSpan`s.
 */
export function fromOtlpExportRequest(payload: unknown): FromOtlpResult {
  if (!payload || typeof payload !== "object") {
    return { spans: [], errors: ["OTLP payload must be a JSON object"] };
  }

  const req = payload as { resourceSpans?: unknown };
  if (!Array.isArray(req.resourceSpans)) {
    return { spans: [], errors: ["OTLP payload is missing resourceSpans array"] };
  }

  const spans: AgentSpan[] = [];
  const errors: string[] = [];

  for (let rIdx = 0; rIdx < req.resourceSpans.length; rIdx++) {
    const resourceSpan = req.resourceSpans[rIdx] as OtlpResourceSpans | undefined;
    const resourceAttrs = decodeKeyValues(resourceSpan?.resource?.attributes);
    const defaultSource =
      typeof resourceAttrs["service.name"] === "string"
        ? resourceAttrs["service.name"]
        : "otlp";

    const scopeSpans = resourceSpan?.scopeSpans;
    if (!Array.isArray(scopeSpans)) {
      errors.push(`resourceSpans[${rIdx}].scopeSpans must be an array`);
      continue;
    }

    for (let sIdx = 0; sIdx < scopeSpans.length; sIdx++) {
      const scopeSpan = scopeSpans[sIdx];
      const rawSpans = scopeSpan?.spans;
      if (!Array.isArray(rawSpans)) {
        errors.push(`resourceSpans[${rIdx}].scopeSpans[${sIdx}].spans must be an array`);
        continue;
      }

      for (let i = 0; i < rawSpans.length; i++) {
        const raw = rawSpans[i];
        if (!raw || typeof raw !== "object") {
          errors.push(`Invalid span at resourceSpans[${rIdx}].scopeSpans[${sIdx}].spans[${i}]`);
          continue;
        }

        const attributes = decodeKeyValues(raw.attributes);
        const coverageAttr = attributes["agenttrace.coverage"];
        const sourceAttr = attributes["agenttrace.source"];
        const provenance = {
          coverage: isCoverageLevel(coverageAttr) ? coverageAttr : ("direct" as CoverageLevel),
          source: typeof sourceAttr === "string" && sourceAttr.length > 0 ? sourceAttr : defaultSource,
        };

        // OTLP JSON producers may emit `status: null` or omit it; only treat a
        // non-null object as a status so malformed input fails validation
        // rather than throwing a TypeError.
        const rawStatus =
          raw.status !== null && typeof raw.status === "object" ? raw.status : undefined;

        let kindValue: number = SpanKind.INTERNAL;
        if (raw.kind !== undefined && raw.kind !== null) {
          const parsedKind = parseSpanKind(raw.kind);
          if (parsedKind === undefined) {
            errors.push(
              `Span [${rIdx}.${sIdx}.${i}] has invalid kind: ${String(raw.kind)}`,
            );
            continue;
          }
          kindValue = parsedKind;
        }

        let statusValue: { code: number; message?: unknown } | undefined;
        if (rawStatus !== undefined) {
          let codeValue: number = SpanStatusCode.UNSET;
          if (rawStatus.code !== undefined && rawStatus.code !== null) {
            const parsedCode = parseStatusCode(rawStatus.code);
            if (parsedCode === undefined) {
              errors.push(
                `Span [${rIdx}.${sIdx}.${i}] has invalid status.code: ${String(rawStatus.code)}`,
              );
              continue;
            }
            codeValue = parsedCode;
          }
          statusValue = {
            code: codeValue,
            ...(rawStatus.message !== undefined ? { message: rawStatus.message } : {}),
          };
        }

        const startNano = String(raw.startTimeUnixNano ?? "");
        const endNano =
          raw.endTimeUnixNano !== undefined && raw.endTimeUnixNano !== null
            ? String(raw.endTimeUnixNano)
            : undefined;
        if (
          endNano !== undefined &&
          /^\d+$/.test(startNano) &&
          /^\d+$/.test(endNano) &&
          BigInt(endNano) < BigInt(startNano)
        ) {
          errors.push(
            `Span [${rIdx}.${sIdx}.${i}] has endTimeUnixNano before startTimeUnixNano`,
          );
          continue;
        }

        const candidate = {
          traceId: raw.traceId,
          spanId: raw.spanId,
          ...(raw.parentSpanId ? { parentSpanId: raw.parentSpanId } : {}),
          name: raw.name,
          startTimeUnixNano: startNano,
          ...(endNano !== undefined ? { endTimeUnixNano: endNano } : {}),
          kind: kindValue,
          ...(statusValue !== undefined ? { status: statusValue } : {}),
          attributes,
          provenance,
        };

        const parsed = AgentSpanSchema.safeParse(candidate);
        if (!parsed.success) {
          errors.push(
            `Span [${rIdx}.${sIdx}.${i}] validation failed: ${parsed.error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join(", ")}`,
          );
          continue;
        }

        const validated = parsed.data;
        const normalizedSpan: AgentSpan = {
          traceId: validated.traceId,
          spanId: validated.spanId,
          name: validated.name,
          startTimeUnixNano: validated.startTimeUnixNano,
          kind: validated.kind,
          attributes: validated.attributes,
          provenance: {
            coverage: validated.provenance.coverage,
            source: validated.provenance.source,
            ...(validated.provenance.confidence !== undefined
              ? { confidence: validated.provenance.confidence }
              : {}),
          },
          ...(validated.parentSpanId !== undefined ? { parentSpanId: validated.parentSpanId } : {}),
          ...(validated.endTimeUnixNano !== undefined
            ? { endTimeUnixNano: validated.endTimeUnixNano }
            : {}),
          ...(validated.status !== undefined
            ? {
                status: {
                  code: validated.status.code,
                  ...(validated.status.message !== undefined
                    ? { message: validated.status.message }
                    : {}),
                },
              }
            : {}),
        };

        spans.push(normalizedSpan);
      }
    }
  }

  return { spans, errors };
}
