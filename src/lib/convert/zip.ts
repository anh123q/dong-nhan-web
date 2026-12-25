/**
 * zip.ts — giải nén .zip chứa các file .txt chương (client-safe, không
 * dùng Node API, không thêm thư viện).
 *
 * Chỉ hỗ trợ đúng nhu cầu nhập truyện:
 * - Compression method 0 (stored) và 8 (deflate, qua DecompressionStream).
 * - Tên file UTF-8 (cờ bit 11) hoặc GB18030 (zip nén trên Windows Trung
 *   Quốc thường ghi tên file bằng GBK, không có cờ UTF-8).
 * - Bỏ qua thư mục, __MACOSX/, file ẩn và file không phải .txt.
 * Không hỗ trợ: zip64, zip có mật khẩu, zip nhiều đĩa (multi-disk),
 * method nén khác (bzip2, LZMA...). Gặp các trường hợp này sẽ báo lỗi
 * tiếng Việt rõ ràng để anh nén lại bằng zip thường.
 */

export interface ZipTxtEntry {
  name: string;
  bytes: ArrayBuffer;
}

export interface UnzipResult {
  entries: ZipTxtEntry[];
  /** Số mục bị bỏ qua (thư mục, file ẩn, __MACOSX, không phải .txt). */
  skipped: number;
  /** Tổng số mục trong zip. */
  totalEntries: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function decodeFileName(nameBytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    } catch {
      return new TextDecoder("gb18030").decode(nameBytes);
    }
  }
  // Không có cờ UTF-8: thử UTF-8 trước (nhiều tool vẫn ghi UTF-8 mà quên
  // bật cờ), lỗi hoặc ra ký tự thay thế � thì coi là GB18030.
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    if (!decoded.includes("�")) return decoded;
  } catch {
    // rơi xuống GB18030
  }
  return new TextDecoder("gb18030").decode(nameBytes);
}

async function inflateRaw(data: Uint8Array): Promise<ArrayBuffer> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(stream).arrayBuffer();
}

export async function unzipTxtEntries(
  bytes: ArrayBuffer
): Promise<UnzipResult> {
  const view = new DataView(bytes);
  const all = new Uint8Array(bytes);

  // --- Tìm End Of Central Directory (quét ngược từ cuối file) ---
  const minEocd = 22;
  if (bytes.byteLength < minEocd) {
    throw new Error("File này không phải file .zip hợp lệ (quá nhỏ).");
  }
  const searchStart = Math.max(0, bytes.byteLength - (minEocd + 0xffff));
  let eocd = -1;
  for (let i = bytes.byteLength - minEocd; i >= searchStart; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + minEocd + commentLen === bytes.byteLength) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd === -1) {
    throw new Error(
      "File này không phải file .zip hợp lệ (không tìm thấy mục lục zip). Anh kiểm tra lại file nhé."
    );
  }

  const diskNumber = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error(
      "File zip này dùng định dạng zip64, web chưa hỗ trợ. Anh nén lại bằng zip thường (file dưới 4GB, dưới 65535 file) rồi thử lại nhé."
    );
  }
  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new Error(
      "File zip này là zip nhiều đĩa (multi-disk), web chưa hỗ trợ. Anh nén lại thành 1 file zip duy nhất nhé."
    );
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error("File .zip bị hỏng (mục lục vượt quá kích thước file).");
  }

  // --- Đọc central directory ---
  const entries: ZipTxtEntry[] = [];
  let skipped = 0;
  let pos = cdOffset;

  for (let n = 0; n < totalEntries; n++) {
    if (pos + 46 > bytes.byteLength || view.getUint32(pos, true) !== SIG_CENTRAL) {
      throw new Error("File .zip bị hỏng (mục lục không đọc được).");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const nameBytes = all.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeFileName(nameBytes, (flags & 0x800) !== 0);
    pos += 46 + nameLen + extraLen + commentLen;

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new Error(
        "File zip này dùng định dạng zip64, web chưa hỗ trợ. Anh nén lại bằng zip thường rồi thử lại nhé."
      );
    }
    if (flags & 0x1) {
      throw new Error(
        `File "${name}" trong zip có mật khẩu, web không giải nén được. Anh bỏ mật khẩu zip rồi thử lại nhé.`
      );
    }

    const baseName = name.split("/").pop() ?? name;
    const isDir = name.endsWith("/");
    const isMacJunk = name.startsWith("__MACOSX/") || name.includes("/__MACOSX/");
    const isHidden = baseName.startsWith(".");
    const isTxt = /\.txt$/i.test(baseName);
    if (isDir || isMacJunk || isHidden || !isTxt) {
      skipped++;
      continue;
    }

    if (method !== 0 && method !== 8) {
      throw new Error(
        `File "${name}" trong zip dùng cách nén số ${method}, web chỉ hỗ trợ nén thường (stored/deflate). Anh nén lại bằng zip thường nhé.`
      );
    }

    // --- Đọc local header để tìm vị trí dữ liệu thật ---
    if (
      localOffset + 30 > bytes.byteLength ||
      view.getUint32(localOffset, true) !== SIG_LOCAL
    ) {
      throw new Error(`File .zip bị hỏng (không đọc được "${name}").`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`File .zip bị hỏng (dữ liệu "${name}" bị cắt cụt).`);
    }
    const compressed = all.subarray(dataStart, dataEnd);

    let data: ArrayBuffer;
    if (method === 0) {
      data = compressed.slice().buffer as ArrayBuffer;
    } else {
      try {
        data = await inflateRaw(compressed);
      } catch {
        throw new Error(
          `Không giải nén được "${name}" trong zip (dữ liệu nén bị hỏng).`
        );
      }
    }
    if (data.byteLength !== uncompressedSize) {
      throw new Error(
        `File "${name}" giải nén ra không khớp kích thước gốc, zip có thể đã hỏng.`
      );
    }
    entries.push({ name, bytes: data });
  }

  return { entries, skipped, totalEntries };
}
