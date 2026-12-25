// Test scan trên 1 file txt full bộ HOẶC 1 file zip nhiều chương lẻ,
// chạy local trước khi deploy.
// Cách dùng: node scripts/test-convert-file.mjs <file.txt|file.zip>
// In ra: nguồn nhập, encoding, tên truyện/tác giả, số chương, chương
// thiếu/trùng, tiêu đề 5 chương đầu + chương cuối (chỉ tiêu đề + số ký
// tự, không in nội dung chương).
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  decodeTxtBytes,
  scanBook,
  scanChapterFiles,
} from "../src/lib/convert/scan.ts";
import { unzipTxtEntries } from "../src/lib/convert/zip.ts";

const file = process.argv[2];
if (!file) {
  console.error(
    "Thiếu đường dẫn file. Ví dụ: node scripts/test-convert-file.mjs truyen.txt (hoặc truyen.zip)"
  );
  process.exit(1);
}

const bytes = readFileSync(file);
const arrayBuffer = bytes.buffer.slice(
  bytes.byteOffset,
  bytes.byteOffset + bytes.byteLength
);

let scan;
let encoding;
let sourceInfo;
if (/\.zip$/i.test(file)) {
  const { entries, skipped, totalEntries } = await unzipTxtEntries(arrayBuffer);
  scan = scanChapterFiles(entries, basename(file));
  encoding = scan.encoding ?? "?";
  sourceInfo = `zip: ${entries.length} file .txt chương / ${totalEntries} mục trong zip (bỏ qua ${skipped} mục không phải .txt/thư mục/file ẩn)`;
} else {
  const decoded = decodeTxtBytes(arrayBuffer);
  scan = scanBook(decoded.text, basename(file));
  encoding = decoded.encoding;
  sourceInfo = "1 file .txt full bộ";
}

console.log(`File: ${basename(file)} (${(bytes.length / 1024 / 1024).toFixed(2)} MB)`);
console.log(`Nguồn nhập: ${sourceInfo}`);
console.log(`Encoding nhận diện: ${encoding}`);
console.log(
  `Tên truyện: ${scan.title}${scan.author ? ` — tác giả: ${scan.author}` : ""}`
);
console.log(
  `Số chương tách được: ${scan.chapters.length} | Tổng ký tự nội dung: ${scan.totalChars.toLocaleString("vi-VN")}`
);
if (scan.chapters.length > 0) {
  const numbers = scan.chapters.map((c) => c.number);
  console.log(
    `Dãy số chương: ${Math.min(...numbers)}-${Math.max(...numbers)}`
  );
}
console.log(`Preamble trước chương 1: ${scan.warnings.preambleChars} ký tự`);
if (scan.warnings.noHeadings)
  console.log(
    "CẢNH BÁO: không tìm thấy số chương (tiêu đề lẫn tên file), đã đánh số theo thứ tự file."
  );
if (scan.warnings.missing.length)
  console.log(
    `Chương thiếu (${scan.warnings.missing.length}): ${scan.warnings.missing.slice(0, 50).join(", ")}${scan.warnings.missing.length > 50 ? "…" : ""}`
  );
else console.log("Chương thiếu: không");
if (scan.warnings.duplicates.length)
  console.log(`Chương trùng số: ${scan.warnings.duplicates.join(", ")}`);
else console.log("Chương trùng số: không");

console.log("\nTiêu đề gốc 5 chương đầu + chương cuối:");
for (const c of scan.chapters.length > 5
  ? [...scan.chapters.slice(0, 5), scan.chapters[scan.chapters.length - 1]]
  : scan.chapters)
  console.log(`  [${c.number}] ${c.rawTitle} (${c.content.length} ký tự)`);

const picks = [0, Math.floor(scan.chapters.length / 2), scan.chapters.length - 1];
for (const i of [...new Set(picks)]) {
  const c = scan.chapters[i];
  if (c) console.log(`Mẫu chương ${c.number}: "${c.rawTitle}" — ${c.content.length} ký tự`);
}
console.log("\nScan xong. Mẫu convert lấy qua API local /api/convert khi cần.");
