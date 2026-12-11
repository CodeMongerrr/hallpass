// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost/?demo"}
// Role pages (#93): the real route table and Shell, rendered in a DOM with demo data (?demo, mocks/data.ts, fictional).
// Queries use roles, names and hrefs, never CSS classes. Pixel layout at phone width is not checked here (docs/TESTING.md).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, matchRoutes, RouterProvider } from "react-router";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Role } from "./mocks/types";
import { demoAccounts } from "./mocks/data";
import { actions } from "./lib/store";
import { DEMO } from "./lib/api";
import { HOME, NAV } from "./ui/Shell";
import { routes } from "./routes";

const ROLES = Object.keys(HOME) as Role[];
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
// No live socket in tests: a socket that never opens leaves the store on demo data.
beforeAll(() => { (globalThis as Record<string, unknown>).WebSocket = class { send() {} close() {} }; });

let mounted: { root: Root; el: HTMLElement }[] = [];
afterEach(() => { for (const m of mounted) act(() => m.root.unmount()), m.el.remove(); mounted = []; history.replaceState(null, "", "/?demo"); });

const signInAs = (role: Role) => act(() => actions.signIn({ ...demoAccounts[role], schoolId: "sch_greenfield", locale: "en" }));
async function open(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  mounted.push({ root, el });
  await act(async () => root.render(<RouterProvider router={router} />));
  // Named waits: a failure says which step never happened, not just "timeout".
  const until = async (what: string, ok: () => boolean, ms = 4000) => {
    for (const start = Date.now(); !ok();) {
      if (Date.now() - start > ms) throw new Error(`Step never happened: ${what}. At ${router.state.location.pathname}, page says: ${el.textContent?.slice(0, 300)}`);
      await act(() => new Promise((r) => setTimeout(r, 25)));
    }
  };
  const loaded = () => until(`${path} finished loading`, () => !!el.querySelector("main") && !el.querySelector("main [aria-busy=true]"));
  return { router, el, until, loaded, at: () => router.state.location.pathname };
}
const navHrefs = (el: HTMLElement) => [...el.querySelectorAll('nav[aria-label="Main"]')].map((n) => [...n.querySelectorAll("a")].map((a) => a.getAttribute("href")));
const name = (e: Element) => (e.getAttribute("aria-label") ?? e.textContent ?? "").trim() || e.getAttribute("title") || "";
const click = (e: Element | null | undefined) => act(async () => { (e as HTMLElement).click(); });
function type(e: Element | null, value: string) {
  const el = e as HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

it("runs in demo mode, so pages render the fictional seed without a server", () => expect(DEMO).toBe(true));

describe("role navigation", () => {
  // The route table is the source of truth for who may open what: each page is wrapped in <Allow roles>.
  const allowedOn = (path: string) => {
    const leaf = matchRoutes(routes, path)?.at(-1)?.route.element as { props?: { roles?: Role[] } } | undefined;
    return leaf?.props?.roles;
  };
  it.each(ROLES)("NAV-1 %s: 3 to 5 places, and every one opens a page this role is allowed on", (role) => {
    expect(NAV[role].length).toBeGreaterThanOrEqual(3);
    expect(NAV[role].length).toBeLessThanOrEqual(5);
    for (const [to] of NAV[role]) expect(allowedOn(to), `${role} nav item ${to}`).toContain(role);
  });

  it.each(ROLES)("NAV-2 %s: home shows both Main navs (sidebar and phone tab bar) with the same places", async (role) => {
    signInAs(role);
    const p = await open(HOME[role]);
    await p.loaded();
    const want = NAV[role].map(([to]) => to);
    expect(navHrefs(p.el), "desktop sidebar and phone tab bar must list the same places").toEqual([want, want]);
  });
});

describe("direct routes: a wrong role or no session never sees the page", () => {
  it.each([
    ["student", "/admin/settings"], ["guardian", "/teacher/work/new"], ["teacher", "/admin"], ["coordinator", "/admin/people/roster"], ["student", "/tracker"], ["admin", "/student"],
  ] as [Role, string][])("ROUTE-1 %s opening %s lands on their own home", async (role, path) => {
    signInAs(role);
    const p = await open(path);
    await p.until(`redirect to ${HOME[role]}`, () => p.at() === HOME[role]);
  });

  it("ROUTE-2 a signed-out direct link goes to sign-in", async () => {
    await act(() => actions.signOut());
    const p = await open("/teacher/work/a1");
    await p.until("redirect to /login", () => p.at() === "/login");
    expect(p.router.state.location.search).toBe(`?next=${encodeURIComponent("/teacher/work/a1")}`); // comes back here after sign-in
  });

  it("ROUTE-3 an old address forwards to its new place", async () => {
    signInAs("admin");
    const p = await open("/admin/policy");
    await p.until("redirect /admin/policy -> /admin/settings", () => p.at() === "/admin/settings");
  });
});

describe("page states", () => {
  it("STATE-1 loading shows a busy placeholder, then the page", async () => {
    signInAs("teacher");
    const p = await open("/teacher");
    expect(p.el.querySelector("main [aria-busy=true]")?.textContent, "loading placeholder").toContain("Loading");
    await p.loaded();
    expect(p.el.querySelector("main h1"), "page heading after load").not.toBeNull();
  });

  it("STATE-2 a failed load shows a plain-words alert with Try again, and Try again recovers", async () => {
    history.replaceState(null, "", "/?demo&fail=1"); // mockRequest fails while ?fail is in the address
    signInAs("teacher");
    const p = await open("/teacher");
    await p.until("load error alert", () => !!p.el.querySelector("main [role=alert]"));
    const retry = [...p.el.querySelectorAll("main [role=alert] button")].find((b) => name(b) === "Try again");
    expect(retry, "the error alert needs a Try again button").toBeTruthy();
    history.replaceState(null, "", "/?demo");
    await click(retry);
    await p.until("page after retry", () => !p.el.querySelector("main [role=alert]") && !!p.el.querySelector("main h1"));
  });

  it("STATE-3 an unknown detail id shows an empty state with a way back to its list", async () => {
    signInAs("admin");
    const p = await open("/admin/operations/audit/no-such-trace"); // an old address, redirected to Activity
    await p.loaded();
    expect(p.el.querySelector("main")?.textContent).toContain("This activity isn't here");
    await click([...p.el.querySelectorAll("main a")].find((a) => a.getAttribute("href") === "/admin/operations/activity"));
    await p.until("back on Activity", () => p.at() === "/admin/operations/activity");
  });

  it("STATE-4 saving a form: a failure keeps the text and says why; the retry saves and confirms", async () => {
    signInAs("student");
    const p = await open("/student/doubts");
    await p.loaded();
    const form = p.el.querySelector("main form")!;
    const doubts = () => p.el.querySelectorAll("main form ~ ul > li").length;
    const before = doubts();
    const box = form.querySelector("textarea");
    await act(async () => type(box, "How do I start question 3?"));
    const send = [...form.querySelectorAll("button")].find((b) => name(b) === "Send to my teacher")!;
    history.replaceState(null, "", "/?demo&fail=1");
    await click(send);
    await p.until("save error alert in the form", () => !!form.querySelector("[role=alert]"));
    expect((box as HTMLTextAreaElement).value, "a failed save must not lose what was typed").toBe("How do I start question 3?");
    history.replaceState(null, "", "/?demo");
    await click(send);
    await p.until("save confirmation", () => (form.querySelector("[role=status]")?.textContent ?? "").startsWith("Sent to your teacher"));
    expect(form.querySelector("[role=alert]")).toBeNull();
    expect(doubts(), "the saved doubt is listed once").toBe(before + 1);
  });
});

describe("journey back from a detail link", () => {
  it("JOURNEY-1 teacher: work list -> assignment -> back link returns to the list", async () => {
    signInAs("teacher");
    const p = await open("/teacher/work");
    await p.loaded();
    const detail = [...p.el.querySelectorAll("main a")].find((a) => /^\/teacher\/work\/[^/]+$/.test(a.getAttribute("href") ?? "") && !/briefs|new|library|tests/.test(a.getAttribute("href")!));
    expect(detail, "the work list links to at least one assignment").toBeTruthy();
    await click(detail);
    await p.until("assignment detail open", () => p.at() === detail!.getAttribute("href"));
    await click([...p.el.querySelectorAll("main a")].find((a) => name(a).includes("Academic work")));
    await p.until("back on the work list", () => p.at() === "/teacher/work");
  });
});

describe("accessible controls on every role's home", () => {
  it.each(ROLES)("A11Y-1 %s: skip link reaches main, and every link, button and form field has a name", async (role) => {
    signInAs(role);
    const p = await open(HOME[role]);
    await p.loaded();
    const skip = p.el.querySelector('a[href="#main"]');
    expect(skip && name(skip), "skip link").toBe("Skip to content");
    expect(p.el.querySelector("main#main"), "skip link target").not.toBeNull();
    const unnamed = [...p.el.querySelectorAll("a, button")].filter((e) => !name(e)).map((e) => e.outerHTML.slice(0, 120));
    expect(unnamed, "links and buttons without an accessible name").toEqual([]);
    const fields = [...p.el.querySelectorAll("select, input:not([type=hidden]), textarea")];
    const unlabelled = fields.filter((f) => !f.closest("label") && !f.getAttribute("aria-label") && !(f.id && p.el.querySelector(`label[for="${f.id}"]`))).map((f) => f.outerHTML.slice(0, 120));
    expect(unlabelled, "form fields without a label").toEqual([]);
  });
});

describe("teaching drafts from what the class finds hard (#81)", () => {
  it("TEACH-1 teacher: Draft a reply shows an editable draft and who it would go to; Suggest practice switches", async () => {
    signInAs("teacher");
    const p = await open("/teacher/work/a_frac");
    await p.loaded();
    await p.until("insight panel", () => /What the class finds hard/.test(p.el.textContent ?? ""));
    await click([...p.el.querySelectorAll("main button")].find((b) => name(b) === "Draft a reply"));
    await p.until("reply draft", () => !!p.el.querySelector("dialog textarea") && /Would go to \d+ students/.test(p.el.textContent ?? ""));
    expect((p.el.querySelector("dialog textarea") as HTMLTextAreaElement).value).toMatch(/^Some of you asked about Q9/);
    expect(p.el.textContent).toMatch(/Nothing is sent from here/);
    await click([...p.el.querySelectorAll("dialog button")].find((b) => name(b) === "Suggest practice"));
    await p.until("practice draft", () => /1\. Write two fractions equal to 1\/3/.test((p.el.querySelector("dialog textarea") as HTMLTextAreaElement | null)?.value ?? ""));
  });
});

describe("school document library (#80)", () => {
  it("LIB-1 admin: Settings → Library lists documents, answers a question, and a source opens at its section", async () => {
    signInAs("admin");
    const p = await open("/admin/settings");
    await p.loaded();
    await click([...p.el.querySelectorAll("main a")].find((a) => a.getAttribute("href") === "/admin/settings/library"));
    await p.until("library list loaded", () => /Family communication policy/.test(p.el.textContent ?? ""));
    expect(p.el.textContent).toMatch(/Other versions \(1\)/);
    const box = [...p.el.querySelectorAll("main input")].find((i) => i.closest("label")?.textContent?.includes("Ask the school's documents"));
    await act(async () => type(box!, "When can parents receive reminders?"));
    await click([...p.el.querySelectorAll("main button")].find((b) => name(b) === "Ask"));
    await p.until("answer with a source", () => !!p.el.querySelector('main a[href="/admin/settings/library/lib_pol2/0"]') && /8 am and 8 pm/.test(p.el.textContent ?? ""));
    await click(p.el.querySelector('main a[href="/admin/settings/library/lib_pol2/0"]'));
    await p.until("section open", () => p.at() === "/admin/settings/library/lib_pol2/0" && /From January, parents receive reminders/.test(p.el.textContent ?? ""));
    expect([...p.el.querySelectorAll('nav[aria-label="Sections"] a')].map(name)).toEqual(["Reminders", "Fees"]);
  });
  it("LIB-2 teacher: Academic work has a Library tab, and a question the documents don't cover says so", async () => {
    signInAs("teacher");
    const p = await open("/teacher/work/library");
    await p.loaded();
    await p.until("library list loaded", () => /Family communication policy/.test(p.el.textContent ?? ""));
    expect([...p.el.querySelectorAll("main a")].some((a) => a.getAttribute("href") === "/teacher/work/library")).toBe(true);
    const box = [...p.el.querySelectorAll("main input")].find((i) => i.closest("label")?.textContent?.includes("Ask the school's documents"));
    await act(async () => type(box!, "What colour is the sports day uniform?"));
    await click([...p.el.querySelectorAll("main button")].find((b) => name(b) === "Ask"));
    await p.until("not in the documents", () => /That isn't in the school's documents\./.test(p.el.textContent ?? ""));
  });
});

describe("test papers (#82)", () => {
  it("TEST-1 teacher: start a test, write a question, see the marks check, and the student preview hides the answer", async () => {
    signInAs("teacher");
    const p = await open("/teacher/work/tests");
    await p.loaded();
    await p.until("tests page", () => /New test/.test(p.el.textContent ?? ""));
    const field = (label: string) => [...p.el.querySelectorAll("main input, main textarea")].find((i) => i.closest("label")?.querySelector("span")?.textContent === label)!;
    await act(async () => type(field("Title"), "Fractions check"));
    await act(async () => type(field("Total marks"), "2"));
    await click([...p.el.querySelectorAll("main button")].find((b) => name(b) === "Start the test"));
    await p.until("editor open", () => /^\/teacher\/work\/tests\/tp_/.test(p.at()) && /Questions add up to 0 of 2 marks/.test(p.el.textContent ?? ""));
    await click([...p.el.querySelectorAll("main button")].find((b) => name(b) === "Multiple choice"));
    await p.until("question added", () => /Question 1 · Multiple choice/.test(p.el.textContent ?? ""));
    await act(async () => type(field("Question"), "What is 1/5 + 2/5?"));
    await act(async () => type(field("Options, one per line"), "3/5\n3/10\n2/5"));
    await act(async () => type(field("Correct option (copy it exactly)"), "3/5"));
    await p.until("total still short", () => /add up to 1 marks; the paper is out of 2/.test(p.el.textContent ?? ""));
    await act(async () => type(field("Marks"), "2"));
    await p.until("total matches", () => /Questions add up to 2 of 2 marks/.test(p.el.textContent ?? ""));
    await click([...p.el.querySelectorAll("main button")].find((b) => name(b) === "Student preview"));
    await p.until("student preview", () => /What students see/.test(p.el.textContent ?? ""));
    const preview = p.el.querySelector("main article")!.textContent ?? "";
    expect(preview).toMatch(/1\. What is 1\/5 \+ 2\/5\? \(2 marks\)/);
    expect(preview).not.toMatch(/Correct option|Model answer|rubric|What it tests/i);
  });
});

describe("accessible routes and demo UX feedback", () => {
  it.each(ROLES)("A11Y-2 %s: every nav route has skip link, named links/buttons, and labelled inputs", async (role) => {
    signInAs(role);
    for (const [path] of NAV[role]) {
      const p = await open(path);
      await p.loaded();
      expect(p.el.querySelector('a[href="#main"]'), `${path} skip link`).not.toBeNull();
      expect(p.el.querySelector("main#main"), `${path} main#main`).not.toBeNull();
      const unnamed = [...p.el.querySelectorAll("a, button")].filter((e) => !name(e)).map((e) => e.outerHTML.slice(0, 120));
      expect(unnamed, `${path} unnamed links/buttons`).toEqual([]);
      const fields = [...p.el.querySelectorAll("select, input:not([type=hidden]), textarea")];
      const unlabelled = fields.filter((f) => !f.closest("label") && !f.getAttribute("aria-label") && !(f.id && p.el.querySelector(`label[for="${f.id}"]`))).map((f) => f.outerHTML.slice(0, 120));
      expect(unlabelled, `${path} unlabelled fields`).toEqual([]);
    }
  });

  it("UX-DEMO-1 Teacher Morning briefing drawer has no dead test controls in demo mode", async () => {
    signInAs("teacher");
    const p = await open("/teacher");
    await p.loaded();
    const trigger = [...p.el.querySelectorAll("main button")].find((b) => name(b).includes("Morning briefing"));
    expect(trigger).toBeTruthy();
    await click(trigger);
    await p.until("briefing drawer open", () => !!p.el.querySelector("dialog"));
    const dlg = p.el.querySelector("dialog")!;
    expect([...dlg.querySelectorAll("button")].some((b) => name(b) === "Send me a test now")).toBe(false);
    expect(dlg.querySelectorAll("input, select").length).toBe(0);
    expect(dlg.textContent).toMatch(/live school|briefing/i);
  });

  it("UX-DEMO-2 Student doubts shows Sending… and aria-busy while pending", async () => {
    signInAs("student");
    const s = await open("/student/doubts");
    await s.loaded();
    const box = s.el.querySelector("main form textarea");
    await act(async () => type(box, "Checking button loading state"));
    const sendBtn = [...s.el.querySelectorAll("main form button")].find((b) => name(b) === "Send to my teacher") as HTMLButtonElement;
    await act(async () => { sendBtn.click(); });
    expect(sendBtn.disabled).toBe(true);
    expect(sendBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(sendBtn)).toBe("Sending…");
    await s.until("doubt sent", () => name(sendBtn) === "Send to my teacher" && (s.el.textContent ?? "").includes("Sent to your teacher"));
  });

  it("UX-DEMO-3 Proposal review shows Discarding… only on Discard while Publish stays disabled", async () => {
    signInAs("teacher");
    const tr = await open("/teacher/work/review/p_poster");
    await tr.loaded();
    const discardBtn = [...tr.el.querySelectorAll("main button")].find((b) => name(b) === "Discard") as HTMLButtonElement;
    const pubBtn = [...tr.el.querySelectorAll("main button")].find((b) => /Approve|Answer .* question/.test(name(b))) as HTMLButtonElement;
    expect(discardBtn && pubBtn).toBeTruthy();
    await act(async () => { discardBtn.click(); });
    expect(discardBtn.disabled).toBe(true);
    expect(discardBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(discardBtn)).toBe("Discarding…");
    expect(pubBtn.disabled).toBe(true);
    expect(name(pubBtn)).not.toMatch(/Publishing…|Discarding…/);
  });

  it("UX-DEMO-4 Admin Pause switch shows Updating… while pending", async () => {
    signInAs("admin");
    const ad = await open("/admin");
    await ad.loaded();
    const pauseBtn = ad.el.querySelector('main button[role="switch"]') as HTMLButtonElement;
    expect(pauseBtn).toBeTruthy();
    const origConfirm = globalThis.confirm;
    globalThis.confirm = () => true;
    try {
      await act(async () => { pauseBtn.click(); });
      expect(pauseBtn.disabled).toBe(true);
      expect(pauseBtn.getAttribute("aria-busy")).toBe("true");
      expect(ad.el.textContent).toContain("Updating…");
      await ad.until("pause settled", () => !pauseBtn.disabled);
    } finally {
      globalThis.confirm = origConfirm;
    }
  });

  it("UX-DEMO-5 Admin Invite shows Inviting… and CopyButton shows Copied / manual copy fallback", async () => {
    signInAs("admin");
    const cls = await open("/admin/people");
    await cls.loaded();
    const inviteBtn = [...cls.el.querySelectorAll("main button")].find((b) => name(b) === "Invite student") as HTMLButtonElement;
    expect(inviteBtn).toBeTruthy();
    await act(async () => { inviteBtn.click(); });
    expect(inviteBtn.disabled).toBe(true);
    expect(inviteBtn.getAttribute("aria-busy")).toBe("true");
    expect(name(inviteBtn)).toBe("Inviting…");
    await cls.until("copy invite button", () => [...cls.el.querySelectorAll("main button")].some((b) => name(b) === "Copy link"));
    const origClip = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
    try {
      const copyBtn = [...cls.el.querySelectorAll("main button")].find((b) => name(b) === "Copy link") as HTMLButtonElement;
      expect(copyBtn).toBeTruthy();
      await click(copyBtn);
      await cls.until("copied label", () => name(copyBtn) === "Copied");
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { throw new Error("denied"); } }, configurable: true });
      await click(copyBtn);
      await cls.until("manual copy hint", () => (copyBtn.parentElement?.textContent ?? "").includes("Select and copy it"));
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: origClip, configurable: true });
    }
  });
});
