// Oversized and mislabelled uploads, through the gate and through the real Telegram pipeline.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkUpload, sniffMime, MAX_UPLOAD_BYTES } from "../../packages/channels/src/index";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deps } from "../../apps/app/worker/channels/deps";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

const b = (s: string | number[]) => (typeof s === "string" ? new TextEncoder().encode(s) : new Uint8Array(s));
const EXE = b([0x4d, 0x5a, 0x90, 0x00, 0x03]); // "MZ" Windows executable
const ZIP = b([0x50, 0x4b, 0x03, 0x04, 0x14]);

describe("upload gate", () => {
  it.each([
    ["exe renamed .pdf", "application/pdf", EXE, "type_mismatch"],
    ["zip claiming jpeg", "image/jpeg", ZIP, "type_mismatch"],
    ["pdf claiming png", "image/png", b("%PDF-1.4"), "type_mismatch"],
    ["html dressed as csv with a NUL", "text/csv", b("a,b\u0000<script>"), "type_mismatch"],
    ["invalid utf-8 as text", "text/plain", b([0xc3, 0x28]), "type_mismatch"],
    ["svg (script carrier)", "image/svg+xml", b("<svg onload=alert(1)>"), "type_not_allowed"],
    ["html", "text/html", b("<html>"), "type_not_allowed"],
    ["executable mime", "application/x-msdownload", EXE, "type_not_allowed"],
    ["empty file", "application/pdf", b(""), "empty"],
  ])("rejects %s", (_l, mime, bytes, reason) => {
    expect(checkUpload(mime as string, bytes as Uint8Array)).toEqual({ ok: false, reason });
  });

  it("rejects anything over the cap without reading it as a type", () => {
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1); big.set(b("%PDF-"));
    expect(checkUpload("application/pdf", big)).toEqual({ ok: false, reason: "too_large" });
  });

  it.each([
    ["application/pdf", b("%PDF-1.7\n...")],
    ["image/jpeg", b([0xff, 0xd8, 0xff, 0xe0])],
    ["image/png", b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ["audio/ogg", b("OggS\u0000")],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ZIP],
    ["text/csv", b("name,class\nRiya,7-B\n")],
    ["APPLICATION/PDF; charset=binary", b("%PDF-1.4")],
  ])("accepts a real %s", (mime, bytes) => {
    expect(checkUpload(mime, bytes)).toMatchObject({ ok: true });
  });

  it("sniffs what the bytes are, not what the name says", () => {
    expect(sniffMime(EXE)).toBeNull();
    expect(sniffMime(b("....ftypisom"))).toBe("video/mp4");
  });
});

describe("uploads through Telegram", () => {
  let h: ReturnType<typeof makeEnv>;
  const handled = vi.fn();
  const original = { ...deps };
  beforeEach(() => { h = makeEnv(); seed(h.sql); deps.handle = async () => { handled(); }; });
  afterEach(() => { Object.assign(deps, original); handled.mockReset(); vi.unstubAllGlobals(); });

  async function send(doc: object, fileBytes: Uint8Array, size = fileBytes.byteLength) {
    const api = fakeTelegram((m) => {
      if (m === "getFile") return { json: { ok: true, result: { file_path: "documents/x", file_size: size } } };
      if (m === "download") return { bytes: fileBytes };
    });
    await telegramWebhook(post(msgUpdate({ from: 501, chat: 501, extra: { document: doc } })), h.env);
    await processInbound(h.env, h.inbound.at(-1)!.body.inboundId);
    return api;
  }

  it("a mislabelled file never reaches R2 or the handler, is audited, and the sender is told", async () => {
    await send({ file_id: "F", mime_type: "application/pdf", file_name: "essay.pdf" }, EXE);
    expect(h.files.size).toBe(0);
    expect(handled).not.toHaveBeenCalled();
    expect(h.sql(`SELECT action, outcome FROM audit_events`)).toEqual([{ action: "upload.rejected", outcome: "denied" }]);
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox`)[0].payload).text).toMatch(/couldn't accept/);
  });

  it("a file declared over the cap is never downloaded", async () => {
    const api = await send({ file_id: "F", mime_type: "application/pdf", file_size: MAX_UPLOAD_BYTES + 1 }, b("%PDF-"), MAX_UPLOAD_BYTES + 1);
    expect(api.calls.map((c) => c.method)).not.toContain("getFile");
    expect(h.files.size).toBe(0);
  });

  it("a file that lies about its size is cut off at the cap", async () => {
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 10); big.set(b("%PDF-"));
    await send({ file_id: "F", mime_type: "application/pdf", file_size: 10 }, big, 10);
    expect(h.files.size).toBe(0);
    expect(handled).not.toHaveBeenCalled();
  });

  it("a good file is stored once under its school and hash, however often it is sent", async () => {
    await send({ file_id: "F1", mime_type: "application/pdf" }, b("%PDF-1.7 same"));
    await send({ file_id: "F2", mime_type: "application/pdf" }, b("%PDF-1.7 same"));
    expect([...h.files.keys()]).toEqual([expect.stringMatching(/^schA\/[0-9a-f]{64}$/)]);
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it("files from people we do not know are never downloaded", async () => {
    const api = fakeTelegram();
    await telegramWebhook(post(msgUpdate({ from: 999, chat: 999, extra: { document: { file_id: "F", mime_type: "application/pdf" } } })), h.env);
    await processInbound(h.env, h.inbound.at(-1)!.body.inboundId);
    expect(api.calls.map((c) => c.method)).not.toContain("getFile");
  });
});
