// API client. Errors arrive as application/problem+json (packages/core/src/errors.ts toProblem):
// { title, status, code, correlationId }. Writes carry an Idempotency-Key so a retry can't apply twice.
import { useCallback, useRef, useState } from "react";

// Demo mode: seeded data, no server. Opt in with ?demo (kept for the tab, so links don't drop it); ?demo=off leaves.
// Only dev builds, or a build made with VITE_ALLOW_DEMO=1 (a public demo site), honour it; production ignores ?demo.
export const DEMO_ALLOWED = import.meta.env.DEV || import.meta.env.VITE_ALLOW_DEMO === "1";
export function demoMode(allowed = DEMO_ALLOWED): boolean {
  if (!allowed || typeof location === "undefined" || typeof sessionStorage === "undefined") return false; // tests, workers, SSR
  const q = new URLSearchParams(location.search).get("demo");
  if (q !== null) q === "off" ? sessionStorage.removeItem("hallpass.demo") : sessionStorage.setItem("hallpass.demo", "1");
  return sessionStorage.getItem("hallpass.demo") === "1";
}
export const DEMO = demoMode();

export class ApiProblem extends Error {
  constructor(readonly title: string, readonly status: number, readonly code: string, readonly correlationId?: string) {
    super(title);
  }
}

/** Turn any failure into something a person can read; unknown errors keep a generic title. */
export async function toApiProblem(res: Response): Promise<ApiProblem> {
  const cid = res.headers.get("X-Correlation-Id") ?? undefined;
  if (res.headers.get("Content-Type")?.includes("json")) {
    try {
      const b = (await res.json()) as { title?: string; code?: string; correlationId?: string; error?: string; reason?: string };
      // Server titles are sometimes codes ("not_your_class", "turnstile"): only show ones written as a sentence.
      const known = [b.title, b.reason, b.code, b.error].map((x) => x && BY_CODE[x]).find(Boolean);
      const readable = known ?? (b.title && /[A-Z]/.test(b.title[0]!) && b.title.includes(" ") ? b.title : friendly(res.status));
      return new ApiProblem(readable, res.status, b.code ?? b.error ?? "internal", b.correlationId ?? cid);
    } catch { /* fall through to the generic message */ }
  }
  return new ApiProblem(friendly(res.status), res.status, "internal", cid);
}

// Server codes that need their own sentence, because the status alone reads wrong (a 409 here is not a race).
const BY_CODE: Record<string, string> = {
  email_taken: "That email already has a Hallpass account. Sign in, or use another email.",
};

const friendly = (status: number) =>
  status === 401 ? "Your session ended. Sign in again." :
  status === 400 ? "Something in that form wasn't accepted. Check it and try again." :
  status === 403 ? "You don't have access to this." :
  status === 404 ? "We couldn't find that." :
  status === 409 ? "Someone changed this at the same time. Reload and try again." :
  status === 422 ? "This submission is out of date. Try again." :
  status === 429 ? "Too many requests. Wait a moment and try again." :
  "Something went wrong on our side.";

export async function api<T>(path: string, init: { method?: string; body?: unknown; idemKey?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (init.body !== undefined && !(init.body instanceof FormData)) headers["Content-Type"] = "application/json";
  if (init.idemKey) headers["Idempotency-Key"] = init.idemKey;
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? "GET", headers, credentials: "same-origin",
      body: init.body === undefined ? undefined : init.body instanceof FormData ? init.body : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiProblem("Can't reach the school server. Check your connection and try again.", 0, "network");
  }
  if (!res.ok) throw await toApiProblem(res);
  if (res.status === 204) return undefined as T;
  // A route that doesn't exist yet falls through to the SPA's index.html: say so instead of a JSON parse error.
  if (!res.headers.get("Content-Type")?.includes("json")) throw new ApiProblem("The server sent something we didn't expect.", res.status, "bad_response");
  return (await res.json()) as T;
}

/** A multipart POST with upload progress (fetch can't report it). Same headers, cookies and errors as api(). */
export function upload<T>(path: string, body: FormData, idemKey: string, onProgress: (sent: number, total: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", path);
    x.withCredentials = true;
    x.setRequestHeader("Accept", "application/json");
    x.setRequestHeader("Idempotency-Key", idemKey);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
    x.onerror = () => reject(new ApiProblem("Can't reach the school server. Check your connection and try again.", 0, "network"));
    x.onload = async () => {
      const res = new Response(x.responseText, { status: x.status, headers: { "Content-Type": x.getResponseHeader("Content-Type") ?? "", "X-Correlation-Id": x.getResponseHeader("X-Correlation-Id") ?? "" } });
      if (!res.ok) return reject(await toApiProblem(res));
      try { resolve((await res.json()) as T); } catch { reject(new ApiProblem("The server sent something we didn't expect.", res.status, "bad_response")); }
    };
    x.send(body);
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Mock request: same timing and failure shape as a real one. `?fail=1` in the URL forces an error to show the error states. */
export async function mockRequest<T>(fn: () => T, ms = 350): Promise<T> {
  await wait(ms);
  if (new URLSearchParams(location.search).has("fail"))
    throw new ApiProblem("The school server didn't answer in time.", 502, "upstream", `cor_${Math.random().toString(16).slice(2, 8)}`);
  return fn();
}

// randomUUID needs a secure context; phones testing over a LAN IP on http don't have one.
export const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

/**
 * A write from a form. One Idempotency-Key per submit: retrying the same payload after a failure reuses it,
 * so the server applies it at most once; a different payload (another row, edited fields) gets a new key.
 * `pending` disables the button while in flight; `pendingArgs` says which row is busy.
 */
export function useMutation<A extends unknown[]>(send: (idemKey: string, ...args: A) => Promise<unknown>) {
  const [pendingArgs, setPendingArgs] = useState<A | null>(null);
  const [error, setError] = useState<ApiProblem | null>(null);
  const last = useRef<{ key: string; args: string } | null>(null);
  const busy = useRef(false);
  const run = useCallback(async (...args: A) => {
    if (busy.current) return false;
    busy.current = true;
    setPendingArgs(args); setError(null);
    try {
      // Files stringify to {}, so describe them; otherwise two different files would share a key.
      const sig = JSON.stringify(args, (_k, v) => (v instanceof File ? { file: v.name, size: v.size, at: v.lastModified } : v));
      if (last.current?.args !== sig) last.current = { key: newKey(), args: sig };
      await send(last.current.key, ...args);
      last.current = null;
      return true;
    } catch (e) {
      // A 400 or 422 response means the server refused the payload itself; drop the key so editing and retrying gets a fresh one.
      if (e instanceof ApiProblem && (e.status === 400 || e.status === 422)) last.current = null;
      setError(e instanceof ApiProblem ? e : new ApiProblem("Something went wrong.", 0, "internal"));
      return false;
    } finally { busy.current = false; setPendingArgs(null); }
  }, [send]);
  return { run, pending: pendingArgs !== null, pendingArgs, error, reset: () => { setError(null); last.current = null; } };
}

/** Mock write that applies a store action once the "request" succeeds. Path documents the real endpoint. */
export const mockWrite = <A extends unknown[]>(_path: string, apply: (...args: A) => unknown) =>
  (_idemKey: string, ...args: A) => mockRequest(() => apply(...args));
