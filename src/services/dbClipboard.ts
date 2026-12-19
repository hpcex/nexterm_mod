import type { GridClipboard } from "../utils/dbGrid";
import { backend } from "./backend";

/** Only SQL NULLs and a single empty cell need a second clipboard format. */
export async function writeGridClipboard({ paste, html }: GridClipboard): Promise<void> {
  if (!html) return backend.writeClipboard(paste);
  await navigator.clipboard.write([new ClipboardItem({
    "text/plain": new Blob([paste], { type: "text/plain" }),
    "text/html": new Blob([html], { type: "text/html" }),
  })]);
}

/** The context menu has no paste event. Read both formats from the same item
 * when text alone is ambiguous. A new copy during the read cancels the paste. */
export async function readGridClipboard(): Promise<GridClipboard> {
  const paste = await backend.readClipboard();
  if (paste && !paste.includes("NULL")) return { paste };
  const [item] = await navigator.clipboard.read();
  if (!item) return { paste: "" };
  const read = async (type: string) => item.types.includes(type) ? (await item.getType(type)).text() : "";
  const [text, html] = await Promise.all([read("text/plain"), read("text/html")]);
  if (text.replace(/\r\n/g, "\n") !== paste.replace(/\r\n/g, "\n")) throw new Error("Clipboard changed");
  return { paste: text, html };
}
