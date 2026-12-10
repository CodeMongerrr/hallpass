// Owner: Backend. Better Auth on D1 (email + password, cookie sessions), Turnstile and rate limiting.
// Self sign-up is off: accounts are created only by school registration or by redeeming an invite.
import { betterAuth } from "better-auth";
import { verifyPassword as verifyScrypt } from "better-auth/crypto";

export type Secrets = {
  BETTER_AUTH_SECRET?: string;
  APP_URL?: string;
  TURNSTILE_SECRET?: string;
  TELEGRAM_BOT_USERNAME?: string;
  ENVIRONMENT?: string; // "dev" enables test personas; anything else is prod
  // Workers Rate Limiting binding; optional until it lands in wrangler.jsonc.
  RATE_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> };
};
export type ApiEnv = Env & Secrets;

const DAY = 60 * 60 * 24;
const PBKDF2_ITERATIONS = 100_000;
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => {
  const bytes = s.match(/../g) ?? [];
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  for (let i = 0; i < bytes.length; i++) out[i] = parseInt(bytes[i]!, 16);
  return out;
};

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256));
}

// Native WebCrypto PBKDF2 stays well under the Cloudflare Free Plan 10 ms CPU budget; legacy scrypt hashes still verify.
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${hex(salt)}$${hex(derived)}`;
}

export async function verifyPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
  if (!hash.startsWith("pbkdf2$")) return verifyScrypt({ hash, password });
  const [, iterStr, saltHex, expectedHex] = hash.split("$");
  const iterations = Number(iterStr);
  if (!Number.isInteger(iterations) || iterations < 10_000 || !saltHex || !expectedHex) return false;
  const derived = await pbkdf2(password, unhex(saltHex), iterations);
  const expected = unhex(expectedHex);
  if (derived.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < derived.length; i++) diff |= derived[i]! ^ expected[i]!;
  return diff === 0;
}

function createAuth(env: ApiEnv) {
  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.APP_URL,
    basePath: "/api/auth",
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8, password: { hash: hashPassword, verify: verifyPassword } },
    session: { modelName: "auth_session", expiresIn: 7 * DAY, updateAge: DAY },
    user: { modelName: "auth_user" },
    account: { modelName: "auth_account" },
    verification: { modelName: "auth_verification" },
    rateLimit: { enabled: false }, // the Workers binding does this at the edge, per IP
    telemetry: { enabled: false },
  });
}
export type Auth = ReturnType<typeof createAuth>;

const authCache = new WeakMap<object, { key: string; auth: Auth }>();
export function makeAuth(env: ApiEnv): Auth {
  const key = `${env.BETTER_AUTH_SECRET ?? ""}|${env.APP_URL ?? ""}`;
  const hit = authCache.get(env.DB as object);
  if (hit && hit.key === key) return hit.auth;
  const auth = createAuth(env);
  authCache.set(env.DB as object, { key, auth });
  return auth;
}

const isLocal = (env: ApiEnv) => !!env.APP_URL?.startsWith("http://localhost");

// Fails closed in production. With no secret on localhost, dev runs without a widget.
export async function verifyTurnstile(env: ApiEnv, token: string | undefined, ip: string | null) {
  if (!env.TURNSTILE_SECRET) return isLocal(env);
  if (!token) return false;
  const body = new FormData();
  body.append("secret", env.TURNSTILE_SECRET);
  body.append("response", token);
  if (ip) body.append("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
  return ((await r.json()) as { success?: boolean }).success === true;
}

export async function rateLimited(env: ApiEnv, key: string) {
  if (!env.RATE_LIMIT) return false;
  return !(await env.RATE_LIMIT.limit({ key })).success;
}
