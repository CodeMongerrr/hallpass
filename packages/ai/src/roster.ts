// Roster CSV: a real parser, a synonym table for headers, and the model only for headers it cannot place.
// Matching against existing students is deterministic; near matches are flagged, never merged.
import { z } from "zod";
import { ValidationError } from "@hallpass/core";
import type { ModelClient } from "./client";
import { dataBlock, promptsFor } from "./prompts";
import { classKey } from "./extract";

export const ROSTER_FIELDS = ["name", "class", "rollNo", "guardianName", "guardianPhone", "guardianLanguage"] as const;
export type RosterField = (typeof ROSTER_FIELDS)[number];
export type RosterRow = { line: number; name: string; class: string; rollNo?: string; guardianName?: string; guardianPhone?: string; guardianLanguage?: string };
export type RowIssue = { line: number; field: RosterField | "row"; question: string };

// RFC 4180: quoted fields, doubled quotes, commas and newlines inside quotes. Also accepts ; and tab files.
export function parseCsv(text: string): string[][] {
  return parseCsvLines(text).map((r) => r.cells);
}

// Same parser, keeping the physical line each row starts on, so issues point at the right line
// even after blank lines or a quoted field with a newline in it.
export function parseCsvLines(text: string): { cells: string[]; line: number }[] {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.split(/\r?\n/, 1)[0] ?? "";
  const sep = [",", ";", "\t"].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0]!;
  const rows: { cells: string[]; line: number }[] = [];
  let row: string[] = [], cell = "", quoted = false;
  let line = 1, rowStart = 1;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else { cell += c; if (c === "\n" || (c === "\r" && src[i + 1] !== "\n")) line++; }
    } else if (c === '"' && cell === "") quoted = true; // a quote mid-cell is a literal, as in Riya "Ri"
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); rows.push({ cells: row, line: rowStart }); row = []; cell = "";
      line++; rowStart = line;
    } else cell += c;
  }
  if (quoted) throw new ValidationError("unterminated_quote", { row: rowStart });
  if (cell !== "" || row.length) { row.push(cell); rows.push({ cells: row, line: rowStart }); }
  return rows.filter((r) => r.cells.some((c) => c.trim() !== ""));
}

const SYNONYMS: Record<RosterField, string[]> = {
  name: ["name", "student name", "student", "full name", "naam", "student full name"],
  class: ["class", "grade", "section", "class section", "grade section", "std", "standard", "division"],
  rollNo: ["roll", "roll no", "roll number", "rollno", "admission no", "admission number", "id"],
  guardianName: ["guardian", "guardian name", "parent", "parent name", "father name", "mother name"],
  guardianPhone: ["phone", "mobile", "guardian phone", "parent phone", "parent mobile", "contact", "whatsapp", "phone number"],
  guardianLanguage: ["language", "preferred language", "guardian language", "bhasha"],
};
const headerKey = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function mapHeadersByRule(headers: string[]): (RosterField | null)[] {
  return headers.map((h) => (Object.keys(SYNONYMS) as RosterField[]).find((f) => SYNONYMS[f].includes(headerKey(h))) ?? null);
}

const HeaderMap = z.object({ mappings: z.array(z.object({ header: z.string(), field: z.enum([...ROSTER_FIELDS, "ignore"]) })) });

export async function parseRoster(
  csv: string,
  opts: { client?: ModelClient; knownClasses?: string[]; correlationId: string; schoolId?: string; promptVersion?: string },
): Promise<{ rows: RosterRow[]; issues: RowIssue[]; headerMap: (RosterField | null)[]; usedModel: boolean }> {
  let parsed: { cells: string[]; line: number }[];
  try {
    parsed = parseCsvLines(csv);
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    const row = Number(e.detail?.row ?? 1);
    return { rows: [], issues: [{ line: row, field: "row", question: `The file has a quote mark that is never closed, starting on line ${row}. Please fix it and upload again.` }], headerMap: [], usedModel: false };
  }
  const headers = parsed[0]?.cells ?? [];
  const body = parsed.slice(1);
  const map = mapHeadersByRule(headers);
  let usedModel = false;
  const unknown = headers.filter((_, i) => !map[i]);
  if (unknown.length && opts.client) {
    const prompts = promptsFor(opts.promptVersion);
    // only the unplaced columns, so known names and phone numbers are not sent to the model
    const sample = body.slice(0, 3).map((r) => Object.fromEntries(headers.flatMap((h, i) => (map[i] ? [] : [[h, r.cells[i] ?? ""]]))));
    try {
      const out = await opts.client.complete({
        task: "map_roster_headers", tier: "fast", promptVersion: prompts.version, system: prompts.mapHeaders.system,
        user: `Unmapped headers:\n${dataBlock("headers", JSON.stringify(unknown))}\nFields already taken: ${JSON.stringify(map.filter(Boolean))}\n${dataBlock("sample_rows", JSON.stringify(sample))}`,
        schema: HeaderMap, input: { unknown, sample }, correlationId: opts.correlationId, schoolId: opts.schoolId, maxTokens: 300,
      });
      usedModel = true;
      for (const m of out.data.mappings) {
        const i = headers.indexOf(m.header);
        // the model may only fill gaps, never take a field the rules already placed
        if (i >= 0 && !map[i] && m.field !== "ignore" && !map.includes(m.field)) map[i] = m.field;
      }
    } catch {
      // fall through: rows will show the missing columns as issues
    }
  }

  const rows: RosterRow[] = [];
  const issues: RowIssue[] = [];
  if (!map.includes("name")) issues.push({ line: 1, field: "name", question: "Which column has the student's name?" });
  if (!map.includes("class")) issues.push({ line: 1, field: "class", question: "Which column has the class?" });

  const known = opts.knownClasses?.map((c) => [classKey(c), c] as const);
  const seen = new Map<string, number>();
  body.forEach(({ cells, line }) => {
    const get = (f: RosterField) => { const i = map.indexOf(f); return i >= 0 ? cells[i]?.trim() || undefined : undefined; };
    const row: RosterRow = { line, name: (get("name") ?? "").replace(/\s+/g, " "), class: get("class") ?? "", rollNo: get("rollNo"), guardianName: get("guardianName"), guardianLanguage: get("guardianLanguage") };
    const phone = get("guardianPhone");
    if (phone) {
      const p = normalizePhone(phone);
      if (p) row.guardianPhone = p;
      else issues.push({ line, field: "guardianPhone", question: `Line ${line}: "${phone}" is not a valid phone number. What is it?` });
    }
    if (!row.name) issues.push({ line, field: "name", question: `Line ${line} has no student name. Skip it?` });
    if (!row.class) issues.push({ line, field: "class", question: `Line ${line} (${row.name || "no name"}) has no class. Which class?` });
    else if (known) {
      const hit = known.find(([k]) => k === classKey(row.class));
      if (hit) row.class = hit[1];
      else issues.push({ line, field: "class", question: `Line ${line}: class "${row.class}" does not exist. Which class?` });
    }
    const key = `${nameKey(row.name)}|${classKey(row.class)}`;
    if (nameKey(row.name) && seen.has(key)) issues.push({ line, field: "row", question: `Line ${line} repeats line ${seen.get(key)} (${row.name}). Keep both?` });
    else seen.set(key, line);
    rows.push(row);
  });
  return { rows, issues, headerMap: map, usedModel };
}

// Indian mobile numbers to E.164; other countries must already carry a +.
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/[^\d+]/g, "");
  if (/^\+\d{8,15}$/.test(digits)) return digits;
  const d = digits.replace(/^\+/, "").replace(/^0/, "");
  if (/^[6-9]\d{9}$/.test(d)) return `+91${d}`;
  if (/^91[6-9]\d{9}$/.test(d)) return `+${d}`;
  return null;
}

// Latin accents fold away ("José" = "Jose"); every other script (Tamil, Bengali, Devanagari...) is kept as written.
export const nameKey = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{M} ]/gu, "").replace(/\s+/g, " ").trim();

export type Existing = { id: string; name: string; class: string; guardianPhone?: string };
export type Match = { line: number; kind: "exact" | "near" | "new"; existingId?: string; reason?: string };

// exact: same normalized name + class + phone (or no phone on either side). near: small spelling
// difference with the same phone or class. Near matches go to a person to decide merge-or-new.
export function matchRoster(rows: RosterRow[], existing: Existing[]): Match[] {
  return rows.map((r) => {
    const n = nameKey(r.name), c = classKey(r.class);
    if (!n) return { line: r.line, kind: "new" }; // an empty key must never match anyone
    for (const e of existing) {
      const sameClass = classKey(e.class) === c;
      const samePhone = !!r.guardianPhone && r.guardianPhone === e.guardianPhone;
      const phonesAgree = samePhone || !r.guardianPhone || !e.guardianPhone;
      if (nameKey(e.name) === n && sameClass && phonesAgree) return { line: r.line, kind: "exact", existingId: e.id };
    }
    for (const e of existing) {
      const d = editDistance(nameKey(e.name), n);
      const samePhone = !!r.guardianPhone && r.guardianPhone === e.guardianPhone;
      if (d > 0 && d <= 2 && (samePhone || classKey(e.class) === c)) return { line: r.line, kind: "near", existingId: e.id, reason: `"${r.name}" looks like "${e.name}"${samePhone ? ", same guardian phone" : ", same class"}` };
    }
    return { line: r.line, kind: "new" };
  });
}

export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}
