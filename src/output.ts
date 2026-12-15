export const MAX_TEXT_OUT = 100_000;

/** Offset is a UTF-16 index into the same result. Keep the continuation inside the cap. */
export function pageText(text: string, offset = 0): string {
  if (offset > 0 && offset >= text.length) return "No more text. The result may have changed.";
  if (text.length - offset <= MAX_TEXT_OUT) return text.slice(offset);
  const end = offset + MAX_TEXT_OUT - 160;
  const newline = text.lastIndexOf("\n", end - 1);
  let next = newline > end - 4_000 ? newline + 1 : end;
  if (/[\uD800-\uDBFF]/.test(text[next - 1]!)) next--;
  return text.slice(offset, next) + `\n\n[More text: repeat the same tool and arguments with offset=${next}.]`;
}
