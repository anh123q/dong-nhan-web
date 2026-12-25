"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { namesToText, parseNamesText } from "@/lib/convert/scan";
import {
  getBook,
  getChapter,
  setProgress,
  updateChapterConverted,
  updateNames,
  type ConvertBook,
  type ConvertChapter,
} from "@/lib/convert/library";

type ViewMode = "convert" | "goc" | "song-ngu";
type Theme = "sang" | "toi" | "nau";

const THEMES: Record<Theme, { bg: string; text: string; label: string }> = {
  sang: { bg: "#ffffff", text: "#1c1917", label: "Sáng" },
  toi: { bg: "#1c1917", text: "#e7e5e4", label: "Tối" },
  nau: { bg: "#f5ead6", text: "#3b2f1e", label: "Nâu nhạt" },
};

const SETTINGS_KEY = "dongnhan-convert-reader-v1";

interface Settings {
  fontSize: number;
  theme: Theme;
  viewMode: ViewMode;
}

const DEFAULT_SETTINGS: Settings = {
  fontSize: 19,
  theme: "sang",
  viewMode: "convert",
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    // bỏ qua, dùng mặc định
  }
  return DEFAULT_SETTINGS;
}

function ConvertReaderContent() {
  const params = useParams();
  const router = useRouter();
  const bookId = params.bookId as string;

  const [book, setBook] = useState<ConvertBook | null>(null);
  const [chapter, setChapter] = useState<ConvertChapter | null>(null);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [showToc, setShowToc] = useState(false);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);

  const [showNames, setShowNames] = useState(false);
  const [namesText, setNamesText] = useState("");
  const [reconverting, setReconverting] = useState(false);
  const [namesMsg, setNamesMsg] = useState("");
  const initRef = useRef(false);

  useEffect(() => {
    setSettings(loadSettings());
  }, []);

  const updateSettings = (patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
      } catch {
        // bỏ qua
      }
      return next;
    });
  };

  const goTo = useCallback(
    async (nextIndex: number, bookRecord?: ConvertBook) => {
      const b = bookRecord ?? book;
      if (!b) return;
      const clamped = Math.max(0, Math.min(nextIndex, b.chapterCount - 1));
      const ch = await getChapter(bookId, clamped);
      if (!ch) return;
      setIndex(clamped);
      setChapter(ch);
      setShowToc(false);
      void setProgress(bookId, clamped);
      router.replace(`/convert/${bookId}?chuong=${clamped + 1}`, {
        scroll: false,
      });
      window.scrollTo({ top: 0 });
    },
    [book, bookId, router]
  );

  useEffect(() => {
    if (initRef.current) return;
    initRef.current = true;
    void (async () => {
      const b = await getBook(bookId);
      if (!b) {
        setNotFound(true);
        setLoading(false);
        return;
      }
      setBook(b);
      setNamesText(namesToText(b.names));
      const param = new URLSearchParams(window.location.search).get("chuong");
      const fromParam = param ? parseInt(param, 10) - 1 : NaN;
      const start =
        !Number.isNaN(fromParam) && fromParam >= 0 && fromParam < b.chapterCount
          ? fromParam
          : Math.min(b.lastChapterIndex, b.chapterCount - 1);
      const ch = await getChapter(bookId, start);
      setIndex(start);
      setChapter(ch);
      setLoading(false);
    })();
  }, [bookId]);

  // Phím mũi tên trái/phải để chuyển chương (trừ khi đang gõ).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" ||
          target.tagName === "INPUT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "ArrowLeft") void goTo(index - 1);
      if (e.key === "ArrowRight") void goTo(index + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goTo, index]);

  const reconvertChapter = async () => {
    if (!book || !chapter || reconverting) return;
    const names = parseNamesText(namesText);
    setReconverting(true);
    setNamesMsg("");
    try {
      const res = await fetch("/api/convert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [{ title: chapter.rawTitle, content: chapter.rawContent }],
          names,
        }),
      });
      const data = (await res.json()) as {
        items?: Array<{ title: string; content: string }>;
        error?: string;
      };
      if (!res.ok || !data.items?.[0]) {
        setNamesMsg(data.error ?? "Convert lại chương này thất bại.");
        return;
      }
      const converted = data.items[0];
      await updateNames(bookId, names);
      await updateChapterConverted(bookId, index, converted.title, converted.content);
      setBook((prev) => {
        if (!prev) return prev;
        const titles = [...prev.titles];
        titles[index] = converted.title;
        return { ...prev, names, titles };
      });
      setChapter({ ...chapter, title: converted.title, content: converted.content });
      setNamesMsg(
        "Đã lưu Names và convert lại chương này. Muốn áp cho cả bộ thì bấm " +
          "\"Convert lại toàn bộ\" ở trang Convert truyện."
      );
    } catch {
      setNamesMsg("Không gọi được server convert. Kiểm tra mạng rồi thử lại.");
    } finally {
      setReconverting(false);
    }
  };

  if (loading) {
    return <p className="text-sm text-stone-500">Đang mở truyện…</p>;
  }
  if (notFound || !book || !chapter) {
    return (
      <div className="space-y-3">
        <p className="text-stone-700">
          Không tìm thấy bộ truyện này trong trình duyệt (có thể đã bị xóa,
          hoặc anh đang mở ở trình duyệt/máy khác).
        </p>
        <Link href="/convert" className="font-medium text-amber-700 hover:underline">
          ← Về trang Convert truyện
        </Link>
      </div>
    );
  }

  const theme = THEMES[settings.theme];
  const convertedParas = chapter.content.split(/\n\s*\n/).filter(Boolean);
  const rawParas = chapter.rawContent.split(/\n\s*\n/).filter(Boolean);
  const aligned = convertedParas.length === rawParas.length;

  const navButtons = (
    <div className="flex items-center justify-between gap-2">
      <button
        type="button"
        disabled={index <= 0}
        onClick={() => void goTo(index - 1)}
        className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-40"
      >
        ← Chương trước
      </button>
      <span className="text-sm text-stone-500">
        {index + 1} / {book.chapterCount}
      </span>
      <button
        type="button"
        disabled={index >= book.chapterCount - 1}
        onClick={() => void goTo(index + 1)}
        className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-40"
      >
        Chương sau →
      </button>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Link href="/convert" className="text-sm font-medium text-amber-700 hover:underline">
          ← Thư viện convert
        </Link>
        <h1 className="text-lg font-bold text-stone-900">{book.title}</h1>
        {book.author && (
          <span className="text-sm text-stone-500">{book.author}</span>
        )}
      </div>

      {/* Thanh công cụ đọc */}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <button
          type="button"
          onClick={() => setShowToc((v) => !v)}
          className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium text-stone-700 hover:bg-stone-50"
        >
          ☰ Mục lục
        </button>
        <div className="flex overflow-hidden rounded-lg border border-stone-300">
          {(
            [
              ["convert", "Convert"],
              ["goc", "Gốc"],
              ["song-ngu", "Song ngữ"],
            ] as Array<[ViewMode, string]>
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => updateSettings({ viewMode: mode })}
              className={`px-3 py-1.5 font-medium ${
                settings.viewMode === mode
                  ? "bg-amber-600 text-white"
                  : "bg-white text-stone-700 hover:bg-stone-50"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Giảm cỡ chữ"
            onClick={() =>
              updateSettings({
                fontSize: Math.max(14, settings.fontSize - 1),
              })
            }
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 font-medium text-stone-700 hover:bg-stone-50"
          >
            A−
          </button>
          <span className="w-8 text-center text-stone-500">
            {settings.fontSize}
          </span>
          <button
            type="button"
            aria-label="Tăng cỡ chữ"
            onClick={() =>
              updateSettings({
                fontSize: Math.min(28, settings.fontSize + 1),
              })
            }
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 font-medium text-stone-700 hover:bg-stone-50"
          >
            A+
          </button>
        </div>
        <div className="flex overflow-hidden rounded-lg border border-stone-300">
          {(Object.keys(THEMES) as Theme[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => updateSettings({ theme: key })}
              className={`px-3 py-1.5 font-medium ${
                settings.theme === key
                  ? "bg-amber-600 text-white"
                  : "bg-white text-stone-700 hover:bg-stone-50"
              }`}
            >
              {THEMES[key].label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setShowNames((v) => !v)}
          className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium text-stone-700 hover:bg-stone-50"
        >
          Sửa Names
        </button>
      </div>

      {showNames && (
        <section className="space-y-2 rounded-lg border border-stone-200 bg-white p-4">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-stone-700">
              Names của bộ này (mỗi dòng: 中文=Tiếng Việt)
            </span>
            <textarea
              className="w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-amber-500"
              rows={5}
              value={namesText}
              onChange={(e) => setNamesText(e.target.value)}
              placeholder={"赵进=Triệu Tiến"}
            />
          </label>
          <button
            type="button"
            disabled={reconverting}
            onClick={() => void reconvertChapter()}
            className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {reconverting
              ? "Đang convert lại…"
              : "Lưu Names + convert lại chương này"}
          </button>
          {namesMsg && <p className="text-sm text-stone-600">{namesMsg}</p>}
        </section>
      )}

      {showToc && (
        <nav className="max-h-96 overflow-y-auto rounded-lg border border-stone-200 bg-white p-2">
          <ul>
            {book.titles.map((t, i) => (
              <li key={i}>
                <button
                  type="button"
                  onClick={() => void goTo(i)}
                  className={`block w-full rounded px-3 py-1.5 text-left text-sm ${
                    i === index
                      ? "bg-amber-100 font-bold text-amber-800"
                      : "text-stone-700 hover:bg-stone-50"
                  }`}
                >
                  {t}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}

      {navButtons}

      <article
        className="rounded-lg border border-stone-200 px-5 py-6 sm:px-8"
        style={{ backgroundColor: theme.bg, color: theme.text }}
      >
        <h2 className="mb-1 text-center text-xl font-bold">{chapter.title}</h2>
        {settings.viewMode !== "convert" && (
          <p className="mb-4 text-center text-sm opacity-60">
            {chapter.rawTitle}
          </p>
        )}
        <div
          className="space-y-4 leading-relaxed"
          style={{ fontSize: settings.fontSize }}
        >
          {settings.viewMode === "convert" &&
            convertedParas.map((p, i) => <p key={i}>{p}</p>)}
          {settings.viewMode === "goc" &&
            rawParas.map((p, i) => <p key={i}>{p}</p>)}
          {settings.viewMode === "song-ngu" &&
            (aligned ? (
              convertedParas.map((p, i) => (
                <div key={i} className="space-y-1">
                  <p>{p}</p>
                  <p className="text-[0.85em] opacity-60">{rawParas[i]}</p>
                </div>
              ))
            ) : (
              <>
                {convertedParas.map((p, i) => (
                  <p key={`c-${i}`}>{p}</p>
                ))}
                <hr className="opacity-30" />
                {rawParas.map((p, i) => (
                  <p key={`r-${i}`} className="text-[0.85em] opacity-60">
                    {p}
                  </p>
                ))}
              </>
            ))}
        </div>
      </article>

      {navButtons}
    </div>
  );
}

export default function ConvertReaderPage() {
  return (
    <Suspense fallback={<p className="text-sm text-stone-500">Đang mở truyện…</p>}>
      <ConvertReaderContent />
    </Suspense>
  );
}
