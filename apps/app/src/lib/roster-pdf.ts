import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.mjs?url";
import { ApiProblem } from "./api";

GlobalWorkerOptions.workerSrc = workerUrl;

export async function* rosterPages(file: File) {
  const loading = getDocument({ data: await file.arrayBuffer(), useWasm: false, useSystemFonts: true });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages > 8) throw new ApiProblem("Split the PDF into files of up to eight pages.", 400, "pdf_pages");
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index);
      const size = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 2_048 / Math.max(size.width, size.height) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport }).promise;
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
      page.cleanup();
      canvas.width = canvas.height = 0;
      if (!blob) throw new ApiProblem(`Could not render page ${index} of the PDF.`, 400, "pdf_page");
      yield { page: index, file: new File([blob], `page-${index}.jpg`, { type: "image/jpeg" }) };
    }
  } catch (error) {
    if (error instanceof ApiProblem) throw error;
    throw new ApiProblem("Could not open this PDF. Use an unlocked copy or try a photo of the roster.", 400, "pdf_unreadable");
  } finally {
    await loading.destroy().catch(() => undefined);
  }
}
