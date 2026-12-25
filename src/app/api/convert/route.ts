import { NextResponse } from "next/server";
import { convertText, convertTitle, getDictStats } from "@/lib/convert/engine";

/**
 * /api/convert — convert Trung -> Việt kiểu VietPhrase (cá nhân).
 *
 * GET  -> { ok, dictEntries, loadMs } (làm nóng từ điển, health check)
 * POST { items: [{ title, content }], names?: { "中文": "Tiếng Việt" } }
 *      -> { items: [{ title, content }], dictEntries }
 * Giới hạn 300.000 ký tự mỗi request; client chia batch nhỏ hơn.
 */

// Runtime mặc định là Node.js (export const runtime không tương thích
// với cacheComponents trong next.config.ts của web này).
export const maxDuration = 60;

const MAX_TOTAL_CHARS = 300_000;
const MAX_ITEMS = 100;
const MAX_NAMES = 500;

export async function GET() {
  try {
    const stats = getDictStats();
    return NextResponse.json({
      ok: true,
      dictEntries: stats.entries,
      loadMs: stats.loadMs,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Không nạp được từ điển convert trên server. " +
          (err instanceof Error ? err.message : ""),
      },
      { status: 500 }
    );
  }
}

interface ConvertItem {
  title: string;
  content: string;
}

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Dữ liệu gửi lên không phải JSON hợp lệ." },
      { status: 400 }
    );
  }

  const { items, names } = (body ?? {}) as {
    items?: unknown;
    names?: unknown;
  };

  if (!Array.isArray(items) || items.length === 0) {
    return NextResponse.json(
      { error: "Thiếu danh sách chương cần convert (items)." },
      { status: 400 }
    );
  }
  if (items.length > MAX_ITEMS) {
    return NextResponse.json(
      { error: `Mỗi lần convert tối đa ${MAX_ITEMS} chương, hãy chia nhỏ batch.` },
      { status: 400 }
    );
  }

  const cleanItems: ConvertItem[] = [];
  let totalChars = 0;
  for (const item of items) {
    const title = (item as ConvertItem)?.title;
    const content = (item as ConvertItem)?.content;
    if (typeof title !== "string" || typeof content !== "string") {
      return NextResponse.json(
        { error: "Mỗi chương cần có title và content dạng text." },
        { status: 400 }
      );
    }
    totalChars += title.length + content.length;
    cleanItems.push({ title, content });
  }
  if (totalChars > MAX_TOTAL_CHARS) {
    return NextResponse.json(
      {
        error: `Batch quá lớn (${totalChars.toLocaleString("vi-VN")} ký tự, tối đa ${MAX_TOTAL_CHARS.toLocaleString("vi-VN")}). Hãy chia nhỏ hơn.`,
      },
      { status: 400 }
    );
  }

  const cleanNames: Record<string, string> = {};
  if (names && typeof names === "object" && !Array.isArray(names)) {
    let count = 0;
    for (const [k, v] of Object.entries(names as Record<string, unknown>)) {
      if (count >= MAX_NAMES) break;
      if (typeof v !== "string") continue;
      const key = k.trim();
      const value = v.trim();
      if (!key || key.length > 20 || !value || value.length > 100) continue;
      cleanNames[key] = value;
      count++;
    }
  }

  try {
    const stats = getDictStats();
    const converted = cleanItems.map((item) => ({
      title: convertTitle(item.title, cleanNames),
      content: convertText(item.content, cleanNames),
    }));
    return NextResponse.json({
      items: converted,
      dictEntries: stats.entries,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          "Convert thất bại trên server. " +
          (err instanceof Error ? err.message : ""),
      },
      { status: 500 }
    );
  }
}
