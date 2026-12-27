import type { AgentSpan } from "@agenttrace/core";
import { classifyAttribute, DEFAULT_PRIVACY_POLICY, type PrivacyPolicy } from "./policy.js";
import { containsSecret, sanitizeErrorMessage, sanitizeSpanName } from "./sanitize.js";

export interface PrivacyFilterReport {
  policyVersion: string;
  removedKeys: string[];
  deniedKeys: string[];
  unapprovedKeys: string[];
  sanitizedKeys: string[];
  statusMessageSanitized: boolean;
  spanNameSanitized: boolean;
  provenanceSourceSanitized: boolean;
}

export interface PrivacyFilterResult {
  span: AgentSpan;
  report: PrivacyFilterReport;
}

export interface PrivacyValidationResult {
  valid: boolean;
  violations: string[];
}

function isSafeScalarOrArray(value: unknown, maxStringLength: number): unknown {
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    if (containsSecret(value)) {
      return undefined;
    }
    return value.length > maxStringLength ? value.slice(0, maxStringLength) : value;
  }
  return undefined;
}

/**
 * Applies the privacy policy to a canonical AgentSpan.
 * Must run BEFORE queue persistence or external export.
 * Never includes removed attribute values in the returned report.
 */
export function filterSpan(
  span: AgentSpan,
  policy: PrivacyPolicy = DEFAULT_PRIVACY_POLICY,
): PrivacyFilterResult {
  const safeAttributes: Record<string, unknown> = {};
  const removedKeys: string[] = [];
  const deniedKeys: string[] = [];
  const unapprovedKeys: string[] = [];
  const sanitizedKeys: string[] = [];

  for (const [key, value] of Object.entries(span.attributes)) {
    const classification = classifyAttribute(key, policy);

    if (classification === "denied") {
      removedKeys.push(key);
      deniedKeys.push(key);
      continue;
    }

    if (classification === "unapproved") {
      removedKeys.push(key);
      unapprovedKeys.push(key);
      continue;
    }

    if (classification === "sanitized") {
      if (typeof value === "string") {
        const sanitized = sanitizeErrorMessage(value, policy.maxErrorMessageLength);
        Object.defineProperty(safeAttributes, key, {
          value: sanitized,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        if (sanitized !== value) {
          sanitizedKeys.push(key);
        }
      } else {
        removedKeys.push(key);
        unapprovedKeys.push(key);
      }
      continue;
    }

    const safeValue = isSafeScalarOrArray(value, policy.maxAttributeStringLength);
    if (safeValue === undefined) {
      removedKeys.push(key);
      deniedKeys.push(key);
      continue;
    }
    // defineProperty avoids prototype mutation for keys like "__proto__".
    Object.defineProperty(safeAttributes, key, {
      value: safeValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const sanitizedName = sanitizeSpanName(span.name, policy.maxSpanNameLength);
  const spanNameSanitized = sanitizedName !== span.name;

  // Provenance metadata is exported as `agenttrace.source` / `agenttrace.adapter`,
  // so it must pass through the same scrubber as span names even though it is not
  // stored as a regular attribute.
  const sanitizedSource = sanitizeSpanName(span.provenance.source, policy.maxSpanNameLength);
  const provenanceSourceSanitized = sanitizedSource !== span.provenance.source;
  const provenance = {
    ...span.provenance,
    source: sanitizedSource,
  };

  let status = span.status;
  let statusMessageSanitized = false;
  if (span.status?.message !== undefined) {
    const sanitizedMsg = sanitizeErrorMessage(span.status.message, policy.maxErrorMessageLength);
    statusMessageSanitized = sanitizedMsg !== span.status.message;
    status = {
      code: span.status.code,
      message: sanitizedMsg,
    };
  }

  const filteredSpan: AgentSpan = {
    ...span,
    name: sanitizedName,
    attributes: safeAttributes,
    provenance,
    ...(status !== undefined ? { status } : {}),
  };

  return {
    span: filteredSpan,
    report: {
      policyVersion: policy.version,
      removedKeys,
      deniedKeys,
      unapprovedKeys,
      sanitizedKeys,
      statusMessageSanitized,
      spanNameSanitized,
      provenanceSourceSanitized,
    },
  };
}

/**
 * Final privacy validation gate run after redaction/filtering and before persistence/export.
 */
export function validatePrivacy(
  span: AgentSpan,
  policy: PrivacyPolicy = DEFAULT_PRIVACY_POLICY,
): PrivacyValidationResult {
  const violations: string[] = [];

  for (const [key, value] of Object.entries(span.attributes)) {
    const classification = classifyAttribute(key, policy);
    if (classification === "denied") {
      violations.push(`Denied attribute present: ${key}`);
    } else if (classification === "unapproved") {
      violations.push(`Unapproved attribute present: ${key}`);
    }
    if (typeof value === "string" && containsSecret(value)) {
      violations.push(`Potential secret detected in attribute: ${key}`);
    }
  }

  if (containsSecret(span.name)) {
    violations.push("Potential secret detected in span name");
  }

  if (containsSecret(span.provenance.source)) {
    violations.push("Potential secret detected in provenance source");
  }

  if (span.status?.message !== undefined && containsSecret(span.status.message)) {
    violations.push("Potential secret detected in status message");
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}
