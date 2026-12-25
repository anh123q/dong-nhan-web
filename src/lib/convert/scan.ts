/**
 * scan.ts — quét file .txt truyện (client-safe, không dùng Node API).
 *
 * Việc của module này:
 * - decodeTxtBytes: nhận diện encoding (BOM UTF-8/UTF-16, thử UTF-8,
 *   lỗi thì fallback GB18030 — encoding phổ biến của txt truyện Trung).
 * - parseChineseNumber: "第一百二十三章" -> 123.
 * - scanBook: tách chương, nhận tên truyện/tác giả, lọc dòng quảng cáo,
 *   báo chương thiếu/trùng và phần mở đầu (preamble) trước chương 1.
 */

export interface ScannedChapter {
  number: number;
  rawTitle: string;
  content: string;
}

export interface ScanWarnings {
  missing: number[];
  duplicates: number[];
  preambleChars: number;
  /** true khi không tìm thấy tiêu đề chương nào, cả file thành 1 chương. */
  noHeadings: boolean;
}

export interface ScanResult {
  title: string;
  author?: string;
  chapters: ScannedChapter[];
  warnings: ScanWarnings;
  totalChars: number;
  /** Encoding nhận diện được (scanChapterFiles tự điền; scanBook để UI tự lấy từ decodeTxtBytes). */
  encoding?: string;
}

/* ------------------------------------------------------------------ */
/* Decode                                                              */
/* ------------------------------------------------------------------ */

export function decodeTxtBytes(bytes: ArrayBuffer): {
  text: string;
  encoding: string;
} {
  const view = new Uint8Array(bytes);
  // BOM UTF-8
  if (view.length >= 3 && view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) {
    return { text: new TextDecoder("utf-8").decode(bytes), encoding: "UTF-8 (BOM)" };
  }
  // BOM UTF-16LE / BE
  if (view.length >= 2 && view[0] === 0xff && view[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes), encoding: "UTF-16LE" };
  }
  if (view.length >= 2 && view[0] === 0xfe && view[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes), encoding: "UTF-16BE" };
  }
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      encoding: "UTF-8",
    };
  } catch {
    return { text: new TextDecoder("gb18030").decode(bytes), encoding: "GB18030" };
  }
}

/* ------------------------------------------------------------------ */
/* Số Hán -> số Ả Rập                                                  */
/* ------------------------------------------------------------------ */

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_UNITS: Record<string, number> = {
  十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000,
};

/** "一百二十三" -> 123, "十" -> 10, "一千零一" -> 1001. Không parse được -> NaN. */
export function parseChineseNumber(s: string): number {
  const t = s.trim();
  if (!t) return NaN;
  if (/^\d+$/.test(t)) return parseInt(t, 10);

  let result = 0; // phần đã chốt ở hàng vạn/ức
  let section = 0; // phần đang tích trong hàng nghìn trở xuống
  let pending = -1; // chữ số đang chờ đơn vị
  for (const ch of t) {
    if (ch in CN_DIGITS) {
      pending = CN_DIGITS[ch];
    } else if (ch === "十" || ch === "百" || ch === "千") {
      const unit = CN_UNITS[ch];
      section += (pending < 0 ? 1 : pending) * unit;
      pending = -1;
    } else if (ch === "万" || ch === "亿") {
      const unit = CN_UNITS[ch];
      if (pending >= 0) section += pending;
      result += (section === 0 ? 1 : section) * unit;
      section = 0;
      pending = -1;
    } else {
      return NaN;
    }
  }
  if (pending >= 0) section += pending;
  return result + section;
}

/* ------------------------------------------------------------------ */
/* Nhận diện tiêu đề chương + dòng rác                                 */
/* ------------------------------------------------------------------ */

// 第X章 / 第X节 / 第X回, X là số Ả Rập (kể cả fullwidth) hoặc số Hán.
const CN_HEADING =
  /^[\s　]{0,4}第\s*([0-9０-９零〇一二两三四五六七八九十百千万亿]+)\s*[章节回]\s*[:：、.．\-—]?\s*(.*)$/;
const EN_HEADING =
  /^[\s　]{0,4}(?:Chapter|Chương|CHƯƠNG)\s+(\d+)\s*[:：.．\-—]?\s*(.*)$/i;

// Dòng quảng cáo / watermark của web nguồn — chỉ xóa khi cả dòng chứa dấu hiệu.
const AD_MARKERS = [
  "http://", "https://", "www.", ".com", ".net", ".org", ".cc",
  "最新章节", "请收藏", "手机用户", "一秒记住", "记住本站", "天才一秒",
  "笔趣阁", "顶点小说", "请记住", "加入书签", "章节目录", "返回目录",
  "手机阅读", "无弹窗", "最新章节列表",
];

function isAdLine(line: string): boolean {
  const lower = line.toLowerCase();
  return AD_MARKERS.some((m) => lower.includes(m));
}

function normalizeDigits(s: string): string {
  return s.replace(/[０-９]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xff10 + 0x30)
  );
}

interface HeadingHit {
  number: number;
  rest: string;
}

function matchHeading(line: string): HeadingHit | null {
  // Tiêu đề chương thật thường ngắn; dòng dài là văn xuôi nhắc tới "第X章".
  if (line.length > 80) return null;
  const cn = line.match(CN_HEADING);
  if (cn) {
    const number = parseChineseNumber(normalizeDigits(cn[1]));
    if (!Number.isNaN(number) && number > 0) {
      return { number, rest: cn[2].trim() };
    }
    return null;
  }
  const en = line.match(EN_HEADING);
  if (en) {
    const number = parseInt(en[1], 10);
    if (number > 0) return { number, rest: en[2].trim() };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Tên truyện / tác giả                                                */
/* ------------------------------------------------------------------ */

function guessTitleAuthor(
  lines: string[],
  fileName: string
): { title: string; author?: string } {
  let title = "";
  let author: string | undefined;
  // Chỉ xét phần trước tiêu đề chương đầu tiên: file bắt đầu thẳng bằng
  // "第1章 ..." thì dòng nội dung đầu tiên không phải tên truyện
  // (lỗi thật gặp 25/12: file chương 1 bị nhận tên truyện là "夜晚！").
  const head: string[] = [];
  for (const raw of lines.slice(0, 30)) {
    if (matchHeading(raw.trim())) break;
    head.push(raw);
  }
  for (const raw of head) {
    const line = raw.trim();
    if (!line) continue;
    const titleMatch = line.match(/^(?:书名|小说名|作品名)[:：]\s*(.+)$/);
    if (titleMatch && !title) title = titleMatch[1].trim();
    const authorMatch = line.match(/^(?:作者|作\s*者)[:：]\s*(.+)$/);
    if (authorMatch && !author) author = authorMatch[1].trim();
    const bookMark = line.match(/^《(.{1,40})》$/);
    if (bookMark && !title) title = bookMark[1].trim();
  }
  if (!title) {
    for (const raw of head) {
      const line = raw.trim();
      if (!line || isAdLine(line) || matchHeading(line)) continue;
      if (/^(?:作者|作\s*者)[:：]/.test(line)) continue;
      if (line.length <= 40) {
        title = line.replace(/^《|》$/g, "");
        break;
      }
      break; // dòng đầu đã là văn xuôi dài -> dùng tên file
    }
  }
  if (!title) {
    title = fileName.replace(/\.txt$/i, "").trim() || "Truyện chưa đặt tên";
  }
  return { title, author };
}

/* ------------------------------------------------------------------ */
/* scanBook                                                            */
/* ------------------------------------------------------------------ */

function cleanParagraphs(lines: string[]): string {
  // Mỗi dòng không trống = 1 đoạn (format txt truyện Trung phổ biến nhất).
  return lines
    .map((l) => l.replace(/^[\s　]+/, "").trim())
    .filter((l) => l.length > 0 && !isAdLine(l))
    .join("\n\n");
}

export function scanBook(text: string, fileName: string): ScanResult {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/^﻿/, "");
  const lines = normalized.split("\n");
  const { title, author } = guessTitleAuthor(lines, fileName);

  interface RawChapter extends ScannedChapter {
    order: number;
  }
  const rawChapters: RawChapter[] = [];
  const preambleLines: string[] = [];
  let current: { number: number; rawTitle: string; lines: string[] } | null =
    null;

  for (const line of lines) {
    const hit = matchHeading(line);
    if (hit) {
      if (current) {
        rawChapters.push({
          number: current.number,
          rawTitle: current.rawTitle,
          content: cleanParagraphs(current.lines),
          order: rawChapters.length,
        });
      }
      current = { number: hit.number, rawTitle: line.trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (current) {
    rawChapters.push({
      number: current.number,
      rawTitle: current.rawTitle,
      content: cleanParagraphs(current.lines),
      order: rawChapters.length,
    });
  }

  // Preamble không tính dòng tên truyện/tác giả ở đầu file.
  const preamble = cleanParagraphs(
    preambleLines.filter((l) => {
      const t = l.trim();
      return (
        t !== title &&
        t !== `《${title}》` &&
        !/^(?:书名|小说名|作品名|作者|作\s*者)[:：]/.test(t)
      );
    })
  );

  if (rawChapters.length === 0) {
    const content = cleanParagraphs(lines);
    return {
      title,
      author,
      chapters: [{ number: 1, rawTitle: title, content }],
      warnings: {
        missing: [],
        duplicates: [],
        preambleChars: 0,
        noHeadings: true,
      },
      totalChars: content.length,
    };
  }

  // Nhiều file có mục lục ở đầu: tiêu đề chương lặp lại với nội dung gần
  // như trống. Nếu cùng số chương mà bản sau dài hơn hẳn, bỏ bản mục lục.
  const byNumber = new Map<number, RawChapter[]>();
  for (const ch of rawChapters) {
    const list = byNumber.get(ch.number) ?? [];
    list.push(ch);
    byNumber.set(ch.number, list);
  }
  const chapters = rawChapters.filter((ch) => {
    const siblings = byNumber.get(ch.number) ?? [];
    if (siblings.length < 2) return true;
    const longest = Math.max(...siblings.map((s) => s.content.length));
    // Chỉ bỏ khi bản này gần như trống còn bản kia có nội dung thật.
    return !(ch.content.length < 50 && longest >= 200);
  });

  const { missing, duplicates } = chapterNumberWarnings(
    chapters.map((c) => c.number)
  );

  const finalChapters: ScannedChapter[] = chapters.map(
    ({ number, rawTitle, content }) => ({ number, rawTitle, content })
  );

  return {
    title,
    author,
    chapters: finalChapters,
    warnings: {
      missing,
      duplicates,
      preambleChars: preamble.length,
      noHeadings: false,
    },
    totalChars: finalChapters.reduce((sum, c) => sum + c.content.length, 0),
  };
}

/** Chương thiếu / trùng trong dãy số chương (liệt kê tối đa 200 số thiếu). */
function chapterNumberWarnings(numbers: number[]): {
  missing: number[];
  duplicates: number[];
} {
  const seen = new Set<number>();
  const duplicates: number[] = [];
  for (const n of numbers) {
    if (seen.has(n) && !duplicates.includes(n)) duplicates.push(n);
    seen.add(n);
  }
  const missing: number[] = [];
  if (numbers.length > 0) {
    const min = Math.min(...numbers);
    const max = Math.max(...numbers);
    for (let n = min; n <= max && missing.length < 200; n++) {
      if (!seen.has(n)) missing.push(n);
    }
  }
  return { missing, duplicates };
}

/* ------------------------------------------------------------------ */
/* scanChapterFiles — nhiều file .txt, mỗi file 1 chương               */
/* ------------------------------------------------------------------ */

/** Số chương lấy từ tên file: "Chương 001 - 命运", "001 - ...", "第001章...". */
function chapterNumberFromFileName(fileName: string): number | null {
  const base = (fileName.split(/[\\/]/).pop() ?? fileName).replace(
    /\.txt$/i,
    ""
  );
  const cn = base.match(
    /第\s*([0-9０-９零〇一二两三四五六七八九十百千万亿]+)\s*[章节回]/
  );
  if (cn) {
    const n = parseChineseNumber(normalizeDigits(cn[1]));
    if (!Number.isNaN(n) && n > 0) return n;
  }
  const labeled = base.match(/(?:chương|chuong|chapter)\s*0*(\d+)/i);
  if (labeled) return parseInt(labeled[1], 10);
  const leading = base.match(/^\s*0*(\d+)\s*(?:[-._、:：\s]|$)/);
  if (leading) return parseInt(leading[1], 10);
  return null;
}

/** Gợi ý tên truyện từ tên zip/thư mục: bỏ đuôi .zip và khoảng chương "-001-537". */
function cleanTitleHint(hint: string): string {
  return hint
    .replace(/\.zip$/i, "")
    .replace(/[-_\s]*\d+\s*[-~]\s*\d+\s*$/, "")
    .trim();
}

/**
 * Quét bộ truyện dạng nhiều file .txt lẻ, mỗi file là 1 chương
 * (vd thư mục/zip "Chương 001 - 命运.txt" ... "Chương 537 - 深渊.txt").
 * Số chương ưu tiên tiêu đề trong file (第N章), sau mới tới số trong
 * tên file; không có cả hai thì đánh số theo thứ tự tên file.
 */
export function scanChapterFiles(
  files: { name: string; bytes: ArrayBuffer }[],
  bookTitleHint?: string
): ScanResult {
  const encodings = new Set<string>();
  let anyNumbered = false;

  const parsed = files.map((file, fileIndex) => {
    const decoded = decodeTxtBytes(file.bytes);
    encodings.add(decoded.encoding);
    const lines = decoded.text
      .replace(/\r\n?/g, "\n")
      .replace(/^﻿/, "")
      .split("\n");

    // Tiêu đề chương thường ở dòng đầu; chỉ xét 5 dòng không trống đầu tiên
    // để tránh bắt nhầm dòng văn xuôi nhắc tới "第X章" giữa chương.
    let headingIndex = -1;
    let headingNumber: number | null = null;
    let nonEmptySeen = 0;
    for (let i = 0; i < lines.length && nonEmptySeen < 5; i++) {
      if (!lines[i].trim()) continue;
      nonEmptySeen++;
      const hit = matchHeading(lines[i]);
      if (hit) {
        headingIndex = i;
        headingNumber = hit.number;
        break;
      }
    }

    const fileNumber = chapterNumberFromFileName(file.name);
    const number = headingNumber ?? fileNumber;
    if (number !== null) anyNumbered = true;

    const baseName = (file.name.split(/[\\/]/).pop() ?? file.name).replace(
      /\.txt$/i,
      ""
    );
    const rawTitle =
      headingIndex >= 0 ? lines[headingIndex].trim() : baseName;
    const contentLines =
      headingIndex >= 0
        ? lines.filter((_, i) => i !== headingIndex)
        : lines;

    return {
      number, // có thể null, điền sau theo thứ tự tên file
      rawTitle,
      content: cleanParagraphs(contentLines),
      fileName: file.name,
      fileIndex,
    };
  });

  // File không có số chương ở đâu cả: xếp theo tên file (natural sort)
  // rồi đánh số nối tiếp theo vị trí, để vẫn đọc được đúng thứ tự.
  const byFileName = [...parsed].sort((a, b) =>
    a.fileName.localeCompare(b.fileName, undefined, { numeric: true })
  );
  byFileName.forEach((ch, i) => {
    if (ch.number === null) ch.number = i + 1;
  });

  const chapters: ScannedChapter[] = [...parsed]
    .sort(
      (a, b) =>
        (a.number ?? 0) - (b.number ?? 0) ||
        a.fileName.localeCompare(b.fileName, undefined, { numeric: true })
    )
    .map(({ number, rawTitle, content }) => ({
      number: number ?? 0,
      rawTitle,
      content,
    }));

  const { missing, duplicates } = chapterNumberWarnings(
    chapters.map((c) => c.number)
  );

  let title = bookTitleHint ? cleanTitleHint(bookTitleHint) : "";
  if (!title) {
    // Zip/thư mục thường bọc trong 1 thư mục mang tên truyện.
    const dir = files[0]?.name.split(/[\\/]/)[0];
    if (dir && files[0].name.includes("/") && !/\.txt$/i.test(dir)) {
      title = cleanTitleHint(dir);
    }
  }
  if (!title) title = "Truyện chưa đặt tên";

  return {
    title,
    chapters,
    warnings: {
      missing,
      duplicates,
      preambleChars: 0,
      noHeadings: !anyNumbered,
    },
    totalChars: chapters.reduce((sum, c) => sum + c.content.length, 0),
    encoding: [...encodings].join(" + "),
  };
}

/* ------------------------------------------------------------------ */
/* Names (tên riêng ghi đè từ điển)                                    */
/* ------------------------------------------------------------------ */

/** Parse textarea "中文=Tiếng Việt" mỗi dòng thành record. */
export function parseNamesText(text: string): Record<string, string> {
  const names: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key && value) names[key] = value;
  }
  return names;
}

export function namesToText(names: Record<string, string>): string {
  return Object.entries(names)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}
