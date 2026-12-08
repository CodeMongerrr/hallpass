// Upload gate: size cap, mime allowlist, and magic-byte sniffing so a renamed .exe cannot pass as a PDF.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // Bot API download limit

const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

// What the bytes are, by signature. null = unknown (rejected).
export function sniffMime(b: Uint8Array): string | null {
  if (starts(b, ascii("%PDF-"))) return "application/pdf";
  if (starts(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts(b, ascii("RIFF")) && starts(b, ascii("WEBP"), 8)) return "image/webp";
  if (starts(b, ascii("OggS"))) return "audio/ogg";
  if (starts(b, ascii("ID3")) || starts(b, [0xff, 0xfb])) return "audio/mpeg";
  if (starts(b, ascii("ftyp"), 4)) return starts(b, ascii("M4A"), 8) ? "audio/mp4" : "video/mp4";
  if (starts(b, [0x50, 0x4b, 0x03, 0x04])) return "application/zip"; // docx, xlsx are zip containers
  return null;
}

const FAMILY: Record<string, string> = {
  "application/pdf": "application/pdf",
  "image/jpeg": "image/jpeg", "image/png": "image/png", "image/webp": "image/webp",
  "audio/ogg": "audio/ogg", "audio/mpeg": "audio/mpeg", "audio/mp4": "audio/mp4", "audio/x-m4a": "audio/mp4",
  "video/mp4": "video/mp4", "video/quicktime": "video/mp4",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "application/zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "application/zip",
  "text/csv": "text", "text/plain": "text",
};

export type UploadVerdict = { ok: true; mime: string } | { ok: false; reason: "too_large" | "type_not_allowed" | "type_mismatch" | "empty" };

// declared = what the client said; bytes = what arrived. The declared type must be allowed and match the bytes.
export function checkUpload(declared: string, bytes: Uint8Array): UploadVerdict {
  if (bytes.byteLength === 0) return { ok: false, reason: "empty" };
  if (bytes.byteLength > MAX_UPLOAD_BYTES) return { ok: false, reason: "too_large" };
  const want = FAMILY[declared.toLowerCase().split(";")[0]!.trim()];
  if (!want) return { ok: false, reason: "type_not_allowed" };
  if (want === "text") {
    // Text must decode as UTF-8 and hold no NUL bytes; binary dressed as CSV fails here.
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { ok: false, reason: "type_mismatch" }; }
    return bytes.includes(0) ? { ok: false, reason: "type_mismatch" } : { ok: true, mime: declared };
  }
  return sniffMime(bytes) === want ? { ok: true, mime: declared } : { ok: false, reason: "type_mismatch" };
}

export async function sha256Hex(bytes: Uint8Array) {
  const d = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
