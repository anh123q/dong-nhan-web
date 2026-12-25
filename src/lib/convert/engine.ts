/**
 * engine.ts — convert Trung -> Việt kiểu VietPhrase (CHỈ chạy phía server).
 *
 * Từ điển data/vietphrase-dict.txt.gz (~1,45 triệu mục, nguồn dataset
 * Hugging Face raikiri1498/vietpharse — xem scripts/build-dict.mjs)
 * được nạp 1 lần cho mỗi process (lazy singleton).
 *
 * Thuật toán: longest-match trên Map. Names riêng của truyện cạnh tranh
 * theo độ dài với từ điển, dài hơn thắng, bằng nhau thì Names thắng.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseChineseNumber } from "./scan";

interface DictState {
  dict: Map<string, string>;
  maxKeyLen: number;
  loadMs: number;
}

let state: DictState | null = null;

function loadDict(): DictState {
  if (state) return state;
  const started = Date.now();
  const path = join(process.cwd(), "data", "vietphrase-dict.txt.gz");
  const text = gunzipSync(readFileSync(path)).toString("utf-8");
  const dict = new Map<string, string>();
  let maxKeyLen = 0;
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1).trim();
    if (!value) continue;
    dict.set(key, value);
    if (key.length > maxKeyLen) maxKeyLen = key.length;
  }
  state = { dict, maxKeyLen, loadMs: Date.now() - started };
  return state;
}

export function getDictStats(): { entries: number; loadMs: number } {
  const s = loadDict();
  return { entries: s.dict.size, loadMs: s.loadMs };
}

/* ------------------------------------------------------------------ */

const PUNCT: Record<string, string> = {
  "，": ",", "。": ".", "：": ":", "？": "?", "！": "!", "；": ";",
  "、": ",", "（": "(", "）": ")", "《": "«", "》": "»",
  "“": '"', "”": '"', "‘": "'", "’": "'", "·": "·",
  "…": "...", "—": "—", "～": "~", "％": "%",
};

function isAsciiWordChar(ch: string): boolean {
  return /[A-Za-z0-9]/.test(ch);
}

function convertParagraph(
  paragraph: string,
  dict: Map<string, string>,
  maxKeyLen: number,
  names: Map<string, string>,
  namesMaxLen: number
): string {
  const tokens: string[] = [];
  let i = 0;
  const n = paragraph.length;
  while (i < n) {
    const ch = paragraph[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch in PUNCT) {
      tokens.push(PUNCT[ch]);
      i++;
      continue;
    }
    if (isAsciiWordChar(ch)) {
      let j = i + 1;
      while (j < n && isAsciiWordChar(paragraph[j])) j++;
      tokens.push(paragraph.slice(i, j));
      i = j;
      continue;
    }
    // Longest-match: Names riêng vs từ điển.
    let bestLen = 0;
    let bestValue: string | null = null;
    const dictLimit = Math.min(maxKeyLen, n - i);
    for (let len = dictLimit; len >= 1; len--) {
      const value = dict.get(paragraph.slice(i, i + len));
      if (value !== undefined) {
        bestLen = len;
        bestValue = value;
        break;
      }
    }
    const namesLimit = Math.min(namesMaxLen, n - i);
    for (let len = namesLimit; len >= 1; len--) {
      if (len < bestLen) break; // ngắn hơn từ điển thì không thắng
      const value = names.get(paragraph.slice(i, i + len));
      if (value !== undefined) {
        // Dài hơn thắng; bằng nhau Names thắng (ghi đè).
        bestLen = len;
        bestValue = value;
        break;
      }
    }
    if (bestValue !== null) {
      tokens.push(bestValue);
      i += bestLen;
    } else {
      // Ký tự không có trong từ điển: giữ nguyên.
      tokens.push(ch);
      i++;
    }
  }

  let out = tokens.join(" ");
  // Bỏ khoảng trắng thừa bên trong cặp ngoặc kép.
  out = out.replace(/"([^"]*)"/g, (_m, inner: string) => `"${inner.trim()}"`);
  // Dọn khoảng trắng quanh dấu câu.
  out = out
    .replace(/\s+([,.:?!;%»)\]}])/g, "$1")
    .replace(/([«(\[{])\s+/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  // Viết hoa đầu đoạn và sau . ? !
  out = out.replace(
    /(^|[.!?]\s+)([a-zà-ỹ])/g,
    (_m, prefix: string, letter: string) => prefix + letter.toUpperCase()
  );
  return out;
}

export function convertText(
  text: string,
  customNames?: Record<string, string>
): string {
  const { dict, maxKeyLen } = loadDict();
  const names = new Map<string, string>();
  let namesMaxLen = 0;
  if (customNames) {
    for (const [k, v] of Object.entries(customNames)) {
      const key = k.trim();
      const value = v.trim();
      if (!key || !value) continue;
      names.set(key, value);
      if (key.length > namesMaxLen) namesMaxLen = key.length;
    }
  }
  return text
    .split(/\n\s*\n/)
    .map((p) => convertParagraph(p.replace(/\n/g, " "), dict, maxKeyLen, names, namesMaxLen))
    .filter((p) => p.length > 0)
    .join("\n\n");
}

/** "第十二章 风起" -> "Chương 12: Phong khởi". */
export function convertTitle(
  rawTitle: string,
  customNames?: Record<string, string>
): string {
  const title = rawTitle.trim();
  const cn = title.match(
    /^第\s*([0-9零〇一二两三四五六七八九十百千万亿]+)\s*[章节回]\s*[:：、.．\-—]?\s*(.*)$/
  );
  if (cn) {
    const number = parseChineseNumber(cn[1]);
    const rest = cn[2].trim();
    const convertedRest = rest ? convertText(rest, customNames) : "";
    if (!Number.isNaN(number)) {
      return convertedRest
        ? `Chương ${number}: ${convertedRest}`
        : `Chương ${number}`;
    }
  }
  const en = title.match(
    /^(?:Chapter|Chương)\s+(\d+)\s*[:：.．\-—]?\s*(.*)$/i
  );
  if (en) {
    const rest = en[2].trim();
    const convertedRest = rest ? convertText(rest, customNames) : "";
    return convertedRest
      ? `Chương ${en[1]}: ${convertedRest}`
      : `Chương ${en[1]}`;
  }
  return convertText(title, customNames);
}
