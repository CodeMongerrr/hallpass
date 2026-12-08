// Owner: Backend. Better Auth on D1 (email + password, cookie sessions), Turnstile and rate limiting.
// Self sign-up is off: accounts are created only by school registration or by redeeming an invite.
import { betterAuth } from "better-auth";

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

export function makeAuth(env: ApiEnv) {
  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.APP_URL,
    basePath: "/api/auth",
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8 },
    session: { modelName: "auth_session", expiresIn: 7 * DAY, updateAge: DAY },
    user: { modelName: "auth_user" },
    account: { modelName: "auth_account" },
    verification: { modelName: "auth_verification" },
    rateLimit: { enabled: false }, // the Workers binding does this at the edge, per IP
    telemetry: { enabled: false },
  });
}
export type Auth = ReturnType<typeof makeAuth>;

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
