const REDACTED = "[REDACTED]";

/**
 * Secret detection/redaction patterns.
 * Every pattern is written to NOT re-match its own replacement (`[REDACTED]`),
 * so `redactSecrets` and `sanitizeErrorMessage` are idempotent and
 * `containsSecret(redactSecrets(x))` is always false.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]+=*/gi,
  /\bBasic\s+(?!\[REDACTED\])[A-Za-z0-9+/=]{8,}/gi,
  /\bDigest\s+(?!\[REDACTED\])[^\r\n]+/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bsntrys_[A-Za-z0-9_=.-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /sentry_key=(?!\[REDACTED\])[A-Za-z0-9_-]+/gi,
  /([?&](?:token|key|api_key|apikey|secret|password|auth)=)(?!\[REDACTED\])[^&\s]+/gi,
  /(["']?(?:api[_-]?key|secret|token|password|authorization)["']?\s*[:=]\s*["']?)(?!\[REDACTED\])(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s"',}]+/gi,
];

const HOME_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[^/\s"'`]+/g,
  /\/home\/[^/\s"'`]+/g,
  /[A-Za-z]:\\Users\\[^\\\s"'`]+/g,
];

export function containsSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(value);
  });
}

export function redactSecrets(value: string): string {
  let out = value;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (match, prefix?: string) => {
      if (prefix && match.startsWith(prefix) && prefix.length < match.length) {
        return `${prefix}${REDACTED}`;
      }
      if (/^sentry_key=/i.test(match)) {
        return `sentry_key=${REDACTED}`;
      }
      if (/^Bearer\s+/i.test(match)) {
        return `Bearer ${REDACTED}`;
      }
      if (/^Basic\s+/i.test(match)) {
        return `Basic ${REDACTED}`;
      }
      if (/^Digest\s+/i.test(match)) {
        return `Digest ${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return out;
}

/**
 * Replaces absolute user home directories with `<home>` so usernames do not leak.
 */
export function normalizeHomePaths(value: string): string {
  let out = value;
  for (const homePattern of HOME_PATH_PATTERNS) {
    out = out.replace(homePattern, "<home>");
  }
  return out;
}

/**
 * Sanitizes error messages before persistence or export:
 * - Collapses newlines (prevents multiline code/file dumps).
 * - Redacts secrets, tokens, auth headers, and query credentials.
 * - Normalizes absolute user home paths.
 * - Truncates long quoted payloads and bounds overall length.
 */
export function sanitizeErrorMessage(raw: string, maxLength = 240): string {
  let out = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  out = redactSecrets(out);
  out = normalizeHomePaths(out);

  // Collapse long quoted strings that may embed prompt or file snippets
  out = out.replace(/(["'`])(?:\\.|(?!\1).){40,}\1/g, "$1[REDACTED_SNIPPET]$1");

  if (out.length > maxLength) {
    out = `${out.slice(0, Math.max(0, maxLength - 3))}...`;
  }

  return out;
}

export function sanitizeSpanName(name: string, maxLength = 120): string {
  let out = name.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  out = redactSecrets(out);
  out = normalizeHomePaths(out);
  if (out.length > maxLength) {
    out = `${out.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return out.length > 0 ? out : "unnamed_span";
}
