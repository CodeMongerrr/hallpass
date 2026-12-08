// Cloudflare Turnstile for the public forms (register, redeem, book a demo). The server verifies the token.
// Site key: VITE_TURNSTILE_SITE_KEY at build time. Local dev without a key sends "" (the server allows that
// only on localhost); a production build without a key keeps the forms closed instead of failing on submit.
import { useEffect, useRef, useState } from "react";

const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined;
type TS = { render(el: HTMLElement, o: Record<string, unknown>): string; remove(id: string): void; reset(id: string): void };
declare global { interface Window { turnstile?: TS } }

let script: Promise<void> | null = null;
const load = () => (script ??= new Promise<void>((ok, fail) => {
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  s.async = true; s.onload = () => ok(); s.onerror = () => fail(new Error("turnstile"));
  document.head.appendChild(s);
}));

/** `available` false means the form can't be sent from this build; `token` is ready when the check passed. */
export function useTurnstile() {
  const [token, setToken] = useState<string>(SITE_KEY ? "" : "dev");
  const [failed, setFailed] = useState(false);
  const el = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!SITE_KEY) return;
    let id: string | undefined, live = true;
    load().then(() => {
      if (!live || !el.current || !window.turnstile) return;
      id = widgetId.current = window.turnstile.render(el.current, { sitekey: SITE_KEY, callback: (t: string) => setToken(t), "expired-callback": () => setToken(""), "error-callback": () => setFailed(true) });
    }, () => setFailed(true));
    return () => { live = false; if (id) window.turnstile?.remove(id); };
  }, []);
  return {
    available: !!SITE_KEY || import.meta.env.DEV,
    ready: token !== "",
    token: token === "dev" ? "" : token,
    widget: SITE_KEY ? <div ref={el} className="min-h-[65px]" /> : null,
    /** A token is single-use: after a failed submit, get a fresh one before the next try. */
    reset: () => { if (SITE_KEY && widgetId.current) { setToken(""); window.turnstile?.reset(widgetId.current); } },
    failed,
  };
}

export function TurnstileClosed() {
  return <p role="status" className="rounded-md border-2 border-ink bg-bus-soft p-3 text-sm"><strong>Sign-up is closed on this build.</strong> If your school sent you a code, use it in Telegram for now.</p>;
}
