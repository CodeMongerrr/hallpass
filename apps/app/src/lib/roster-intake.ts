import type { RosterTable } from "../../worker/api/types";
import { ApiProblem, api } from "./api";

export const rosterFormats = ".csv,.tsv,.xlsx,.xls,.ods,.docx,.pdf,.jpg,.jpeg,.png,.webp";
const MAX_FILE = 4 * 1024 * 1024;

export async function readRosterSource(classId: string, input: File | string, onProgress: (text: string) => void): Promise<RosterTable[]> {
  const path = `/api/classes/${encodeURIComponent(classId)}/roster/source`;
  if (typeof input === "string") return api(path, { method: "POST", body: { text: input } });
  if (input.size === 0 || input.size > MAX_FILE) throw new ApiProblem("Choose a file between 1 byte and 4 MB.", 400, "file_size");
  const upload = (file: File) => {
    const body = new FormData();
    body.set("file", file);
    return api<RosterTable[]>(path, { method: "POST", body });
  };
  if (!input.name.toLowerCase().endsWith(".pdf")) return upload(input);
  const { rosterPages } = await import("./roster-pdf");
  let roster: RosterTable | undefined;
  for await (const page of rosterPages(input)) {
    onProgress(`Reading page ${page.page}…`);
    let scanned: RosterTable;
    try {
      const [table] = await upload(page.file);
      if (!table) throw new ApiProblem("This page has no detected rows.", 400, "pdf_page_empty");
      scanned = table;
    } catch (error) {
      if (error instanceof ApiProblem) {
        if (error.status >= 500 || error.status === 429 || error.status === 403) throw error;
        throw new ApiProblem(`Page ${page.page} could not be read. Try a clearer copy or paste the roster table.`, error.status, error.code, error.correlationId);
      }
      throw error;
    }
    roster ??= { ...scanned, label: "PDF roster", rows: [] };
    roster.rows.push(...scanned.rows.map((row, i) => ({ ...row, source: `Page ${page.page}, row ${i + 1}` })));
    if (roster.rows.length > 500) throw new ApiProblem("Split the PDF into files with up to 500 students.", 400, "pdf_rows");
  }
  if (!roster) throw new ApiProblem("There are no student rows in this PDF.", 400, "pdf_empty");
  return [roster];
}
