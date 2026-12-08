import { Buffer } from "node:buffer";
import { d1RunSink, mapHeadersByRule, parseCsvLines, readRosterImage, toText, type WorkersAI } from "@hallpass/ai";
import { sniffMime } from "@hallpass/channels";
import { UpstreamError, ValidationError } from "@hallpass/core";
import type { DB } from "@hallpass/db";
import type { RosterColumn, RosterTable } from "./types";

export const MAX_ROSTER_BYTES = 4 * 1024 * 1024;
const MAX_TABLE_ROWS = 500;
const MAX_COLUMNS = 40;
const MAX_TEXT = 180_000;
const CSV = new Set(["csv", "tsv"]);
const PHOTOS: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const OFFICE: Record<string, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  xls: "application/vnd.ms-excel",
};
const MAX_CELL = 240;
const FIELDS = ["name", "className", "guardianName", "guardianPhone"] as const;

function table(label: string, columns: string[], rows: RosterTable["rows"], fromImage = false): RosterTable {
  if (rows.length === 0) throw new ValidationError("There are no student rows in this table.");
  if (rows.length > MAX_TABLE_ROWS) throw new ValidationError("Use a table with up to 500 rows at a time.");
  if (columns.length > MAX_COLUMNS || rows.some((r) => r.cells.length > MAX_COLUMNS)) throw new ValidationError("Use a table with up to 40 columns at a time.");
  const width = Math.max(columns.length, ...rows.map((row) => row.cells.length));
  const headings = Array.from({ length: width }, (_, i) => columns[i]?.trim() || `Column ${i + 1}`);
  const guesses = mapHeadersByRule(headings).map((field): RosterColumn | null =>
    field === "class" ? "className" : FIELDS.find((key) => key === field) ?? null);
  return {
    label, columns: headings.map((h) => h.slice(0, MAX_CELL)), guesses, fromImage,
    rows: rows.map((r) => ({ ...r, unclear: r.unclear || r.cells.some((cell) => cell.length > MAX_CELL), cells: r.cells.map((cell) => cell.trim().slice(0, MAX_CELL)) })),
  };
}

export function textRoster(text: string, label: string) {
  if (text.length > MAX_TEXT || text.includes("\0")) throw new ValidationError("Use a UTF-8 table under 180 KB.");
  let records: ReturnType<typeof parseCsvLines>;
  try { records = parseCsvLines(text); }
  catch { throw new ValidationError("A quoted cell is unfinished. Check the file or paste the table again."); }
  const [head, ...rows] = records;
  if (!head) throw new ValidationError("There are no student rows in this table.");
  return table(label, head.cells, rows.map(({ cells, line }) => ({ cells, source: `Row ${line}` })));
}

const pipeRow = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/)
  .map((part) => part.trim().replace(/^\*\*(.*?)\*\*$/, "$1").replace(/\\([|\\])/g, "$1"));
const divider = (line: string) => /\|/.test(line) && pipeRow(line).every((piece) => /^:?-{2,}:?$/.test(piece));

export function officeTables(markdown: string): RosterTable[] {
  if (markdown.length > MAX_TEXT) throw new ValidationError("The document contains too much text. Split the roster into smaller files.");
  const lines = markdown.split(/\r?\n/);
  const tables: RosterTable[] = [];
  let section = "";
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!.trim();
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) section = heading[1]!.trim().slice(0, 100);
    if (!line.includes("|") || !divider(lines[at + 1] ?? "")) continue;
    const columns = pipeRow(line);
    const rows: RosterTable["rows"] = [];
    at += 2;
    while (at < lines.length && lines[at]!.includes("|") && !divider(lines[at]!) && !divider(lines[at + 1] ?? "")) {
      const cells = pipeRow(lines[at]!);
      if (cells.some(Boolean)) rows.push({ cells, source: `Table ${tables.length + 1}, row ${rows.length + 2}` });
      at++;
    }
    at--;
    if (rows.length) tables.push(table(section ? `${section} · Table ${tables.length + 1}` : `Table ${tables.length + 1}`, columns, rows));
    if (tables.length > 20 || tables.reduce((total, item) => total + item.rows.length, 0) > MAX_TABLE_ROWS) {
      throw new ValidationError("Split the document into files with up to 500 rows and 20 tables each.");
    }
  }
  if (!tables.length) throw new ValidationError("Could not find a table in this file. Put the names in a table or paste the roster here.");
  return tables;
}

export async function fileRoster(file: File, ai: WorkersAI | undefined, db: DB, schoolId: string, correlationId: string): Promise<RosterTable[]> {
  if (file.size === 0 || file.size > MAX_ROSTER_BYTES) throw new ValidationError("Choose a file between 1 byte and 4 MB.");
  const ext = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (CSV.has(ext)) {
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new ValidationError("Save the table as UTF-8 and choose it again."); }
    return [textRoster(text, "Uploaded table")];
  }
  const photo = Object.hasOwn(PHOTOS, ext) ? PHOTOS[ext] : undefined;
  const office = Object.hasOwn(OFFICE, ext) ? OFFICE[ext] : undefined;
  if (!photo && !office) throw new ValidationError("Choose a supported roster file or paste your table.");
  const legacyExcel = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  const signature = sniffMime(bytes);
  if (photo ? signature !== photo : ext === "xls" ? !legacyExcel.every((b, i) => bytes[i] === b) : signature !== "application/zip") {
    throw new ValidationError("The contents do not match the file type. Export the file again and retry.");
  }
  if (!ai) throw new UpstreamError("File reading is temporarily unavailable. Try again or paste a table.");
  const record = d1RunSink(db);
  const meta = { schoolId, correlationId, timeoutMs: 18_000, sink: (row: Parameters<typeof record>[0]) =>
    record({ ...row, error: row.error ? "Roster file could not be read" : undefined }) };
  if (photo) {
    const rows = await readRosterImage(ai, `data:${photo};base64,${Buffer.from(bytes).toString("base64")}`, meta);
    return [table("Image", ["Student name", "Class", "Guardian name", "Guardian phone"],
      rows.map((row, i) => ({ cells: FIELDS.map((key) => row[key] ?? ""), source: `Detected row ${i + 1}`, unclear: row.unclear || !row.name })), true)];
  }
  const text = await toText(ai, { name: `roster.${ext}`, mime: office!, bytes: bytes.buffer }, meta)
    .catch((error: unknown) => {
      if (error instanceof ValidationError) throw new ValidationError("Could not read the file. Export it again or paste its table.");
      throw error;
    });
  return officeTables(text);
}
