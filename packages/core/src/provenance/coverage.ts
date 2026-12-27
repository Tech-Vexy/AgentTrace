import { AGENTTRACE_ATTRS, NORMALIZATION_VERSION } from "../schema/attributes.js";
import type { AgentSpan, CoverageLevel } from "../schema/span.js";

export interface CoverageSummary {
  direct: number;
  enriched: number;
  inferred: number;
}

export function createEmptyCoverageSummary(): CoverageSummary {
  return { direct: 0, enriched: 0, inferred: 0 };
}

export function recordCoverage(summary: CoverageSummary, level: CoverageLevel): void {
  summary[level] += 1;
}

export function summarizeCoverage(spans: readonly AgentSpan[]): CoverageSummary {
  const summary = createEmptyCoverageSummary();
  for (const span of spans) {
    recordCoverage(summary, span.provenance.coverage);
  }
  return summary;
}

/**
 * Ensures canonical AgentTrace provenance metadata attributes are present on a span.
 * Preserves existing adapter/enrichment metadata if already set.
 */
export function attachProvenanceAttributes(span: AgentSpan): AgentSpan {
  const nextAttributes: Record<string, unknown> = {
    ...span.attributes,
    [AGENTTRACE_ATTRS.COVERAGE]: span.provenance.coverage,
    [AGENTTRACE_ATTRS.SOURCE]: span.provenance.source,
    [AGENTTRACE_ATTRS.NORMALIZATION_VERSION]: NORMALIZATION_VERSION,
  };

  if (nextAttributes[AGENTTRACE_ATTRS.ADAPTER] === undefined) {
    nextAttributes[AGENTTRACE_ATTRS.ADAPTER] = span.provenance.source;
  }

  return {
    ...span,
    attributes: nextAttributes,
  };
}
