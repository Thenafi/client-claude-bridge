import sharp, { type Metadata } from "sharp";
import { extractText, getDocumentProxy } from "unpdf";
import type { Media } from "./service.ts";

const PASSTHROUGH = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_DIM = 2048;

export const media: Media = {
  /** Returns an image whose base64 fits maxBase64Bytes, resizing/re-encoding as needed. */
  async fitImage(bytes, mimetype, maxBase64Bytes) {
    const b64len = (n: number) => Math.ceil(n / 3) * 4;
    let meta: Metadata;
    try {
      meta = await sharp(bytes).metadata();
    } catch {
      return null;
    }
    const big = Math.max(meta.width ?? 0, meta.height ?? 0);
    if (PASSTHROUGH.has(mimetype) && b64len(bytes.length) <= maxBase64Bytes && big <= MAX_DIM) {
      return { data: bytes, mimeType: mimetype };
    }
    for (const [dim, quality] of [[MAX_DIM, 85], [1600, 80], [1200, 75], [800, 70], [512, 60]] as const) {
      const out = await sharp(bytes, { animated: false })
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
    const { totalPages, text } = await extractText(pdf, { mergePages: true });
    return { pages: totalPages, text };
  },
};
