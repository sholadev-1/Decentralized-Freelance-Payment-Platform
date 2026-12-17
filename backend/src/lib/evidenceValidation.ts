/**
 * evidenceValidation.ts
 *
 * Server-side validation for dispute evidence attachments (issue #516).
 *
 * Evidence is stored in the database and later rendered by the other party and
 * the arbitration panel, so it is treated as untrusted input:
 *
 * - inline `data:` URLs must be base64 for an allowlisted passive MIME type,
 *   decode within the 2 MiB cap, and their leading magic bytes must match the
 *   declared type (PDF / PNG / JPEG / WebP / plain UTF-8 text);
 * - remote links must be HTTPS URLs on a public, multi-label hostname (no IP
 *   literals, credentials, localhost, or internal/metadata names). The API never
 *   fetches a remote URL; the policy exists so a future fetch feature cannot be
 *   pointed at an internal service.
 *
 * The same allowlist and 2 MiB cap are mirrored in
 * `frontend/src/lib/disputeEvidence.ts`; keep the two in sync.
 */

import { isIP } from "node:net";

/** Largest attachment accepted, matching the client's own check. */
export const MAX_EVIDENCE_FILE_BYTES = 2 * 1024 * 1024;

/** Base64 inflates by ~4/3, so a data URL may be that much larger plus its header. */
export const MAX_EVIDENCE_DATA_URL_CHARS =
  Math.ceil((MAX_EVIDENCE_FILE_BYTES * 4) / 3) + 4096;

/** Passive file types a party may attach as evidence. */
export const ALLOWED_EVIDENCE_MIME_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "text/plain",
] as const;

export type AllowedEvidenceMimeType = (typeof ALLOWED_EVIDENCE_MIME_TYPES)[number];

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_EVIDENCE_MIME_TYPES);

const DATA_URL_PATTERN =
  /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
];

export function isAllowedEvidenceMimeType(
  value: string | null | undefined,
): value is AllowedEvidenceMimeType {
  return typeof value === "string" && ALLOWED_MIME_SET.has(value.trim().toLowerCase());
}

function normalizeMime(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function startsWithBytes(buffer: Buffer, bytes: number[], offset = 0): boolean {
  if (buffer.length < offset + bytes.length) return false;
  return bytes.every((byte, index) => buffer[offset + index] === byte);
}

function hasAllowedMagicBytes(mime: string, buffer: Buffer): boolean {
  switch (mime) {
    case "application/pdf":
      return buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-";
    case "image/png":
      return startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return startsWithBytes(buffer, [0xff, 0xd8, 0xff]);
    case "image/webp":
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
        buffer.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "text/plain":
      if (buffer.includes(0)) return false;
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        return true;
      } catch {
        return false;
      }
    default:
      return false;
  }
}

export type EvidenceUrlValidation =
  | { ok: true; kind: "data" | "remote"; mimeType: string; byteLength: number | null }
  | { ok: false; message: string };

/**
 * Validate a `data:` URL. Only canonical base64 is accepted, and the decoded
 * bytes must match the declared image/document signature.
 */
export function validateEvidenceDataUrl(value: string): EvidenceUrlValidation {
  if (value.length > MAX_EVIDENCE_DATA_URL_CHARS) {
    return { ok: false, message: "Attachment must be 2 MB or smaller" };
  }
  const match = DATA_URL_PATTERN.exec(value);
  if (!match) {
    return {
      ok: false,
      message: "data: attachments must be base64-encoded with an explicit MIME type",
    };
  }
  const mime = match[1].toLowerCase();
  const payload = match[2];
  if (!isAllowedEvidenceMimeType(mime)) {
    return {
      ok: false,
      message: `Unsupported attachment type: only PDF, PNG, JPEG, WebP, and plain text are allowed`,
    };
  }
  if (payload.length === 0 || payload.length % 4 !== 0) {
    return { ok: false, message: "Attachment contains malformed base64 data" };
  }
  let buffer: Buffer;
  try {
    buffer = Buffer.from(payload, "base64");
  } catch {
    return { ok: false, message: "Attachment contains malformed base64 data" };
  }
  // Re-encoding rejects non-zero trailing bits and padding in the middle.
  if (buffer.length === 0 || buffer.toString("base64") !== payload) {
    return { ok: false, message: "Attachment contains malformed base64 data" };
  }
  if (buffer.length > MAX_EVIDENCE_FILE_BYTES) {
    return { ok: false, message: "Attachment must be 2 MB or smaller" };
  }
  if (!hasAllowedMagicBytes(mime, buffer)) {
    return {
      ok: false,
      message: "Attachment content does not match its declared file type",
    };
  }
  return { ok: true, kind: "data", mimeType: mime, byteLength: buffer.length };
}

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253) return false;
  const bareHost = host.replace(/^\[|\]$/g, "");
  // URL parsing normalizes numeric IPv4 forms to dotted quads, so this catches
  // 127.0.0.1, 169.254.169.254, decimal/octal encodings and IPv6 literals.
  if (isIP(bareHost) !== 0) return false;
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return false;
  }
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
    )
  ) {
    return false;
  }
  const tld = labels[labels.length - 1];
  return /^[a-z]{2,63}$/i.test(tld) || /^xn--[a-z0-9-]{1,59}$/i.test(tld);
}

/** Validate a remote HTTP(S) evidence link (HTTPS only, public hostname). */
export function validateEvidenceRemoteUrl(value: string): EvidenceUrlValidation {
  if (value.length > 2048) {
    return { ok: false, message: "Attachment URL is too long" };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: "fileUrl must be a valid URL" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, message: "Remote attachments must use HTTPS" };
  }
  if (url.username || url.password) {
    return { ok: false, message: "Remote attachment URLs must not include credentials" };
  }
  if (url.port && url.port !== "443") {
    return { ok: false, message: "Remote attachment URLs must use the default HTTPS port" };
  }
  if (!isPublicHostname(url.hostname)) {
    return { ok: false, message: "Remote attachment URL host is not allowed" };
  }
  return { ok: true, kind: "remote", mimeType: "", byteLength: null };
}

export interface EvidenceAttachmentInput {
  fileName?: string;
  fileUrl?: string;
  fileSize?: number;
  fileType?: string;
}

export type EvidenceAttachmentValidation =
  | { ok: true; normalizedFileType: string | null }
  | { ok: false; message: string };

/**
 * Validate the attachment portion of an evidence submission. `note`-only
 * submissions bypass this (the caller only calls it when a file is present).
 */
export function validateEvidenceAttachment(
  input: EvidenceAttachmentInput,
): EvidenceAttachmentValidation {
  const fileUrl = input.fileUrl?.trim() ?? "";
  if (!fileUrl) {
    return { ok: false, message: "fileUrl is required for an attachment" };
  }
  const declaredType = normalizeMime(input.fileType);
  if (declaredType && !isAllowedEvidenceMimeType(declaredType)) {
    return {
      ok: false,
      message: "Unsupported attachment type: only PDF, PNG, JPEG, WebP, and plain text are allowed",
    };
  }

  const result = fileUrl.startsWith("data:")
    ? validateEvidenceDataUrl(fileUrl)
    : validateEvidenceRemoteUrl(fileUrl);
  if (!result.ok) return result;

  if (result.kind === "data") {
    if (declaredType && declaredType !== result.mimeType) {
      return {
        ok: false,
        message: "fileType must match the MIME type in the data URL",
      };
    }
    if (input.fileSize !== undefined && input.fileSize !== result.byteLength) {
      return {
        ok: false,
        message: "fileSize must match the decoded attachment size",
      };
    }
    return { ok: true, normalizedFileType: result.mimeType };
  }

  if (!declaredType) {
    return {
      ok: false,
      message: "fileType is required for remote attachments",
    };
  }
  return { ok: true, normalizedFileType: declaredType };
}
