/**
 * library.ts — thư viện truyện convert lưu trong IndexedDB của trình duyệt.
 *
 * DB "dongnhan-convert-v1":
 * - books:    1 record/truyện, gồm cả mảng titles (tiêu đề đã convert)
 *             để hiện mục lục mà không phải nạp nội dung mọi chương.
 * - chapters: key [bookId, index], chứa cả bản gốc lẫn bản convert.
 *
 * Chưa đồng bộ Supabase: dữ liệu chỉ nằm trong trình duyệt này.
 */

export interface ConvertBook {
  id: string;
  title: string;
  author?: string;
  chapterCount: number;
  /** Tiêu đề đã convert theo thứ tự chương (cho mục lục nhẹ). */
  titles: string[];
  names: Record<string, string>;
  sourceFileName: string;
  encoding: string;
  lastChapterIndex: number;
  createdAt: number;
  updatedAt: number;
}

export interface ConvertChapter {
  bookId: string;
  index: number;
  number: number;
  rawTitle: string;
  title: string;
  rawContent: string;
  content: string;
}

export type NewConvertChapter = Omit<ConvertChapter, "bookId">;

const DB_NAME = "dongnhan-convert-v1";
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("books")) {
        db.createObjectStore("books", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("chapters")) {
        const store = db.createObjectStore("chapters", {
          keyPath: ["bookId", "index"],
        });
        store.createIndex("byBook", "bookId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(
  storeNames: string[],
  mode: IDBTransactionMode,
  run: (stores: Record<string, IDBObjectStore>) => IDBRequest<T> | void
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeNames, mode);
        const stores: Record<string, IDBObjectStore> = {};
        for (const name of storeNames) {
          stores[name] = transaction.objectStore(name);
        }
        let request: IDBRequest<T> | void;
        try {
          request = run(stores);
        } catch (err) {
          reject(err);
          return;
        }
        transaction.oncomplete = () => {
          resolve(request ? request.result : (undefined as T));
        };
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      })
  );
}

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `book-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ------------------------------------------------------------------ */

export async function saveBook(
  book: Omit<
    ConvertBook,
    "id" | "chapterCount" | "titles" | "lastChapterIndex" | "createdAt" | "updatedAt"
  > & { id?: string },
  chapters: NewConvertChapter[]
): Promise<ConvertBook> {
  const now = Date.now();
  const record: ConvertBook = {
    ...book,
    id: book.id ?? newId(),
    chapterCount: chapters.length,
    titles: chapters.map((c) => c.title),
    lastChapterIndex: 0,
    createdAt: now,
    updatedAt: now,
  };
  await tx(["books", "chapters"], "readwrite", ({ books, chapters: store }) => {
    books.put(record);
    for (const ch of chapters) {
      store.put({ ...ch, bookId: record.id });
    }
  });
  return record;
}

export async function listBooks(): Promise<ConvertBook[]> {
  const books = await tx<ConvertBook[]>(["books"], "readonly", ({ books }) =>
    books.getAll()
  );
  return (books ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getBook(id: string): Promise<ConvertBook | null> {
  const book = await tx<ConvertBook | undefined>(["books"], "readonly", ({ books }) =>
    books.get(id)
  );
  return book ?? null;
}

/** Mục lục nhẹ: chỉ tiêu đề, không nạp nội dung chương. */
export async function getChaptersMeta(
  bookId: string
): Promise<Array<{ index: number; title: string }>> {
  const book = await getBook(bookId);
  if (!book) return [];
  return book.titles.map((title, index) => ({ index, title }));
}

export async function getChapter(
  bookId: string,
  index: number
): Promise<ConvertChapter | null> {
  const chapter = await tx<ConvertChapter | undefined>(
    ["chapters"],
    "readonly",
    ({ chapters }) => chapters.get([bookId, index])
  );
  return chapter ?? null;
}

/** Nạp toàn bộ chương — chỉ dùng khi tải .txt / convert lại cả bộ. */
export async function getAllChapters(
  bookId: string
): Promise<ConvertChapter[]> {
  const chapters = await tx<ConvertChapter[]>(
    ["chapters"],
    "readonly",
    ({ chapters }) => chapters.index("byBook").getAll(bookId)
  );
  return (chapters ?? []).sort((a, b) => a.index - b.index);
}

export async function deleteBook(id: string): Promise<void> {
  const chapters = await getAllChapters(id);
  await tx(["books", "chapters"], "readwrite", ({ books, chapters: store }) => {
    books.delete(id);
    for (const ch of chapters) {
      store.delete([id, ch.index]);
    }
  });
}

async function patchBook(
  id: string,
  patch: (book: ConvertBook) => ConvertBook
): Promise<void> {
  const book = await getBook(id);
  if (!book) return;
  const next = { ...patch(book), updatedAt: Date.now() };
  await tx(["books"], "readwrite", ({ books }) => {
    books.put(next);
  });
}

export async function setProgress(
  bookId: string,
  index: number
): Promise<void> {
  await patchBook(bookId, (book) => ({ ...book, lastChapterIndex: index }));
}

export async function updateNames(
  bookId: string,
  names: Record<string, string>
): Promise<void> {
  await patchBook(bookId, (book) => ({ ...book, names }));
}

export async function updateChapterConverted(
  bookId: string,
  index: number,
  title: string,
  content: string
): Promise<void> {
  const chapter = await getChapter(bookId, index);
  if (!chapter) return;
  await tx(["chapters"], "readwrite", ({ chapters }) => {
    chapters.put({ ...chapter, title, content });
  });
  await patchBook(bookId, (book) => {
    const titles = [...book.titles];
    titles[index] = title;
    return { ...book, titles };
  });
}
