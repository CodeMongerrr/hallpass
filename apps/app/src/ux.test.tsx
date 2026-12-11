// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost/"}
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, MemoryRouter, Route, Routes, RouterProvider } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem, DEMO, useMutation } from "./lib/api";
import { actions } from "./lib/store";
import { Button, CopyButton } from "./ui/kit";
import { BriefReview } from "./pages/briefs";
import { AdminOperations } from "./pages/admin";
import { AdminChannels } from "./pages/channels";
import { HealthPanel } from "./pages/ops-health";
import { AssignmentReminders, ReminderRunPanel } from "./pages/reminders";
import { GuardianHome } from "./pages/guardian";
import { WhatChangedToday } from "./pages/day-changes";
import { BriefingPage } from "./pages/briefing";
import { TeacherAttendanceToday } from "./pages/attendance";
import { Login } from "./pages/public";
import { routes } from "./routes";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => {
  (globalThis as Record<string, unknown>).WebSocket = class { send() {} close() {} };
});

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function defer<T>(): Deferred<T> {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type PendingReq = { url: string; method: string; headers: Record<string, string>; body: unknown; deferred: Deferred<Response> };

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": status >= 400 ? "application/problem+json" : "application/json" },
  });
}

let mounted: { root: Root; el: HTMLElement }[] = [];
let pending: PendingReq[] = [];
let responder: ((url: string, method: string, body: unknown) => unknown | undefined) | undefined;
const origFetch = globalThis.fetch;

beforeEach(() => {
  pending = [];
  responder = undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const hdrs = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    hdrs.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const rawBody = typeof init?.body === "string" ? init.body : null;
    const body = rawBody ? (() => { try { return JSON.parse(rawBody); } catch { return rawBody; } })() : undefined;
    const immediate = responder?.(url, method, body);
    if (immediate !== undefined) return jsonRes(immediate, 200);
    const deferred = defer<Response>();
    pending.push({ url, method, headers, body, deferred });
    return deferred.promise;
  }) as typeof fetch;
});

function takePending(url: string) {
  const idx = pending.findIndex((p) => p.url === url);
  if (idx === -1) return undefined;
  return pending.splice(idx, 1)[0];
}

afterEach(() => {
  for (const m of mounted) act(() => m.root.unmount()), m.el.remove();
  mounted = [];
  pending = [];
  globalThis.fetch = origFetch;
  history.replaceState(null, "", "/");
});

function mountNode(ui: React.ReactNode) {
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  mounted.push({ root, el });
  act(() => root.render(ui));
  const until = async (what: string, ok: () => boolean, ms = 3000) => {
    for (const start = Date.now(); !ok();) {
      if (Date.now() - start > ms) throw new Error(`Timeout waiting for ${what}. DOM: ${el.textContent?.slice(0, 300)}`);
      await act(() => new Promise((r) => setTimeout(r, 15)));
    }
  };
  return { el, until };
}

function mountRouter(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const mounted = mountNode(<RouterProvider router={router} />);
  return { ...mounted, router };
}

const name = (e: Element) => (e.getAttribute("aria-label") ?? e.textContent ?? "").trim() || e.getAttribute("title") || "";
const findBtn = (root: Element, label: string | RegExp) =>
  [...root.querySelectorAll("button")].find((b) => (typeof label === "string" ? name(b) === label : label.test(name(b)))) as HTMLButtonElement | undefined;

describe("UX, loading feedback, Idempotency-Key rotation, and accessibility (!DEMO)", () => {
  it("runs with DEMO = false", () => {
    expect(DEMO).toBe(false);
  });

  it("useMutation translates 422 via friendly() and rotates Idempotency-Key after 400/422, preserving on 500", async () => {
    const keys: string[] = [];
    let failWith = 500;
    function Harness() {
      const m = useMutation(async (idemKey: string, payload: string) => {
        keys.push(idemKey);
        if (failWith) throw new ApiProblem(failWith === 422 ? "idempotency_key_reused" : "boom", failWith, failWith === 422 ? "idempotency_key_reused" : "internal", "cid_1");
        return payload;
      });
      return (
        <div>
          <Button loading={m.pending} onClick={() => m.run("same-payload")}>{m.pending ? "Working…" : "Submit"}</Button>
          {m.error && <p role="alert">{m.error.title}</p>}
        </div>
      );
    }

    const { el, until } = mountNode(<Harness />);
    const btn = findBtn(el, "Submit")!;
    // 500 -> same args keeps the same key on retry
    await act(async () => { btn.click(); });
    await until("500 alert", () => !!el.querySelector("[role=alert]"));
    await act(async () => { btn.click(); });
    expect(keys[1]).toBe(keys[0]);

    // 422 -> clears last.current so retry uses a fresh Idempotency-Key
    failWith = 422;
    await act(async () => { btn.click(); });
    await until("422 friendly error", () => el.querySelector("[role=alert]")?.textContent === "idempotency_key_reused");
    failWith = 0;
    await act(async () => { btn.click(); });
    await until("resolved", () => !el.querySelector("[role=alert]"));
    expect(keys[3]).not.toBe(keys[2]);
  });

  it("BriefReview shows per-button loading states, singular student label, and rotates Idempotency-Key on retry after 400", async () => {
    const brief = {
      id: "br1", classId: "c1", authorId: "t1", documentId: null, hasPastedText: true,
      state: "ready", failure: null,
      fields: {
        title: { suggested: "Algebra Worksheet", confidence: 0.9, sourceQuote: "Algebra Worksheet", value: null },
        subject: { suggested: "Maths", confidence: 0.9, sourceQuote: null, value: null },
        dueAt: { suggested: "2027-01-30", confidence: 0.9, sourceQuote: null, value: null },
        instructions: { suggested: "Solve Q1-Q5.", confidence: 0.9, sourceQuote: null, value: null },
      },
      questions: [], warnings: [], timezone: "Asia/Kolkata", version: 2, assignmentId: null,
      createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z", source: "Algebra Worksheet due 2027-01-30",
    };
    responder = (url, method, body) => {
      if (url === "/api/assignments/preview" && method === "POST") {
        const targets = (body as { targets?: { kind: string }[] } | undefined)?.targets ?? [];
        const n = targets[0]?.kind === "student" ? targets.length : 2;
        return { recipients: n, chat: n === 2 ? 1 : 0, webOnly: n === 2 ? 1 : n, audienceHash: `h_${n}` };
      }
      if (method !== "GET") return undefined;
      if (url === "/api/briefs/br1") return brief;
      if (url === "/api/classes") return [{ id: "c1", name: "7-B", gradeId: "g1", joinCode: "7B", studentCount: 2, teachers: [{ id: "t1", name: "Teacher", subject: "Maths" }] }];
      if (url === "/api/grades") return [{ id: "g1", name: "Grade 7" }];
      if (url === "/api/teachers") return [{ id: "t1", name: "Teacher", email: "t1@s.edu" }];
      if (url === "/api/classes/c1/students") return [{ id: "s1", name: "Aarav Shah", classId: "c1", linked: true }, { id: "s2", name: "Riya Sharma", classId: "c1", linked: false }];
      if (url === "/api/classes/c1/groups") return [];
      if (url.startsWith("/api/collisions")) return { classId: "c1", date: "2027-01-30", items: [] };
      if (url.startsWith("/api/")) return [];
      return undefined;
    };

    await act(async () => {
      actions.signIn({ userId: "t1", schoolId: "s1", role: "teacher", name: "Teacher", locale: "en", classIds: ["c1"] });
    });
    await act(async () => {
      await actions.load();
    });

    const { el, until } = mountNode(
      <MemoryRouter initialEntries={["/briefs/br1"]}>
        <Routes><Route path="/briefs/:id" element={<BriefReview />} /></Routes>
      </MemoryRouter>
    );
    await until("brief rendered", () => /Algebra Worksheet/.test(el.textContent ?? ""));

    // Wait for Chosen students radio label to render and switch to 1 student
    await until("chosen label", () => [...el.querySelectorAll("label")].some((l) => /Chosen students/.test(l.textContent ?? "")));
    const chosenRadio = [...el.querySelectorAll("label")].find((l) => /Chosen students/.test(l.textContent ?? ""))!.querySelector("input") as HTMLInputElement;
    await act(async () => { chosenRadio.click(); });
    await until("student checkboxes", () => el.querySelectorAll("input[type=checkbox]").length >= 2);
    const chk = [...el.querySelectorAll("input[type=checkbox]")][1] as HTMLInputElement;
    await act(async () => { chk.click(); });

    await until("Publish to 1 student", () => !!findBtn(el, /^Publish to 1 student$/));
    const pubBtn = findBtn(el, /^Publish to 1 student$/)!;
    expect(pubBtn, "singular grammar Publish to 1 student").toBeTruthy();

    // First attempt returns 400 -> must clear cached key for retry
    await act(async () => { pubBtn.click(); });
    const approve1 = takePending("/api/briefs/br1/approve")!;
    expect(approve1).toBeTruthy();
    expect(pubBtn.disabled).toBe(true);
    expect(pubBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(pubBtn)).toBe("Publishing…");
    const discardBtn = findBtn(el, "Discard")!;
    expect(discardBtn.disabled).toBe(true);
    expect(name(discardBtn)).toBe("Discard");

    await act(async () => approve1.deferred.resolve(jsonRes({ title: "Pick another deadline", status: 400, code: "validation", correlationId: "cid_bad" }, 400)));
    await until("error displayed", () => !!el.querySelector("[role=alert]"));

    // Retry approve -> rotates Idempotency-Key
    await act(async () => { pubBtn.click(); });
    const approve2 = takePending("/api/briefs/br1/approve")!;
    expect(approve2.headers["idempotency-key"]).not.toBe(approve1.headers["idempotency-key"]);
    await act(async () => approve2.deferred.resolve(jsonRes({ title: "Pick another deadline", status: 400, code: "validation", correlationId: "cid_bad2" }, 400)));
    await until("second error displayed", () => !!el.querySelector("[role=alert]") && !pubBtn.disabled);

    // Edit title -> Save changes enables and shows Saving…
    const titleInput = [...el.querySelectorAll("input")].find((i) => i.value === "Algebra Worksheet") as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(titleInput, "Algebra Worksheet v2");
    await act(async () => { titleInput.dispatchEvent(new Event("input", { bubbles: true })); });
    const saveBtn = findBtn(el, "Save changes")!;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => { saveBtn.click(); });
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(saveBtn)).toBe("Saving…");
    await act(async () => takePending("/api/briefs/br1")!.deferred.resolve(jsonRes({ ...brief, version: 3, fields: { ...brief.fields, title: { ...brief.fields.title, value: "Algebra Worksheet v2" } } })));
    await until("save finished", () => name(saveBtn) === "Save changes");

    // Click Discard -> Discarding…, Publish disabled without Discarding…
    await act(async () => { discardBtn.click(); });
    expect(discardBtn.disabled).toBe(true);
    expect(discardBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(discardBtn)).toBe("Discarding…");
    expect(findBtn(el, /^Publish/)?.disabled).toBe(true);
    await act(async () => takePending("/api/briefs/br1/reject")!.deferred.resolve(jsonRes({ ...brief, state: "rejected" })));
  });

  it("publishing a brief reloads the school before opening the assignment", async () => {
    const field = (suggested: string) => ({ suggested, confidence: 0.9, sourceQuote: null, value: null });
    const brief = {
      id: "br2", classId: "c1", state: "ready", questions: [], warnings: [], timezone: "Asia/Kolkata", version: 1, source: "Algebra",
      fields: { title: field("Algebra"), subject: field("Maths"), dueAt: field("2027-01-30"), instructions: field("Solve.") },
    };
    let reloaded = 0, published = false;
    responder = (url, method) => {
      if (url === "/api/assignments/preview") return { recipients: 2, chat: 1, webOnly: 1, audienceHash: "h" };
      if (url === "/api/briefs/br2/approve") { published = true; return { assignment: { id: "asg_1" } }; }
      if (method !== "GET") return undefined;
      if (url === "/api/briefs/br2") return brief;
      if (published && url === "/api/classes") reloaded++;
      return url.startsWith("/api/collisions") ? { items: [] } : [];
    };
    await act(async () => { actions.signIn({ userId: "t1", schoolId: "s1", role: "teacher", name: "Teacher", locale: "en", classIds: ["c1"] }); });
    await act(async () => { await actions.load(); });
    let reloadsAtArrival = -1;
    const Arrived = () => { reloadsAtArrival = reloaded; return null; };
    const { el, until } = mountNode(
      <MemoryRouter initialEntries={["/briefs/br2"]}>
        <Routes><Route path="/briefs/:id" element={<BriefReview />} /><Route path="/teacher/work/:id" element={<Arrived />} /></Routes>
      </MemoryRouter>
    );
    await until("publish button", () => !!findBtn(el, /^Publish/) && !findBtn(el, /^Publish/)!.disabled);
    await act(async () => { findBtn(el, /^Publish/)!.click(); });
    await until("assignment page", () => reloadsAtArrival >= 0);
    expect(reloadsAtArrival).toBeGreaterThan(0);
  });

  it("failed deliveries show the newest five until Show all, and retry still works", async () => {
    const items = Array.from({ length: 7 }, (_, i) => ({ kind: "outbox", id: `ob_${i}`, status: "dead", attempts: 8, error: "chat not found", correlationId: `cor_${i}`, at: `2027-01-${20 - i}T08:00:00Z`, workflow: "Reminders", audience: "To a student", retry: { ok: true, note: "Sent again once." } }));
    responder = (url, method) => (method === "GET" ? (url === "/ops/dead" ? { items } : url.startsWith("/ops/") ? undefined : []) : undefined);
    const ops = mountNode(<MemoryRouter><AdminOperations /></MemoryRouter>);
    await ops.until("toggle", () => !!findBtn(ops.el, "Show all 7"));
    const rows = () => ops.el.querySelectorAll("li code").length;
    expect(rows()).toBe(5);
    await act(async () => { findBtn(ops.el, "Show all 7")!.click(); });
    expect(rows()).toBe(7);
    await act(async () => { findBtn(ops.el, "Retry outgoing message cor_0")!.click(); });
    await act(async () => takePending("/ops/dead/outbox/ob_0/retry")!.deferred.resolve(jsonRes({})));
    expect(rows()).toBe(6);
  });

  it("AdminChannels shows Sending… only on clicked channel", async () => {
    responder = (url, method) => method === "GET" && url === "/ops/channels"
      ? { channels: [{ channel: "telegram", label: "Telegram", state: "connected", summary: "Bot ready", next: null, people: 12, canTest: true, capabilities: { groups: true, buttons: true, receipts: true, files: true, note: "" } }] }
      : undefined;
    const ch = mountNode(<MemoryRouter><AdminChannels /></MemoryRouter>);
    await ch.until("channel card", () => /Send me a test/.test(ch.el.textContent ?? ""));
    const testBtn = findBtn(ch.el, "Send me a test")!;
    await act(async () => { testBtn.click(); });
    expect(testBtn.disabled).toBe(true);
    expect(testBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(testBtn)).toBe("Sending…");
    await act(async () => takePending("/ops/channels/telegram/test")!.deferred.resolve(jsonRes({ to: "t@school.test" })));
    await ch.until("sent note", () => /Test message queued to t@school.test/.test(ch.el.textContent ?? ""));
  });

  it("HealthPanel Check again shows Checking… and aria-busy while refreshing", async () => {
    const healthPayload = {
      at: "2027-01-15T08:00:00Z", overall: "healthy",
      clock: { status: "healthy", lastRun: "2027-01-15T07:55:00Z", nextRun: "2027-01-15T08:10:00Z", stopped: false },
      sends: { status: "healthy", pending: 0, oldestPending: null, heldForQuietHours: 0, last24h: { sent: 4, failed: 0, cancelled: 0 } },
      inbound: { status: "healthy", stuck: 0, deadLast24h: 0 },
      impact: [], jobs: [], budgets: [], spentTodayUsd: 0.02,
    };
    let healthCount = 0;
    responder = (url, method) => (method === "GET" && url === "/ops/health" && healthCount++ === 0 ? healthPayload : undefined);
    const hp = mountNode(<MemoryRouter><HealthPanel /></MemoryRouter>);
    await hp.until("health loaded", () => !!findBtn(hp.el, "Check again"));
    const checkBtn = findBtn(hp.el, "Check again")!;
    await act(async () => { checkBtn.click(); });
    expect(checkBtn.disabled).toBe(true);
    expect(checkBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(checkBtn)).toBe("Checking…");
    await act(async () => takePending("/ops/health")!.deferred.resolve(jsonRes(healthPayload)));
    await hp.until("check settled", () => name(checkBtn) === "Check again" && !checkBtn.disabled);
  });

  it("ReminderRunPanel and AssignmentReminders show Previewing…, Running…, Sending…, and Skipping…", async () => {
    const runRes = { decisions: 2, byOutcome: { queued: { student: 1, guardian: 1, teacher: 0 }, held_quiet: {}, waiting_approval: {}, no_destination: {} } };
    const rp = mountNode(<MemoryRouter><ReminderRunPanel /></MemoryRouter>);
    const previewBtn = findBtn(rp.el, "Preview run")!;
    const runBtn = findBtn(rp.el, "Run now")!;
    await act(async () => { previewBtn.click(); });
    expect(previewBtn.disabled).toBe(true);
    expect(previewBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(previewBtn)).toBe("Previewing…");
    expect(runBtn.disabled).toBe(true);
    await act(async () => takePending("/api/reminders/preview")!.deferred.resolve(jsonRes(runRes)));
    await rp.until("preview done", () => /Preview: 2 decisions/.test(rp.el.textContent ?? ""));
    await act(async () => { runBtn.click(); });
    expect(runBtn.disabled).toBe(true);
    expect(name(runBtn)).toBe("Running…");
    await act(async () => takePending("/api/reminders/run")!.deferred.resolve(jsonRes(runRes)));

    responder = (url, method) => (method === "GET" && url === "/api/assignments/a1/reminders"
      ? { rows: [{ workItemId: "w1", studentName: "Aarav Shah", bucket: "approval", reason: "Waiting for teacher approval", nextAt: null, preview: "Algebra worksheet is due.", decisionId: "r1" }] }
      : undefined);
    const ar = mountNode(<MemoryRouter><AssignmentReminders assignmentId="a1" /></MemoryRouter>);
    await ar.until("approve reminder button", () => !!findBtn(ar.el, "Approve and send"));
    const approveRemBtn = findBtn(ar.el, "Approve and send")!;
    const skipRemBtn = findBtn(ar.el, "Don't send")!;
    await act(async () => { approveRemBtn.click(); });
    expect(approveRemBtn.disabled).toBe(true);
    expect(approveRemBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(approveRemBtn)).toBe("Sending…");
    expect(skipRemBtn.disabled).toBe(true);
    expect(name(skipRemBtn)).toBe("Don't send");
    await act(async () => takePending("/api/reminders/r1/approve")!.deferred.resolve(jsonRes({ ok: true })));
  });

  it("GuardianHome (FamilyUpdates) shows Marking… and saving… checkbox status", async () => {
    responder = (url, method) => {
      if (method !== "GET") return undefined;
      if (url === "/api/guardian/updates") return [{ id: "gu1", studentId: "s1", firstName: "Aarav", kind: "overdue", assignmentTitle: "Algebra Worksheet", subject: "Maths", dueAt: "2027-01-14T10:00:00Z", sentAt: "2027-01-15T07:00:00Z", seenAt: null }];
      if (url === "/api/guardian/delivery") return { telegramLinked: true, locale: "en", children: [{ studentId: "s1", firstName: "Aarav", messages: true }] };
      return [];
    };
    await act(async () => { actions.signIn({ userId: "g1", schoolId: "s1", role: "guardian", name: "Parent", locale: "en", childIds: ["s1"] }); });
    const gh = mountNode(<MemoryRouter><GuardianHome view="updates" /></MemoryRouter>);
    await gh.until("Mark as seen button", () => !!findBtn(gh.el, "Mark as seen"));
    const seenBtn = findBtn(gh.el, "Mark as seen")!;
    await act(async () => { seenBtn.click(); });
    expect(seenBtn.disabled).toBe(true);
    expect(seenBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(seenBtn)).toBe("Marking…");
    await act(async () => takePending("/api/guardian/updates/gu1/seen")!.deferred.resolve(jsonRes({ id: "gu1", studentId: "s1", firstName: "Aarav", kind: "overdue", assignmentTitle: "Algebra Worksheet", subject: "Maths", dueAt: "2027-01-14T10:00:00Z", sentAt: "2027-01-15T07:00:00Z", seenAt: "2027-01-15T09:00:00Z" })));
    await gh.until("seen timestamp", () => /Seen /.test(gh.el.textContent ?? ""));
    const msgCheckbox = gh.el.querySelector("input[type=checkbox]") as HTMLInputElement;
    expect(msgCheckbox).toBeTruthy();
    await act(async () => { msgCheckbox.click(); });
    expect(msgCheckbox.getAttribute("aria-busy")).toBe("true");
    expect(gh.el.textContent).toMatch(/saving…/);
    await act(async () => takePending("/api/guardian/delivery")!.deferred.resolve(jsonRes({ telegramLinked: true, locale: "en", children: [{ studentId: "s1", firstName: "Aarav", messages: false }] })));
  });

  it("WhatChangedToday, BriefingPage, TeacherAttendanceToday, Shell Sign out, Login, and CopyButton show loading feedback", async () => {
    const reloaded = { loaded: false };
    const wc = mountNode(
      <MemoryRouter>
        <WhatChangedToday
          changes={{
            day: {
              date: "2027-01-15", notesToShare: 0,
              changes: [{ kind: "covering", slotId: "sl1", start: "09:00", end: "09:45", coverRequestId: "cov1", accepted: null, className: "7-B", subject: "Maths", roomName: "R101", otherTeacher: "Ms. Rao", publishedAt: null }],
            },
            error: undefined,
            load: async () => { reloaded.loaded = true; },
            movedRoom: () => null,
          }}
        />
      </MemoryRouter>
    );
    const acceptBtn = findBtn(wc.el, "Accept")!;
    const declineBtn = findBtn(wc.el, "Can't cover")!;
    await act(async () => { acceptBtn.click(); });
    expect(acceptBtn.disabled).toBe(true);
    expect(acceptBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(acceptBtn)).toBe("Accepting…");
    expect(declineBtn.disabled).toBe(true);
    expect(name(declineBtn)).toBe("Can't cover");
    await act(async () => takePending("/api/cover/cov1/respond")!.deferred.resolve(jsonRes({ ok: true })));
    await wc.until("reloaded", () => reloaded.loaded);

    responder = (url, method) => {
      if (method !== "GET") return undefined;
      if (url === "/api/briefing") return { briefing: { date: "2027-01-15", changes: [], sections: [], empty: true }, settings: { on: true, at: "07:00" } };
      if (url === "/api/classes") return [{ id: "c1", name: "7-B", gradeId: "g1", joinCode: "7B", studentCount: 1, teachers: [{ id: "t1", name: "Ms. Iyer", subject: "Maths" }] }];
      if (url === "/api/grades") return [{ id: "g1", name: "Grade 7" }];
      if (url === "/api/teachers") return [{ id: "t1", name: "Ms. Iyer", email: "iyer@s.edu" }];
      if (url.startsWith("/api/")) return [];
      return undefined;
    };

    const bp = mountNode(<MemoryRouter><BriefingPage /></MemoryRouter>);
    await bp.until("briefing loaded", () => !!findBtn(bp.el, "Turn off"));
    const toggleBtn = findBtn(bp.el, "Turn off")!;
    await act(async () => { toggleBtn.click(); });
    expect(toggleBtn.disabled).toBe(true);
    expect(toggleBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(toggleBtn)).toBe("Saving…");
    await act(async () => takePending("/api/briefing/settings")!.deferred.resolve(jsonRes({ on: false, at: "07:00" })));

    await act(async () => { actions.signIn({ userId: "admin1", schoolId: "s1", role: "admin", name: "Admin", locale: "en" }); });
    await act(async () => { await actions.load(); });
    const att = mountNode(<MemoryRouter><TeacherAttendanceToday teacherIds={["t1"]} /></MemoryRouter>);
    await att.until("teacher row", () => !!findBtn(att.el, "Absent"));
    const absBtn = findBtn(att.el, "Absent")!;
    await act(async () => { absBtn.click(); });
    expect(absBtn.disabled).toBe(true);
    expect(absBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(absBtn)).toBe("Saving…");
    await act(async () => takePending("/api/attendance/teachers")!.deferred.resolve(jsonRes({ written: 1, unchanged: 0, coverOpened: 1, correlationId: "c1" })));

    await act(async () => { actions.signIn({ userId: "u1", schoolId: "s1", role: "teacher", name: "Teacher One", locale: "en" }); });
    const sh = mountRouter("/briefing");
    await sh.until("shell rendered", () => !!findBtn(sh.el, "Sign out"));
    const signOutBtn = findBtn(sh.el, "Sign out")!;
    await act(async () => { signOutBtn.click(); });
    expect(signOutBtn.disabled).toBe(true);
    expect(signOutBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(signOutBtn)).toBe("Signing out…");
    await act(async () => takePending("/api/auth/sign-out")!.deferred.resolve(jsonRes({}, 200)));

    const lg = mountNode(<MemoryRouter><Login /></MemoryRouter>);
    const emailIn = lg.el.querySelector('input[type="email"]') as HTMLInputElement;
    const passIn = lg.el.querySelector('input[type="password"]') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(emailIn, "t@school.edu");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(passIn, "secret123456");
    await act(async () => {
      emailIn.dispatchEvent(new Event("input", { bubbles: true }));
      passIn.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const loginBtn = findBtn(lg.el, "Sign in")!;
    await act(async () => { loginBtn.click(); });
    expect(loginBtn.disabled).toBe(true);
    expect(loginBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(loginBtn)).toBe("Signing in…");
    await act(async () => takePending("/api/auth/sign-in/email")!.deferred.resolve(jsonRes({ error: { message: "Check your details" } }, 401)));
    await lg.until("login error", () => !!lg.el.querySelector("[role=alert]"));

    const cb = mountNode(<CopyButton text="INV-123" />);
    expect(findBtn(cb.el, "Copy")).toBeTruthy();
  });
});
