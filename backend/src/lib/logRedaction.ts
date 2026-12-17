/**
 * logRedaction.ts
 *
 * Request logs must not persist credentials that arrive in query strings
 * (issue #510 / B3-04). Query auth is being removed, but redacting these keys
 * at the logger boundary also covers legacy clients and any future URLs.
 */

const SENSITIVE_PARAMS = new Set([
  "token",
  "ticket",
  "access_token",
  "refresh_token",
  "api_key",
  "apikey",
  "key",
  "secret",
]);

export function redactSensitiveUrl(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex === -1) return rawUrl;

  const base = rawUrl.slice(0, queryIndex);
  const query = rawUrl.slice(queryIndex + 1);
  const redacted = query.split("&").map((part) => {
    const equalsIndex = part.indexOf("=");
    const rawKey = equalsIndex === -1 ? part : part.slice(0, equalsIndex);
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    } catch {
      // Keep the raw key when it is not valid percent-encoding.
    }
    if (!SENSITIVE_PARAMS.has(key.toLowerCase())) return part;
    return equalsIndex === -1 ? `${rawKey}=[REDACTED]` : `${rawKey}=[REDACTED]`;
  });

  return `${base}?${redacted.join("&")}`;
}
