"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  decodeTxtBytes,
  namesToText,
  parseNamesText,
  scanBook,
  scanChapterFiles,
  type ScanResult,
} from "@/lib/convert/scan";
import { unzipTxtEntries } from "@/lib/convert/zip";
import {
  deleteBook,
  getAllChapters,
  listBooks,
  saveBook,
  updateChapterConverted,
  type ConvertBook,
} from "@/lib/convert/library";

interface ConvertItem {
  title: string;
  content: string;
}

const BATCH_MAX_CHAPTERS = 10;
const BATCH_MAX_CHARS = 120_000;

class BatchError extends Error {
  index: number;
  constructor(index: number, message: string) {
    super(message);
    this.index = index;
  }
}

/**
 * Convert items[startIndex..] theo batch, ghi kết quả vào `results`.
 * Lỗi ở batch nào thì ném BatchError với index bắt đầu của batch đó,
 * để thử lại đúng batch lỗi chứ không làm lại cả bộ.
 */
async function convertRange(
  items: ConvertItem[],
  names: Record<string, string>,
  signal: AbortSignal,
  startIndex: number,
  results: Array<ConvertItem | undefined>,
  onProgress: (done: number) => void
): Promise<void> {
  let i = startIndex;
  while (i < items.length) {
    const batch: ConvertItem[] = [];
    let chars = 0;
    while (
      i + batch.length < items.length &&
      batch.length < BATCH_MAX_CHAPTERS &&
      (batch.length === 0 ||
        chars + items[i + batch.length].title.length +
          items[i + batch.length].content.length <=
          BATCH_MAX_CHARS)
    ) {
      const item = items[i + batch.length];
      chars += item.title.length + item.content.length;
      batch.push(item);
    }
    let data: { items?: ConvertItem[]; error?: string };
    try {
      const res = await fetch("/api/convert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: batch, names }),
        signal,
      });
      data = (await res.json()) as typeof data;
      if (!res.ok || !data.items || data.items.length !== batch.length) {
        throw new BatchError(
          i,
          data.error ?? `Server trả lỗi ${res.status} khi convert.`
        );
      }
    } catch (err) {
      if (err instanceof BatchError) throw err;
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      throw new BatchError(
        i,
        "Không gọi được server convert. Kiểm tra mạng rồi thử lại batch này."
      );
    }
    data.items.forEach((converted, k) => {
      results[i + k] = converted;
    });
    i += batch.length;
    onProgress(i);
  }
}

type Phase = "idle" | "converting" | "error" | "cancelled";

/**
 * Duyệt đệ quy 1 entry kéo-thả (file hoặc thư mục) qua
 * webkitGetAsEntry, gom mọi File vào `out`. readEntries của Chrome
 * trả tối đa 100 mục mỗi lần gọi nên phải gọi lặp tới khi rỗng.
 */
async function collectEntryFiles(
  entry: FileSystemEntry,
  out: File[]
): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject)
    );
    out.push(file);
    return;
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
        reader.readEntries(resolve, reject)
      );
      if (batch.length === 0) break;
      for (const child of batch) await collectEntryFiles(child, out);
    }
  }
}

export default function ConvertPage() {
  const router = useRouter();
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [fileName, setFileName] = useState("");
  const [sourceInfo, setSourceInfo] = useState("");
  const [skippedCount, setSkippedCount] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [encoding, setEncoding] = useState("");
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [namesText, setNamesText] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [fileError, setFileError] = useState("");

  const [phase, setPhase] = useState<Phase>("idle");
  const [progress, setProgress] = useState(0);
  const [errorMsg, setErrorMsg] = useState("");
  const resultsRef = useRef<Array<ConvertItem | undefined>>([]);
  const nextIndexRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const [books, setBooks] = useState<ConvertBook[]>([]);
  const [libraryBusy, setLibraryBusy] = useState("");
  const [reconvert, setReconvert] = useState<{
    bookId: string;
    done: number;
    total: number;
  } | null>(null);
  const reconvertAbortRef = useRef<AbortController | null>(null);

  const refreshBooks = useCallback(async () => {
    try {
      setBooks(await listBooks());
    } catch {
      setBooks([]);
    }
  }, []);

  useEffect(() => {
    void refreshBooks();
  }, [refreshBooks]);

  const applyScan = (
    result: ScanResult,
    displayName: string,
    source: string,
    enc: string,
    skipped: number
  ) => {
    setScan(result);
    setFileName(displayName);
    setSourceInfo(source);
    setSkippedCount(skipped);
    setEncoding(enc);
    setTitle(result.title);
    setAuthor(result.author ?? "");
    setPhase("idle");
    setProgress(0);
    setErrorMsg("");
    resultsRef.current = [];
    nextIndexRef.current = 0;
  };

  const reportFileError = (err: unknown) => {
    setFileError(
      err instanceof Error && err.message
        ? err.message
        : "Không đọc được file này. Anh kiểm tra lại file nhé."
    );
  };

  /**
   * Nhập cả thư mục chương (chọn thư mục hoặc kéo thả thư mục):
   * chỉ lấy .txt, file khác đếm là bỏ qua, tên thư mục làm gợi ý tên truyện.
   */
  const handleFolderFiles = async (files: File[], folderName: string) => {
    if (files.length === 0) return;
    setFileError("");
    setScanning(true);
    try {
      const txtFiles = files.filter((f) => /\.txt$/i.test(f.name));
      if (txtFiles.length === 0) {
        throw new Error(
          `Trong thư mục "${folderName}" không có file .txt nào. Anh kiểm tra lại thư mục nhé.`
        );
      }
      const chapterFiles = await Promise.all(
        txtFiles.map(async (f) => ({
          name: f.webkitRelativePath || f.name,
          bytes: await f.arrayBuffer(),
        }))
      );
      const result = scanChapterFiles(chapterFiles, folderName);
      applyScan(
        result,
        folderName,
        `thư mục "${folderName}": ${txtFiles.length.toLocaleString("vi-VN")} file .txt chương`,
        result.encoding ?? "",
        files.length - txtFiles.length
      );
    } catch (err) {
      reportFileError(err);
    } finally {
      setScanning(false);
    }
  };

  /**
   * Nhận 4 dạng nhập:
   * - 1 file .txt full bộ -> scanBook tự tách chương.
   * - Nhiều file .txt cùng lúc, mỗi file 1 chương -> scanChapterFiles.
   * - 1 file .zip chứa các .txt chương lẻ -> giải nén rồi scanChapterFiles.
   * - Cả thư mục chương -> handleFolderFiles (chọn thư mục / kéo thả thư mục).
   */
  const handleFiles = async (fileList: FileList | File[] | undefined) => {
    const files = fileList ? [...fileList] : [];
    if (files.length === 0) return;
    setFileError("");
    setScanning(true);
    try {
      const zipFiles = files.filter((f) => /\.zip$/i.test(f.name));
      const txtFiles = files.filter((f) => /\.txt$/i.test(f.name));
      if (zipFiles.length + txtFiles.length !== files.length) {
        throw new Error(
          "Chỉ nhận file .txt (1 file full bộ hoặc nhiều file chương lẻ) hoặc 1 file .zip chứa các chương .txt."
        );
      }
      if (zipFiles.length > 1 || (zipFiles.length === 1 && txtFiles.length > 0)) {
        throw new Error(
          "Anh nhập 1 file .zip thôi, hoặc chọn nhiều file .txt chương lẻ, đừng trộn hai dạng với nhau nhé."
        );
      }

      let result: ScanResult;
      let displayName: string;
      let source: string;
      let enc: string;
      let skipped = 0;

      if (zipFiles.length === 1) {
        const zipFile = zipFiles[0];
        const { entries, skipped: skippedInZip } = await unzipTxtEntries(
          await zipFile.arrayBuffer()
        );
        if (entries.length === 0) {
          throw new Error(
            "Trong file zip không có file .txt nào. Anh kiểm tra lại zip nhé."
          );
        }
        result = scanChapterFiles(entries, zipFile.name);
        displayName = zipFile.name;
        source = `File zip: ${entries.length.toLocaleString("vi-VN")} file chương .txt`;
        enc = result.encoding ?? "";
        skipped = skippedInZip;
      } else if (txtFiles.length === 1) {
        const file = txtFiles[0];
        const decoded = decodeTxtBytes(await file.arrayBuffer());
        result = scanBook(decoded.text, file.name);
        displayName = file.name;
        source = "1 file .txt full bộ";
        enc = decoded.encoding;
      } else {
        const chapterFiles = await Promise.all(
          txtFiles.map(async (f) => ({
            name: f.name,
            bytes: await f.arrayBuffer(),
          }))
        );
        result = scanChapterFiles(chapterFiles);
        displayName = `${txtFiles.length} file chương .txt`;
        source = `${txtFiles.length.toLocaleString("vi-VN")} file chương .txt riêng lẻ`;
        enc = result.encoding ?? "";
      }

      applyScan(result, displayName, source, enc, skipped);
    } catch (err) {
      reportFileError(err);
    } finally {
      setScanning(false);
    }
  };

  /**
   * Kéo thả: nếu có thư mục thì duyệt đệ quy lấy file chương trong đó;
   * không có thư mục (hoặc trình duyệt không hỗ trợ entries API) thì
   * đi đường file thường như cũ.
   */
  const handleDrop = async (dataTransfer: DataTransfer) => {
    const entries = [...dataTransfer.items]
      .map((item) =>
        typeof item.webkitGetAsEntry === "function"
          ? item.webkitGetAsEntry()
          : null
      )
      .filter((e): e is FileSystemEntry => e !== null);
    const folderEntry = entries.find((e) => e.isDirectory);
    if (!folderEntry) {
      await handleFiles(dataTransfer.files);
      return;
    }
    setFileError("");
    setScanning(true);
    try {
      const files: File[] = [];
      for (const entry of entries) await collectEntryFiles(entry, files);
      await handleFolderFiles(files, folderEntry.name);
    } catch (err) {
      reportFileError(err);
    } finally {
      setScanning(false);
    }
  };

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const startConvert = async () => {
    if (!scan || phase === "converting") return;
    const items = scan.chapters.map((c) => ({
      title: c.rawTitle,
      content: c.content,
    }));
    const names = parseNamesText(namesText);
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("converting");
    setErrorMsg("");
    try {
      await convertRange(
        items,
        names,
        controller.signal,
        nextIndexRef.current,
        resultsRef.current,
        (done) => {
          nextIndexRef.current = done;
          setProgress(done);
        }
      );
      const chapters = scan.chapters.map((c, index) => ({
        index,
        number: c.number,
        rawTitle: c.rawTitle,
        title: resultsRef.current[index]?.title ?? c.rawTitle,
        rawContent: c.content,
        content: resultsRef.current[index]?.content ?? "",
      }));
      const book = await saveBook(
        {
          title: title.trim() || scan.title,
          author: author.trim() || undefined,
          names,
          sourceFileName: fileName,
          encoding,
        },
        chapters
      );
      router.push(`/convert/${book.id}`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setPhase("cancelled");
      } else if (err instanceof BatchError) {
        nextIndexRef.current = err.index;
        setProgress(err.index);
        setErrorMsg(
          `Lỗi ở batch bắt đầu từ chương ${err.index + 1}: ${err.message} ` +
            "Các chương đã convert trước đó vẫn được giữ, bấm thử lại để chạy tiếp từ batch lỗi."
        );
        setPhase("error");
      } else {
        setErrorMsg("Convert thất bại. Anh thử lại nhé.");
        setPhase("error");
      }
    } finally {
      abortRef.current = null;
    }
  };

  const downloadBook = async (book: ConvertBook) => {
    setLibraryBusy(book.id);
    try {
      const chapters = await getAllChapters(book.id);
      const text =
        `${book.title}\n` +
        (book.author ? `Tác giả: ${book.author}\n` : "") +
        "\n" +
        chapters
          .map((c) => `${c.title}\n\n${c.content}`)
          .join("\n\n\n");
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${book.title}-convert.txt`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setLibraryBusy("");
    }
  };

  const removeBook = async (book: ConvertBook) => {
    if (!window.confirm(`Xóa "${book.title}" khỏi thư viện convert?`)) return;
    setLibraryBusy(book.id);
    try {
      await deleteBook(book.id);
      await refreshBooks();
    } finally {
      setLibraryBusy("");
    }
  };

  const reconvertBook = async (book: ConvertBook) => {
    if (reconvert) return;
    const chapters = await getAllChapters(book.id);
    const items = chapters.map((c) => ({
      title: c.rawTitle,
      content: c.rawContent,
    }));
    const results: Array<ConvertItem | undefined> = [];
    const controller = new AbortController();
    reconvertAbortRef.current = controller;
    setReconvert({ bookId: book.id, done: 0, total: items.length });
    try {
      await convertRange(items, book.names, controller.signal, 0, results, (done) =>
        setReconvert({ bookId: book.id, done, total: items.length })
      );
      for (let i = 0; i < chapters.length; i++) {
        const converted = results[i];
        if (converted) {
          await updateChapterConverted(
            book.id,
            chapters[i].index,
            converted.title,
            converted.content
          );
        }
      }
      await refreshBooks();
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        window.alert(
          err instanceof BatchError
            ? `Convert lại lỗi từ chương ${err.index + 1}: ${err.message}`
            : "Convert lại thất bại."
        );
      }
    } finally {
      setReconvert(null);
      reconvertAbortRef.current = null;
    }
  };

  const total = scan?.chapters.length ?? 0;
  const percent = total > 0 ? Math.round((progress / total) * 100) : 0;
  const inputCls =
    "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm outline-none focus:border-amber-500";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-stone-900">Convert truyện</h1>
        <p className="mt-1 text-sm text-stone-600">
          Nhét truyện tiếng Trung vào — cả thư mục chương, 1 file .txt full
          bộ, nhiều file .txt từng chương, hoặc 1 file .zip chứa các chương
          .txt — web tự scan tách chương rồi convert nhanh toàn bộ sang tiếng
          Việt kiểu VietPhrase, không cần giải nén zip. File được xử lý trên
          web của anh, bản convert lưu trong trình duyệt này (IndexedDB),
          chưa đồng bộ Supabase.
        </p>
      </div>

      {/* Upload */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          void handleDrop(e.dataTransfer);
        }}
        className={`rounded-lg border-2 border-dashed p-8 text-center transition ${
          dragOver
            ? "border-amber-500 bg-amber-50"
            : "border-stone-300 bg-white"
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".txt,.zip,text/plain,application/zip"
          multiple
          className="hidden"
          onChange={(e) => {
            void handleFiles(e.target.files ?? undefined);
            e.target.value = "";
          }}
        />
        <input
          ref={(el) => {
            folderInputRef.current = el;
            if (el) {
              el.setAttribute("webkitdirectory", "");
              el.setAttribute("directory", "");
            }
          }}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = e.target.files ? [...e.target.files] : [];
            const folderName =
              files[0]?.webkitRelativePath.split("/")[0] || "thư mục chương";
            void handleFolderFiles(files, folderName);
            e.target.value = "";
          }}
        />
        <span className="text-3xl">📁</span>
        <span className="mt-2 block font-medium text-stone-800">
          {scanning
            ? "Đang scan…"
            : "Kéo thả cả thư mục chương, file .txt hoặc .zip vào đây"}
        </span>
        <span className="mt-3 flex flex-wrap justify-center gap-2">
          <button
            type="button"
            onClick={() => folderInputRef.current?.click()}
            className="rounded-lg bg-amber-600 px-4 py-2 font-medium text-white hover:bg-amber-700"
          >
            Chọn thư mục
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="rounded-lg border border-stone-300 bg-white px-4 py-2 font-medium text-stone-700 hover:bg-stone-50"
          >
            Chọn file
          </button>
        </span>
        <span className="mt-3 block text-xs text-stone-500">
          Nhận cả thư mục chứa các file .txt từng chương (không cần nén zip),
          1 file .txt full bộ, nhiều file .txt từng chương, hoặc 1 file .zip
          chứa các chương .txt. Tự nhận encoding UTF-8 / GBK / UTF-16, tự
          tách chương 第X章
        </span>
      </div>
      {fileError && <p className="text-sm text-red-600">{fileError}</p>}

      {/* Preview scan */}
      {scan && (
        <section className="space-y-4 rounded-lg border border-stone-200 bg-white p-4">
          <h2 className="font-bold text-stone-900">
            Kết quả scan: {fileName}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              <span className="mb-1 block font-medium text-stone-700">
                Tên truyện
              </span>
              <input
                className={inputCls}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block font-medium text-stone-700">
                Tác giả
              </span>
              <input
                className={inputCls}
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder="(không nhận diện được thì để trống)"
              />
            </label>
          </div>

          <ul className="space-y-1 text-sm text-stone-700">
            {sourceInfo && (
              <li>
                Nguồn nhập: <b>{sourceInfo}</b>
                {skippedCount > 0
                  ? ` · đã bỏ qua ${skippedCount.toLocaleString("vi-VN")} mục không phải .txt chương (thư mục/file ẩn/file khác)`
                  : ""}
              </li>
            )}
            <li>
              Encoding nhận diện: <b>{encoding}</b> · Số chương:{" "}
              <b>{total.toLocaleString("vi-VN")}</b> · Tổng ký tự:{" "}
              <b>{scan.totalChars.toLocaleString("vi-VN")}</b>
            </li>
            {scan.warnings.noHeadings && (
              <li className="text-amber-700">
                ⚠️ Không tìm thấy số chương (tiêu đề 第X章 / Chapter N lẫn tên
                file) — anh kiểm tra lại số chương và thứ tự ở mục lục mẫu
                bên dưới nhé.
              </li>
            )}
            {scan.warnings.missing.length > 0 && (
              <li className="text-amber-700">
                ⚠️ Thiếu chương: {scan.warnings.missing.slice(0, 20).join(", ")}
                {scan.warnings.missing.length > 20
                  ? ` … (tổng ${scan.warnings.missing.length} chương thiếu)`
                  : ""}
              </li>
            )}
            {scan.warnings.duplicates.length > 0 && (
              <li className="text-amber-700">
                ⚠️ Trùng số chương:{" "}
                {scan.warnings.duplicates.slice(0, 20).join(", ")}
              </li>
            )}
            {scan.warnings.preambleChars > 0 && (
              <li>
                Phần mở đầu trước chương đầu tiên:{" "}
                {scan.warnings.preambleChars.toLocaleString("vi-VN")} ký tự
                (giới thiệu truyện…) — không tính là chương, sẽ không convert.
              </li>
            )}
          </ul>

          <div className="rounded-lg bg-stone-50 p-3 text-sm text-stone-700">
            <p className="mb-1 font-medium">Tiêu đề chương mẫu (bản gốc):</p>
            <ul className="list-inside list-disc space-y-0.5">
              {scan.chapters.slice(0, 5).map((c) => (
                <li key={`first-${c.number}-${c.rawTitle}`}>{c.rawTitle}</li>
              ))}
              {total > 5 && (
                <li>… chương cuối: {scan.chapters[total - 1].rawTitle}</li>
              )}
            </ul>
          </div>

          <label className="block text-sm">
            <span className="mb-1 block font-medium text-stone-700">
              Names — tên riêng ghi đè từ điển (mỗi dòng một tên)
            </span>
            <textarea
              className={`${inputCls} font-mono`}
              rows={4}
              value={namesText}
              onChange={(e) => setNamesText(e.target.value)}
              placeholder={"赵进=Triệu Tiến\n青云门=Thanh Vân Môn"}
            />
            <span className="mt-1 block text-xs text-stone-500">
              Tên trong Names luôn thắng từ điển khi convert, dùng cho tên nhân
              vật/địa danh muốn dịch cố định một kiểu. Để trống cũng được.
            </span>
          </label>

          {phase === "converting" || progress > 0 ? (
            <div>
              <div className="h-3 overflow-hidden rounded-full bg-stone-200">
                <div
                  className="h-full bg-amber-500 transition-all"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <p className="mt-1 text-sm text-stone-600">
                Đã convert {progress}/{total} chương ({percent}%)
              </p>
            </div>
          ) : null}
          {errorMsg && <p className="text-sm text-red-600">{errorMsg}</p>}
          {phase === "cancelled" && (
            <p className="text-sm text-stone-600">
              Đã hủy convert. Phần đã xong vẫn giữ, bấm tiếp tục để chạy nốt.
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {phase !== "converting" && (
              <button
                type="button"
                onClick={() => void startConvert()}
                className="rounded-lg bg-amber-600 px-4 py-2 font-medium text-white hover:bg-amber-700"
              >
                {phase === "error"
                  ? `Thử lại từ chương ${progress + 1}`
                  : phase === "cancelled"
                    ? "Tiếp tục convert"
                    : "Convert toàn bộ"}
              </button>
            )}
            {phase === "converting" && (
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="rounded-lg border border-stone-300 px-4 py-2 font-medium text-stone-700 hover:bg-stone-50"
              >
                Hủy convert
              </button>
            )}
          </div>
        </section>
      )}

      {/* Thư viện */}
      <section className="space-y-3">
        <h2 className="text-lg font-bold text-stone-900">
          Thư viện convert ({books.length})
        </h2>
        {books.length === 0 ? (
          <p className="text-sm text-stone-500">
            Chưa có bộ nào. Convert một file ở trên là nó nằm ở đây để đọc tiếp.
          </p>
        ) : (
          books.map((book) => (
            <article
              key={book.id}
              className="rounded-lg border border-stone-200 bg-white p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="font-bold text-stone-900">{book.title}</h3>
                  <p className="text-sm text-stone-600">
                    {book.author ? `${book.author} · ` : ""}
                    {book.chapterCount.toLocaleString("vi-VN")} chương · đang
                    đọc chương {book.lastChapterIndex + 1} · cập nhật{" "}
                    {new Date(book.updatedAt).toLocaleDateString("vi-VN")}
                  </p>
                  <p className="text-xs text-stone-400">
                    File gốc: {book.sourceFileName} ({book.encoding})
                    {Object.keys(book.names).length > 0
                      ? ` · ${Object.keys(book.names).length} names riêng`
                      : ""}
                  </p>
                </div>
              </div>
              {reconvert?.bookId === book.id && (
                <div className="mt-3">
                  <div className="h-3 overflow-hidden rounded-full bg-stone-200">
                    <div
                      className="h-full bg-amber-500 transition-all"
                      style={{
                        width: `${reconvert.total ? Math.round((reconvert.done / reconvert.total) * 100) : 0}%`,
                      }}
                    />
                  </div>
                  <p className="mt-1 text-sm text-stone-600">
                    Đang convert lại {reconvert.done}/{reconvert.total} chương…
                  </p>
                </div>
              )}
              <div className="mt-3 flex flex-wrap gap-2 text-sm">
                <Link
                  href={`/convert/${book.id}`}
                  className="rounded-lg bg-amber-600 px-3 py-1.5 font-medium text-white hover:bg-amber-700"
                >
                  Đọc tiếp
                </Link>
                <button
                  type="button"
                  disabled={libraryBusy === book.id}
                  onClick={() => void downloadBook(book)}
                  className="rounded-lg border border-stone-300 px-3 py-1.5 font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
                >
                  Tải .txt bản convert
                </button>
                {reconvert?.bookId === book.id ? (
                  <button
                    type="button"
                    onClick={() => reconvertAbortRef.current?.abort()}
                    className="rounded-lg border border-stone-300 px-3 py-1.5 font-medium text-stone-700 hover:bg-stone-50"
                  >
                    Hủy convert lại
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={reconvert !== null}
                    onClick={() => void reconvertBook(book)}
                    className="rounded-lg border border-stone-300 px-3 py-1.5 font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
                  >
                    Convert lại toàn bộ
                  </button>
                )}
                <button
                  type="button"
                  disabled={libraryBusy === book.id}
                  onClick={() => void removeBook(book)}
                  className="rounded-lg border border-red-200 px-3 py-1.5 font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                >
                  Xóa
                </button>
              </div>
              {/* Names hiện tại để anh xem nhanh trước khi convert lại */}
              {Object.keys(book.names).length > 0 && (
                <details className="mt-2 text-xs text-stone-500">
                  <summary className="cursor-pointer">Xem Names của bộ này</summary>
                  <pre className="mt-1 whitespace-pre-wrap">
                    {namesToText(book.names)}
                  </pre>
                </details>
              )}
            </article>
          ))
        )}
      </section>
    </div>
  );
}
