/**
 * disputeEvidence.ts
 *
 * Client-side helpers for dispute attachments (#78, #516).
 *
 * The API accepts only passive evidence types — PDF, PNG, JPEG, WebP and plain
 * text — and rejects dangerous active content (HTML, SVG, executables). The
 * browser applies the same allowlist and size cap before reading a file so a
 * rejected selection fails fast; the server remains the security boundary and
 * additionally checks base64 canonicality and magic bytes.
 */

/** Largest attachment a party may attach to a dispute (2 MiB). */
export const MAX_DISPUTE_EVIDENCE_BYTES = 2 * 1024 * 1024;

/** Passive MIME types allowed for dispute evidence, mirroring the API. */
export const ALLOWED_DISPUTE_EVIDENCE_MIME_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "text/plain",
] as const;

export type AllowedEvidenceMimeType =
  (typeof ALLOWED_DISPUTE_EVIDENCE_MIME_TYPES)[number];

/** `accept` attribute for the evidence file picker. */
export const DISPUTE_EVIDENCE_ACCEPT =
  ".pdf,.png,.jpg,.jpeg,.webp,.txt,application/pdf,image/png,image/jpeg,image/webp,text/plain";

/** Base64 inflates by ~4/3, plus the data URL header. */
export const MAX_EVIDENCE_DATA_URL_CHARS =
  Math.ceil((MAX_DISPUTE_EVIDENCE_BYTES * 4) / 3) + 4096;

const DATA_URL_PATTERN =
  /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;

const EXTENSION_MIME_TYPES: Record<string, AllowedEvidenceMimeType> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  txt: "text/plain",
};

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
];

export function normalizeEvidenceMimeType(value: string | null | undefined): string {
  return (value ?? "").split(";")[0].trim().toLowerCase();
}

export function isAllowedEvidenceMimeType(
  value: string | null | undefined,
): value is AllowedEvidenceMimeType {
  return (ALLOWED_DISPUTE_EVIDENCE_MIME_TYPES as readonly string[]).includes(
    normalizeEvidenceMimeType(value),
  );
}

/**
 * Resolve the MIME type for a selected file. Bugs in browsers sometimes leave
 * `file.type` empty (or `application/octet-stream`) for known extensions; in
 * that case fall back to the file extension, but never override an explicitly
 * disallowed type such as `text/html`.
 */
export function resolveEvidenceFileType(
  file: Pick<File, "name" | "type">,
): AllowedEvidenceMimeType | null {
  const declared = normalizeEvidenceMimeType(file.type);
  if (declared && declared !== "application/octet-stream") {
    return isAllowedEvidenceMimeType(declared) ? declared : null;
  }
  const match = /\.([a-z0-9]+)$/i.exec(file.name.trim());
  if (!match) return null;
  return EXTENSION_MIME_TYPES[match[1].toLowerCase()] ?? null;
}

export function validateEvidenceFile(
  file: Pick<File, "name" | "size" | "type">,
): { ok: true; fileType: AllowedEvidenceMimeType } | { ok: false; message: string } {
  if (file.size > MAX_DISPUTE_EVIDENCE_BYTES) {
    return { ok: false, message: "Attachments must be 2 MB or smaller." };
  }
  const fileType = resolveEvidenceFileType(file);
  if (!fileType) {
    return {
      ok: false,
      message:
        "Unsupported attachment type: only PDF, PNG, JPEG, WebP, and plain text are allowed.",
    };
  }
  return { ok: true, fileType };
}

/**
 * Read a selected file as a base64 data URL whose header carries the validated
 * MIME type (never the browser-supplied type for an empty/unknown one).
 */
export function readFileAsDataUrl(
  file: File,
  mimeType?: AllowedEvidenceMimeType,
): Promise<string> {
  const resolved = mimeType ?? resolveEvidenceFileType(file);
  return new Promise((resolve, reject) => {
    if (!resolved) {
      reject(
        new Error(
          "Unsupported attachment type: only PDF, PNG, JPEG, WebP, and plain text are allowed.",
        ),
      );
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? "");
      const commaIndex = raw.indexOf(",");
      if (!raw.startsWith("data:") || commaIndex === -1) {
        reject(new Error(`Could not read ${file.name}`));
        return;
      }
      resolve(`data:${resolved};base64,${raw.slice(commaIndex + 1)}`);
    };
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export interface EvidenceEntryLike {
  fileName: string | null;
  fileUrl: string | null;
  fileType: string | null;
}

export type SafeEvidenceAttachment =
  | {
      kind: "inline";
      href: string;
      download: string;
      mimeType: string;
    }
  | {
      kind: "remote";
      href: string;
      mimeType: string;
    }
  | {
      kind: "unsafe";
      reason: string;
    };

function isPublicRemoteHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost") return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(":")) return false;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (labels.some((label) => !/^[a-z0-9-]{1,63}$/i.test(label) || label.startsWith("-") || label.endsWith("-"))) {
    return false;
  }
  return /^[a-z]{2,63}$/i.test(labels[labels.length - 1]) || labels[labels.length - 1].startsWith("xn--");
}

/**
 * Decide whether a stored attachment is safe to render as a link. Inline
 * evidence must be a base64 data URL for an allowlisted passive type; remote
 * evidence must be a public HTTPS URL with an allowlisted declared type. Unsafe
 * entries are shown as text and never become a clickable link.
 */
export function assessEvidenceAttachment(entry: EvidenceEntryLike): SafeEvidenceAttachment {
  const fileName = entry.fileName?.trim() || "attachment";
  const fileUrl = entry.fileUrl?.trim();
  const declared = normalizeEvidenceMimeType(entry.fileType);
  if (!fileUrl) return { kind: "unsafe", reason: "Missing attachment URL" };
  if (entry.fileType && !isAllowedEvidenceMimeType(declared)) {
    return { kind: "unsafe", reason: "Unsupported attachment type" };
  }

  if (fileUrl.startsWith("data:")) {
    if (fileUrl.length > MAX_EVIDENCE_DATA_URL_CHARS) {
      return { kind: "unsafe", reason: "Attachment is too large to preview" };
    }
    const match = DATA_URL_PATTERN.exec(fileUrl);
    if (!match) return { kind: "unsafe", reason: "Malformed data URL" };
    const mimeType = normalizeEvidenceMimeType(match[1]);
    if (!isAllowedEvidenceMimeType(mimeType)) {
      return { kind: "unsafe", reason: "Unsupported attachment type" };
    }
    if (declared && declared !== mimeType) {
      return { kind: "unsafe", reason: "Attachment type does not match the data URL" };
    }
    return { kind: "inline", href: fileUrl, download: fileName, mimeType };
  }

  let url: URL;
  try {
    url = new URL(fileUrl);
  } catch {
    return { kind: "unsafe", reason: "Invalid attachment URL" };
  }
  if (url.protocol !== "https:") {
    return { kind: "unsafe", reason: "Remote attachments must use HTTPS" };
  }
  if (url.username || url.password) {
    return { kind: "unsafe", reason: "Attachment URL cannot contain credentials" };
  }
  if (url.port && url.port !== "443") {
    return { kind: "unsafe", reason: "Attachment URL uses a disallowed port" };
  }
  if (!isPublicRemoteHostname(url.hostname)) {
    return { kind: "unsafe", reason: "Attachment URL host is not allowed" };
  }
  if (!declared || !isAllowedEvidenceMimeType(declared)) {
    return { kind: "unsafe", reason: "Remote attachment must declare an allowed type" };
  }
  return { kind: "remote", href: url.toString(), mimeType: declared };
}
