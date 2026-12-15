import sharp, { type Metadata } from "sharp";
import { extractText, getDocumentProxy } from "unpdf";
import type { Media } from "./service.ts";

const PASSTHROUGH = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_DIM = 2048;
const IMAGE_INPUT = { animated: false, limitInputPixels: 16_000_000 };
const MAX_PDF_PAGES = 100;
const MAX_PDF_TEXT = 1_000_000;
sharp.cache({ memory: 16, files: 0, items: 25 });
sharp.concurrency(1);

export const media: Media = {
  /** Returns an image whose base64 fits maxBase64Bytes, resizing/re-encoding as needed. */
  async fitImage(bytes, mimetype, maxBase64Bytes) {
    const b64len = (n: number) => Math.ceil(n / 3) * 4;
    let meta: Metadata;
    try {
      meta = await sharp(bytes, IMAGE_INPUT).metadata();
    } catch {
      return null;
    }
    const big = Math.max(meta.width ?? 0, meta.height ?? 0);
    if ((meta.pages ?? 1) === 1 && PASSTHROUGH.has(mimetype) && b64len(bytes.length) <= maxBase64Bytes && big <= MAX_DIM) {
      return { data: bytes, mimeType: mimetype };
    }
    for (const [dim, quality] of [[MAX_DIM, 85], [1600, 80], [1200, 75], [800, 70], [512, 60]] as const) {
      const out = await sharp(bytes, IMAGE_INPUT)
        .rotate()
        .resize({ width: dim, height: dim, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer();
      if (b64len(out.length) <= maxBase64Bytes) return { data: out, mimeType: "image/jpeg" };
    }
    return null;
  },

  async pdfText(bytes) {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const pages = pdf.numPages;
      let text = "";
      for (let page = 1; page <= Math.min(pages, MAX_PDF_PAGES); page++) {
        const part = await extractText(pdf, { pages: [page], mergePages: true });
        text += (page === 1 ? "" : "\n") + part.text.slice(0, MAX_PDF_TEXT + 1 - text.length);
        if (text.length > MAX_PDF_TEXT) {
          return { pages, text: text.slice(0, MAX_PDF_TEXT) + "\n[PDF preview stopped at the text limit.]" };
        }
      }
      if (pages > MAX_PDF_PAGES) text += `\n[PDF preview limited to the first ${MAX_PDF_PAGES} pages.]`;
      return { pages, text };
    } finally {
      await pdf.loadingTask.destroy();
    }
  },
};
