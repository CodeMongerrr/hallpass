// School document library and grounded answers (#80). A library entry publishes an uploaded, extracted document to
// an audience: staff, the whole school (students and families included), or one class. Answers search only published
// entries the asker may see, and cite sections they can open. Drafts and superseded versions are never searched;
// staff who manage an entry can still read them, labelled. Every query is pinned to the actor's school.
import { and, desc, eq, gt, inArray, lt, max, ne } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, can, type Actor } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import type { LibraryAnswer, LibrarySection } from "@hallpass/ai";
import { splitSections, uid } from "./repo";
import type * as T from "./types";

type Ctx = { correlationId: string; files?: R2Bucket; now?: () => Date };
type Row = typeof t.libraryDocs.$inferSelect;
type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];
const changed = (r: unknown) => ((r as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
// shortcut: an answer reads every visible published document's sections from R2 (up to MAX_DOCS); move to a
// section index (Vectorize or a sections table) once a school has more than a few dozen published documents.
const MAX_DOCS = 40;
const STAFF = new Set(["admin", "coordinator", "teacher"]);

export function library(db: DB, actor: Actor, ctx: Ctx) {
  const S = actor.schoolId;
  const now = () => ctx.now?.() ?? new Date();
  const audit = (action: string, id: string | null, outcome: "ok" | "denied", detail?: unknown) =>
    db.insert(t.auditEvents).values({ id: uid(), schoolId: S, correlationId: ctx.correlationId, actorId: actor.userId, actorKind: "user", action, resourceKind: "library", resourceId: id, outcome, detail: detail ?? null, at: now() });
  const deny = async (action: string, id: string | null, reason: string): Promise<never> => {
    await audit(action, id, "denied", { reason });
    throw new ForbiddenError(reason);
  };

  // Who may publish to an audience: the admin for anything; a class's teacher for that class's materials.
  const canManage = (audience: Row["audience"], classId: string | null) =>
    actor.role === "admin" || (audience === "class" && !!classId && can(actor, "notes.share", { schoolId: S, classId }).allow);

  let childClasses: string[] | undefined;
  const myClasses = async () => {
    if (actor.role !== "guardian") return actor.classIds ?? [];
    if (!childClasses) {
      const kids = actor.childIds ?? [];
      childClasses = kids.length ? (await db.select({ c: t.students.classId }).from(t.students).where(and(eq(t.students.schoolId, S), inArray(t.students.id, kids)))).map((x) => x.c) : [];
    }
    return childClasses;
  };
  // Who may read a published entry, and so have it searched for them.
  const canSee = async (r: Row) => {
    if (r.schoolId !== S) return false;
    if (r.state !== "published") return STAFF.has(actor.role) && canManage(r.audience, r.classId); // drafts and history: managers only
    if (r.audience === "school" || actor.role === "admin") return true;
    if (r.audience === "staff") return STAFF.has(actor.role);
    return !!r.classId && (await myClasses()).includes(r.classId);
  };

  const view = (r: Row, sections?: number): T.LibraryDoc => ({
    id: r.id, documentId: r.documentId, seriesId: r.seriesId, version: r.version, title: r.title, kind: r.kind, audience: r.audience,
    classId: r.classId, state: r.state, publishedAt: r.publishedAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
    ...(sections === undefined ? {} : { sections }),
  });
  const get = async (id: string, action: string) => {
    const r = await db.query.libraryDocs.findFirst({ where: and(eq(t.libraryDocs.schoolId, S), eq(t.libraryDocs.id, id)) });
    if (!r || !(await canSee(r))) { await audit(action, id, "denied", { reason: "not_found" }); throw new NotFoundError("library"); }
    return r;
  };
  const extractOf = (documentId: string) => db.query.documentExtracts.findFirst({ where: and(eq(t.documentExtracts.schoolId, S), eq(t.documentExtracts.documentId, documentId)) });
  const sectionsOf = async (documentId: string) => {
    const x = await extractOf(documentId);
    const obj = x && (await ctx.files?.get(x.markdownKey));
    return obj ? splitSections(await obj.text()) : null;
  };

  return {
    // A draft entry for an uploaded document. With seriesId it is the next version of that document.
    async create(r: T.LibraryCreateReq): Promise<T.LibraryDoc> {
      if (r.audience === "class" ? !r.classId : r.classId) throw new ValidationError("classId goes with audience class, and only with it");
      if (r.classId && !(await db.query.classes.findFirst({ where: and(eq(t.classes.schoolId, S), eq(t.classes.id, r.classId)) }))) throw new NotFoundError("class");
      if (!canManage(r.audience, r.classId ?? null)) await deny("library.create", null, actor.role === "admin" ? "not_your_class" : "role_lacks_action");
      const doc = await db.query.documents.findFirst({ where: and(eq(t.documents.schoolId, S), eq(t.documents.id, r.documentId)) });
      if (!doc) throw new NotFoundError("document");
      // the same rule as reading the document directly: its uploader, or staff who may create work for its class
      if (doc.uploadedBy !== actor.userId && !can(actor, "assignment.create", { schoolId: S, classId: doc.ownerKind === "class" ? doc.ownerId : undefined }).allow)
        await deny("library.create", null, "document_not_readable");
      let seriesId: string = uid(), version = 1;
      if (r.seriesId) {
        const prev = await db.query.libraryDocs.findFirst({ where: and(eq(t.libraryDocs.schoolId, S), eq(t.libraryDocs.seriesId, r.seriesId)), orderBy: desc(t.libraryDocs.version) });
        if (!prev || !canManage(prev.audience, prev.classId)) throw new NotFoundError("series");
        // a new version keeps its readers: otherwise publishing it would take the document away from them
        if (prev.audience !== r.audience || prev.classId !== (r.classId ?? null)) throw new ValidationError("a new version keeps the document's audience and class");
        seriesId = prev.seriesId;
        version = ((await db.select({ v: max(t.libraryDocs.version) }).from(t.libraryDocs).where(eq(t.libraryDocs.seriesId, seriesId)))[0]?.v ?? 0) + 1;
      }
      const row: Row = { id: uid(), schoolId: S, documentId: doc.id, seriesId, version, title: r.title.trim(), kind: r.kind, audience: r.audience, classId: r.classId ?? null,
        state: "draft", createdBy: actor.userId, createdAt: now(), publishedBy: null, publishedAt: null };
      try {
        await db.batch([db.insert(t.libraryDocs).values(row), audit("library.create", row.id, "ok", { kind: r.kind, audience: r.audience, version })] as unknown as Batch);
      } catch (e) {
        if (/UNIQUE/i.test(String(e))) throw new ConflictError("that version was just created, reload");
        throw e;
      }
      return view(row);
    },

    // Publish a draft: it becomes searchable for its audience and supersedes the series' published version in the same
    // batch. extract reads the document into sections first (once per document; cached after that).
    async publish(id: string, extract: (documentId: string) => Promise<unknown>): Promise<T.LibraryDoc> {
      const r = await get(id, "library.publish");
      if (!canManage(r.audience, r.classId)) await deny("library.publish", id, "role_lacks_action");
      if (r.state !== "draft") throw new ConflictError(`entry is ${r.state}`);
      const newer = await db.query.libraryDocs.findFirst({ where: and(eq(t.libraryDocs.schoolId, S), eq(t.libraryDocs.seriesId, r.seriesId), eq(t.libraryDocs.state, "published"), gt(t.libraryDocs.version, r.version)) });
      if (newer) throw new ConflictError(`version ${newer.version} is already published`);
      await extract(r.documentId);
      const x = await extractOf(r.documentId);
      if (!x) throw new ConflictError("document not read yet");
      const at = now();
      const res = await db.batch([
        db.update(t.libraryDocs).set({ state: "published", publishedBy: actor.userId, publishedAt: at }).where(and(eq(t.libraryDocs.id, id), eq(t.libraryDocs.state, "draft"))),
        db.update(t.libraryDocs).set({ state: "superseded" }).where(and(eq(t.libraryDocs.schoolId, S), eq(t.libraryDocs.seriesId, r.seriesId), eq(t.libraryDocs.state, "published"), ne(t.libraryDocs.id, id), lt(t.libraryDocs.version, r.version))),
        audit("library.publish", id, "ok", { version: r.version, audience: r.audience, sections: x.sections.length }),
      ] as unknown as Batch);
      if (!changed(res[0])) throw new ConflictError("entry changed, reload");
      return view({ ...r, state: "published", publishedBy: actor.userId, publishedAt: at }, x.sections.length);
    },

    // Entries this actor may see, newest first; q filters by title words.
    async list(q?: string): Promise<T.LibraryDoc[]> {
      const rows = await db.query.libraryDocs.findMany({ where: eq(t.libraryDocs.schoolId, S), orderBy: [desc(t.libraryDocs.publishedAt), desc(t.libraryDocs.createdAt)], limit: 500 });
      const words = (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const out: T.LibraryDoc[] = [];
      for (const r of rows) if ((await canSee(r)) && words.every((w) => r.title.toLowerCase().includes(w))) out.push(view(r));
      return out;
    },

    // One section, as cited by an answer: the document opens at this place. All headings come with it for navigation.
    async section(id: string, sectionId: number): Promise<T.LibrarySection> {
      const r = await get(id, "library.read");
      const parts = await sectionsOf(r.documentId);
      const s = parts?.find((p) => p.id === sectionId);
      if (!parts || !s) throw new NotFoundError("section");
      return { doc: view(r, parts.length), section: { id: s.id, heading: s.heading, text: s.text }, headings: parts.map(({ id, heading }) => ({ id, heading })) };
    },

    // The original file, for anyone who may read the entry.
    async file(id: string): Promise<{ body: ReadableStream; mime: string; name: string }> {
      const r = await get(id, "library.read");
      const d = await db.query.documents.findFirst({ where: and(eq(t.documents.schoolId, S), eq(t.documents.id, r.documentId)) });
      const obj = d && (await ctx.files?.get(d.fileKey));
      if (!d || !obj) throw new NotFoundError("file");
      return { body: obj.body, mime: d.mime, name: r.title };
    },

    // A question answered from the published sections this actor may see, with sources they can open.
    async ask(question: string, answer: (q: { question: string; sections: LibrarySection[] }) => Promise<LibraryAnswer>): Promise<T.LibraryAnswerRes> {
      const rows = await db.query.libraryDocs.findMany({ where: and(eq(t.libraryDocs.schoolId, S), eq(t.libraryDocs.state, "published")), orderBy: desc(t.libraryDocs.publishedAt) });
      const visible: Row[] = [];
      let skipped = 0; // visible but past MAX_DOCS: an answer of "not found" must not claim they were searched
      for (const r of rows) if (await canSee(r)) { if (visible.length < MAX_DOCS) visible.push(r); else skipped++; }
      const byId = new Map(visible.map((r) => [r.id, r]));
      const sections: LibrarySection[] = [];
      const headings = new Map<string, string>();
      for (const r of visible) {
        for (const p of (await sectionsOf(r.documentId)) ?? []) {
          const ref = `${r.id}:${p.id}`;
          headings.set(ref, p.heading);
          sections.push({ ref, docKey: r.seriesId, title: r.title, version: r.version, heading: p.heading, text: p.text });
        }
      }
      const a = await answer({ question, sections });
      if (skipped && a.status === "not_found") a.answer = `I couldn't find that in the school's ${MAX_DOCS} newest documents. ${skipped} older ${skipped === 1 ? "one wasn't" : "ones weren't"} searched; check the library list.`;
      const source = (ref: string) => {
        const [entryId, sid] = ref.split(":");
        const r = byId.get(entryId!)!;
        return { entryId: r.id, title: r.title, version: r.version, kind: r.kind, sectionId: Number(sid), heading: headings.get(ref) ?? "" };
      };
      await audit("library.ask", null, "ok", { status: a.status, reason: a.reason ?? null, documents: visible.length, skipped, cited: a.citations.length, withheld: a.withheld });
      return {
        status: a.status, answer: a.answer,
        citations: a.citations.map((c) => ({ ...source(c.ref), quote: c.quote })),
        excerpts: a.excerpts.map((e) => ({ ...source(e.ref), text: e.text })), withheld: a.withheld,
      };
    },
  };
}
export type Library = ReturnType<typeof library>;
