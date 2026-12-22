/**
 * 解压 zip / rar 压缩包为网站目录。
 * - 拒绝：路径穿越与绝对路径、加密压缩包、无法识别的格式。
 * - 跳过：目录项、符号链接、隐藏文件（含 __MACOSX）、调用方不接受的文件类型。
 * - 去掉外层文件夹：最浅的 index.html 所在目录包含全部保留文件时，以它为根目录。
 * - 按实际解出的字节数限制总大小和文件数，不信任压缩包头部声明的大小。
 * - zip 文件名未标记 UTF-8 时，合法 UTF-8 按 UTF-8，否则按 GBK 解码（Windows 中文环境）。
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";
import { createExtractorFromData } from "node-unrar-js";
import yauzl from "yauzl";
import { MAX_BYTES, MAX_FILES } from "./context.ts";
import { HttpError, abort, safeParts } from "./http.ts";

export interface ExtractResult {
  files: number;
  skipped: number;
  total: number;
}

interface PlannedEntry {
  parts: string[];
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });
const GBK = new TextDecoder("gbk");

export function archiveKind(head: Buffer): "zip" | "rar" | null {
  if (head.length >= 4 && head.readUInt32LE(0) === 0x04034b50) return "zip";
  if (head.length >= 4 && head.readUInt32LE(0) === 0x06054b50) return "zip"; // 空 zip
  if (head.subarray(0, 6).equals(Buffer.from("Rar!\x1a\x07", "latin1"))) return "rar";
  return null;
}

/**
 * 规范化压缩包内的路径。返回 null 表示跳过（目录、隐藏文件、无法表示的名称）；不安全的路径直接拒绝整个压缩包。
 */
export function normalizeEntry(rawName: string): string[] | null {
  const name = rawName.replace(/\\/g, "/");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) abort(422, "压缩包包含不安全的路径");
  const parts = name.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) abort(422, "压缩包包含不安全的路径");
  if (!parts.length || name.endsWith("/")) return null;
  if (parts.some((part) => part.startsWith(".") || part === "__MACOSX")) return null;
  return safeParts(parts.join("/"));
}

/** 找到网站根目录：最浅的 index.html 所在目录，且所有保留文件都在其中。 */
export function commonRoot(entries: string[][]): string[] {
  const indexes = entries.filter((parts) => parts.at(-1) === "index.html").sort((a, b) => a.length - b.length);
  const root = indexes[0]?.slice(0, -1) ?? [];
  if (!root.length) return [];
  const inside = entries.every((parts) => parts.length > root.length && root.every((part, i) => parts[i] === part));
  return inside ? root : [];
}

class Budget {
  files = 0;
  total = 0;

  addFile(): void {
    this.files += 1;
    if (this.files > MAX_FILES) abort(422, `一次最多上传 ${MAX_FILES} 个文件`);
  }

  addBytes(count: number): void {
    this.total += count;
    if (this.total > MAX_BYTES) abort(413, "解压后的内容超过 100 MiB");
  }
}

function writeTarget(root: string, parts: string[]): string {
  const target = path.join(root, ...parts);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o750 });
  } catch {
    abort(422, "压缩包内存在重复的文件路径");
  }
  return target;
}

function openExclusive(target: string): number {
  try {
    return fs.openSync(target, "wx", 0o640);
  } catch {
    abort(422, "压缩包内存在重复的文件路径");
  }
}

// ---------------------------------------------------------------- zip

function decodeZipName(entry: yauzl.Entry): string {
  const raw = entry.fileName as unknown as Buffer;
  if (entry.generalPurposeBitFlag & 0x0800) return raw.toString("utf8");
  try {
    return UTF8.decode(raw);
  } catch {
    return GBK.decode(raw);
  }
}

function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false, decodeStrings: false, validateEntrySizes: true, strictFileNames: false },
      (error, zip) => (error || !zip ? reject(new HttpError(422, "压缩包已损坏或无法读取")) : resolve(zip)));
  });
}

function readEntries(zip: yauzl.ZipFile): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const entries: yauzl.Entry[] = [];
    zip.on("entry", (entry: yauzl.Entry) => {
      entries.push(entry);
      if (entries.length > MAX_FILES * 4) {
        reject(new HttpError(422, `一次最多上传 ${MAX_FILES} 个文件`));
        return;
      }
      zip.readEntry();
    });
    zip.on("end", () => resolve(entries));
    zip.on("error", () => reject(new HttpError(422, "压缩包已损坏或无法读取")));
    zip.readEntry();
  });
}

function entryStream(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => (error || !stream ? reject(new HttpError(422, "压缩包已损坏或无法读取")) : resolve(stream)));
  });
}

async function extractZip(file: string, root: string, accept: (parts: string[]) => boolean): Promise<ExtractResult> {
  const zip = await openZip(file);
  try {
    const entries = await readEntries(zip);
    let skipped = 0;
    const planned: { entry: yauzl.Entry; parts: string[] }[] = [];
    for (const entry of entries) {
      if (entry.generalPurposeBitFlag & 0x0001) abort(422, "不支持加密的压缩包");
      const name = decodeZipName(entry);
      const parts = normalizeEntry(name);
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      const directory = name.endsWith("/") || name.endsWith("\\") || mode === 0o040000;
      if (directory) continue;
      if (!parts || mode === 0o120000) {
        skipped += 1;
        continue;
      }
      if (!accept(parts)) {
        skipped += 1;
        continue;
      }
      planned.push({ entry, parts });
    }
    const strip = commonRoot(planned.map((item) => item.parts)).length;
    const budget = new Budget();
    for (const { entry, parts } of planned) {
      budget.addFile();
      const target = writeTarget(root, parts.slice(strip));
      const fd = openExclusive(target);
      try {
        const stream = await entryStream(zip, entry);
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          budget.addBytes(chunk.length);
          fs.writeSync(fd, chunk);
        }
        fs.fsyncSync(fd);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        abort(422, "压缩包已损坏或无法读取");
      } finally {
        fs.closeSync(fd);
      }
    }
    return { files: budget.files, skipped, total: budget.total };
  } finally {
    zip.close();
  }
}

// ---------------------------------------------------------------- rar

let wasm: ArrayBuffer | null = null;

export function unrarWasm(): ArrayBuffer {
  if (wasm) return wasm;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "unrar.wasm")];
  try {
    candidates.push(createRequire(import.meta.url).resolve("node-unrar-js/esm/js/unrar.wasm"));
  } catch {
    // 打包后的产物使用同目录下的 unrar.wasm。
  }
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("unrar.wasm not found");
  const buffer = fs.readFileSync(found);
  wasm = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  return wasm;
}

async function extractRar(file: string, root: string, accept: (parts: string[]) => boolean): Promise<ExtractResult> {
  const buffer = fs.readFileSync(file);
  const data = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  let extractor;
  try {
    extractor = await createExtractorFromData({ wasmBinary: unrarWasm(), data });
  } catch (error) {
    // 区分“压缩包损坏”和“解压组件加载失败”，后者写入服务日志便于排查。
    if (!(error instanceof Error && "reason" in error)) console.error("RAR extractor failed to initialize", error);
    abort(422, "压缩包已损坏或无法读取");
  }
  let skipped = 0;
  const planned = new Map<string, string[]>();
  let declared = 0;
  try {
    const list = extractor.getFileList();
    if (list.arcHeader.flags.headerEncrypted) abort(422, "不支持加密的压缩包");
    if (list.arcHeader.flags.volume) abort(422, "不支持分卷压缩包");
    for (const header of list.fileHeaders) {
      if (header.flags.encrypted) abort(422, "不支持加密的压缩包");
      if (header.flags.directory) continue;
      const parts = normalizeEntry(header.name);
      if (!parts || !accept(parts)) {
        skipped += 1;
        continue;
      }
      if (planned.size >= MAX_FILES) abort(422, `一次最多上传 ${MAX_FILES} 个文件`);
      declared += header.unpSize;
      if (declared > MAX_BYTES) abort(413, "解压后的内容超过 100 MiB");
      planned.set(header.name, parts);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    abort(422, "压缩包已损坏或无法读取");
  }
  const strip = commonRoot([...planned.values()]).length;
  const budget = new Budget();
  try {
    const extracted = extractor.extract({ files: (header) => planned.has(header.name) });
    for (const item of extracted.files) {
      const parts = planned.get(item.fileHeader.name);
      if (!parts || !item.extraction) continue;
      budget.addFile();
      budget.addBytes(item.extraction.length);
      const fd = openExclusive(writeTarget(root, parts.slice(strip)));
      try {
        fs.writeSync(fd, item.extraction);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    abort(422, "压缩包已损坏或无法读取");
  }
  return { files: budget.files, skipped, total: budget.total };
}

/** 解压 file 到 root（root 应为空目录）。accept 决定保留哪些文件（按规范化后的路径）。 */
export async function extractArchive(file: string, root: string, accept: (parts: string[]) => boolean): Promise<ExtractResult> {
  const fd = fs.openSync(file, "r");
  const head = Buffer.alloc(8);
  try {
    fs.readSync(fd, head, 0, 8, 0);
  } finally {
    fs.closeSync(fd);
  }
  const kind = archiveKind(head);
  if (!kind) abort(422, "仅支持 zip 和 rar 压缩包");
  return kind === "zip" ? extractZip(file, root, accept) : extractRar(file, root, accept);
}
