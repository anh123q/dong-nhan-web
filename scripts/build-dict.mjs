#!/usr/bin/env node
/**
 * build-dict.mjs — dựng lại từ điển convert Trung -> Việt (kiểu VietPhrase).
 *
 * Nguồn dữ liệu: dataset Hugging Face "raikiri1498/vietpharse"
 *   https://huggingface.co/datasets/raikiri1498/vietpharse
 * gồm 3 file: phienam.txt (phiên âm Hán Việt từng chữ),
 * vietpharse.txt (cụm từ), pronouns.txt (đại từ / tên riêng, ghi đè).
 * Cảm ơn tác giả dataset đã chia sẻ dữ liệu.
 *
 * Cách chạy:  node scripts/build-dict.mjs
 * Kết quả:    data/vietphrase-dict.txt.gz  (mỗi dòng "key=value", nghĩa đầu tiên)
 *
 * Quy tắc gộp/lọc (giữ đúng bản đã đo hiệu năng):
 * - Thứ tự nạp phienam -> vietpharse -> pronouns, file sau ghi đè file trước.
 * - Bỏ dòng không có "=", value rỗng, key dài > 12 ký tự, key không chứa
 *   ký tự CJK, key chứa một trong các ký tự <>&;*{}[]()
 * - Value chỉ lấy phần trước dấu "/" đầu tiên (nghĩa đầu tiên).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const BASE =
  "https://huggingface.co/datasets/raikiri1498/vietpharse/resolve/main";
const FILES = ["phienam.txt", "vietpharse.txt", "pronouns.txt"];
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const BAD_KEY_CHARS = /[<>&;*{}[\]()]/;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "data", "vietphrase-dict.txt.gz");

// Chạy tự động ở prebuild (Vercel clone mới chưa có file từ điển).
// Đã có file rồi thì bỏ qua cho nhanh; muốn dựng lại: thêm --force.
if (existsSync(outPath) && !process.argv.includes("--force")) {
  console.log(`Từ điển đã có sẵn, bỏ qua dựng lại: ${outPath}`);
  process.exit(0);
}

const dict = new Map();

for (const file of FILES) {
  const url = `${BASE}/${file}`;
  console.log(`Tải ${url} ...`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Tải ${file} thất bại: HTTP ${res.status}`);
  }
  const text = await res.text();
  let kept = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    value = value.split("/")[0].trim();
    if (!value) continue;
    if (key.length > 12) continue;
    if (!CJK.test(key)) continue;
    if (BAD_KEY_CHARS.test(key)) continue;
    dict.set(key, value);
    kept++;
  }
  console.log(`  ${file}: giữ ${kept} dòng, tổng hiện tại ${dict.size} mục`);
}

const body = [...dict.entries()].map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
const gz = gzipSync(Buffer.from(body, "utf-8"), { level: 9 });
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, gz);

console.log(
  `Xong: ${dict.size} mục, text ${(Buffer.byteLength(body) / 1024 / 1024).toFixed(1)}MB, ` +
    `gz ${(gz.length / 1024 / 1024).toFixed(1)}MB -> ${outPath}`
);
