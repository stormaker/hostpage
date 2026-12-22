/**
 * 文件安全扫描（内置规则，按内容判断，不只看扩展名）。
 *
 * 规则              网站  网盘
 * EICAR 测试病毒      ✔    ✔
 * 可执行程序文件头     ✔    ✔   PE / ELF / Mach-O / Java class；网盘另含 #! 脚本
 * 文件名方向控制字符   ✔    ✔   U+202E 等，用于把 .exe 伪装成 .txt
 * Office 宏                 ✔   OOXML 中的 vbaProject.bin；OLE 文档中的 VBA 工程
 * 危险 PDF                  ✔   /JavaScript /JS /Launch /EmbeddedFile /RichMedia（含 FlateDecode 流与 #xx 转义）
 * 压缩包内容                ✔   zip / rar / tar / tar.gz：内含可执行文件、加密、嵌套一层；7z、cab 无法检查而拒绝
 * 磁盘镜像                  ✔   iso / img / vhd / vhdx
 * 主动网页内容              ✔   HTML、SVG 中的脚本、事件处理器、javascript: 链接
 *
 * 可选 ClamAV：设置 HOSTPAGES_CLAMD_SOCKET（Unix socket）或 HOSTPAGES_CLAMD_HOST + HOSTPAGES_CLAMD_PORT 后，
 * 每个文件再经 clamd INSTREAM 扫描；clamd 不可用时拒绝上传（失败即关闭）。
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { createExtractorFromData } from "node-unrar-js";
import yauzl from "yauzl";
import { blockedName, suffix } from "../shared/rules.ts";
import { abort } from "./http.ts";

export type ScanContext = "site" | "drive";

/** 拦截原因（中文用于提示，英文由 messages.ts 翻译）。 */
export const REASONS = {
  eicar: { zh: "检测到病毒测试文件 EICAR", en: "EICAR test virus detected" },
  executable: { zh: "文件内容是可执行程序", en: "the file is an executable program" },
  script: { zh: "文件内容是可执行脚本", en: "the file is an executable script" },
  bidi: { zh: "文件名包含方向控制字符，可能伪装扩展名", en: "the file name contains direction-control characters that can disguise its type" },
  macro: { zh: "Office 文档包含宏", en: "the Office document contains macros" },
  pdfActive: { zh: "PDF 包含脚本、启动程序或内嵌文件", en: "the PDF contains scripts, launch actions or embedded files" },
  archiveExecutable: { zh: "压缩包内包含可执行文件或脚本", en: "the archive contains executables or scripts" },
  archiveEncrypted: { zh: "压缩包已加密，无法检查内容", en: "the archive is encrypted and can't be inspected" },
  archiveUnreadable: { zh: "压缩包已损坏或无法检查内容", en: "the archive is damaged or can't be inspected" },
  archiveUnsupported: { zh: "无法检查此类压缩包的内容", en: "this archive type can't be inspected" },
  diskImage: { zh: "不接收光盘或磁盘镜像", en: "disk images aren't accepted" },
  activeHtml: { zh: "网页文件包含脚本（发布网页请使用网站功能）", en: "the web file contains scripts (use Sites to publish web pages)" },
  malware: { zh: "杀毒引擎检测到恶意软件", en: "the antivirus engine detected malware" },
} as const;
export type ScanReason = keyof typeof REASONS;

export interface Finding {
  path: string;
  reason: ScanReason;
  detail?: string;
}

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const BIDI = /[‪-‮⁦-⁩‎‏؜]/;
const EXECUTABLE_MAGIC = [
  [0x4d, 0x5a], [0x7f, 0x45, 0x4c, 0x46], [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe],
].map((bytes) => Buffer.from(bytes));
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const DISK_IMAGES = new Set([".iso", ".img", ".vhd", ".vhdx", ".vmdk", ".dmg"]);
const UNSCANNABLE_ARCHIVES = new Set([".7z", ".cab", ".arj", ".lzh", ".ace", ".zpaq", ".xz", ".bz2", ".zst"]);
const OOXML = new Set([".docx", ".docm", ".dotx", ".dotm", ".xlsx", ".xlsm", ".xltx", ".xltm", ".xlsb", ".pptx",
  ".pptm", ".potx", ".potm", ".ppsx", ".ppsm"]);
const ACTIVE_HTML = /<script\b|\son[a-z]+\s*=|javascript\s*:|<iframe\b|<object\b|<embed\b|<meta[^>]+http-equiv\s*=\s*["']?refresh/i;
const PDF_ACTIVE = new Set(["/JavaScript", "/JS", "/Launch", "/EmbeddedFile", "/EmbeddedFiles", "/RichMedia"]);
const NESTED_LIMIT = 20 * 1024 * 1024;
const PDF_INFLATE_LIMIT = 64 * 1024 * 1024;

function startsWith(head: Buffer, magic: Buffer): boolean {
  return head.length >= magic.length && head.subarray(0, magic.length).equals(magic);
}

function readHead(file: string, length = 4096): Buffer {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, length, 0));
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------- 压缩包内容检查

interface ArchiveListing {
  names: string[];
  encrypted: boolean;
  /** 一层嵌套的 zip（名称与内容）。 */
  nested: { name: string; data: Buffer }[];
}

function zipListing(source: string | Buffer, wantNested: boolean): Promise<ArchiveListing> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, zip?: yauzl.ZipFile) => {
      if (error || !zip) return reject(error ?? new Error("zip"));
      const listing: ArchiveListing = { names: [], encrypted: false, nested: [] };
      const pending: Promise<void>[] = [];
      zip.on("entry", (entry: yauzl.Entry) => {
        listing.names.push(entry.fileName);
        if (entry.generalPurposeBitFlag & 0x1) listing.encrypted = true;
        const name = entry.fileName.toLowerCase();
        if (wantNested && (name.endsWith(".zip") || OOXML.has(suffix(name))) && entry.uncompressedSize <= NESTED_LIMIT
          && !(entry.generalPurposeBitFlag & 0x1)) {
          pending.push(new Promise<void>((done2) => {
            zip.openReadStream(entry, (streamError, stream) => {
              if (streamError || !stream) return done2();
              const chunks: Buffer[] = [];
              let size = 0;
              stream.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size <= NESTED_LIMIT) chunks.push(chunk);
              });
              stream.on("end", () => {
                if (size <= NESTED_LIMIT) listing.nested.push({ name: entry.fileName, data: Buffer.concat(chunks) });
                done2();
              });
              stream.on("error", () => done2());
            });
          }));
        }
        zip.readEntry();
      });
      zip.on("end", () => void Promise.all(pending).then(() => {
        zip.close();
        resolve(listing);
      }));
      zip.on("error", reject);
      zip.readEntry();
    };
    const options = { lazyEntries: true, autoClose: false, strictFileNames: false, validateEntrySizes: true };
    if (typeof source === "string") yauzl.open(source, options, done);
    else yauzl.fromBuffer(source, options, done);
  });
}

async function rarListing(file: string, wasm: () => ArrayBuffer): Promise<ArchiveListing> {
  const buffer = fs.readFileSync(file);
  const extractor = await createExtractorFromData({
    wasmBinary: wasm(), data: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  });
  const list = extractor.getFileList();
  const listing: ArchiveListing = { names: [], encrypted: list.arcHeader.flags.headerEncrypted, nested: [] };
  for (const header of list.fileHeaders) {
    listing.names.push(header.name);
    if (header.flags.encrypted) listing.encrypted = true;
  }
  return listing;
}

function tarNames(data: Buffer): string[] {
  const names: string[] = [];
  for (let offset = 0; offset + 512 <= data.length;) {
    const block = data.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const name = block.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = block.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(block.subarray(124, 136).toString("latin1").replace(/\0.*$/s, "").trim() || "0", 8) || 0;
    names.push(prefix ? `${prefix}/${name}` : name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

function isTar(head: Buffer): boolean {
  return head.length >= 262 && head.subarray(257, 262).toString("latin1") === "ustar";
}

function dangerousName(name: string): boolean {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  return Boolean(base) && (blockedName(base) || DISK_IMAGES.has(suffix(base)) || BIDI.test(base));
}

// ---------------------------------------------------------------- 内容规则

function hasMacroOle(data: Buffer): boolean {
  // OLE 复合文档中的 VBA 工程目录项名称为 UTF-16LE。
  return data.includes(Buffer.from("_VBA_PROJECT", "utf16le")) || data.includes(Buffer.from("VBA", "utf16le"))
    && data.includes(Buffer.from("dir", "utf16le")) && data.includes(Buffer.from("PROJECT", "utf16le"));
}

function pdfNames(text: string): string[] {
  return [...text.matchAll(/\/(?:[A-Za-z0-9]|#[0-9A-Fa-f]{2})+/g)]
    .map((match) => match[0].replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
}

function pdfIsActive(data: Buffer): boolean {
  const text = data.toString("latin1");
  if (pdfNames(text).some((name) => PDF_ACTIVE.has(name))) return true;
  // 解开 FlateDecode 流（对象流可能藏有上述名称）。
  let inflated = 0;
  for (const match of text.matchAll(/stream\r?\n/g)) {
    const start = match.index + match[0].length;
    const end = text.indexOf("endstream", start);
    if (end < 0) break;
    const header = text.slice(Math.max(0, match.index - 300), match.index);
    if (!/FlateDecode/.test(header)) continue;
    try {
      const raw = inflateSync(data.subarray(start, end), { maxOutputLength: PDF_INFLATE_LIMIT });
      inflated += raw.length;
      if (pdfNames(raw.toString("latin1")).some((name) => PDF_ACTIVE.has(name))) return true;
    } catch {
      // 非标准流忽略。
    }
    if (inflated > PDF_INFLATE_LIMIT) break;
  }
  return false;
}

async function scanArchive(file: string, name: string, head: Buffer, wasm: () => ArrayBuffer): Promise<ScanReason | null> {
  let listing: ArchiveListing;
  try {
    if (startsWith(head, Buffer.from("PK\x03\x04", "latin1")) || startsWith(head, Buffer.from("PK\x05\x06", "latin1"))) {
      listing = await zipListing(file, true);
    } else if (startsWith(head, Buffer.from("Rar!\x1a\x07", "latin1"))) {
      listing = await rarListing(file, wasm);
    } else if (head[0] === 0x1f && head[1] === 0x8b) {
      const data = gunzipSync(fs.readFileSync(file), { maxOutputLength: 200 * 1024 * 1024 });
      listing = { names: isTar(data) ? tarNames(data) : [], encrypted: false, nested: [] };
    } else if (isTar(head)) {
      listing = { names: tarNames(fs.readFileSync(file)), encrypted: false, nested: [] };
    } else {
      return null;
    }
  } catch {
    return "archiveUnreadable";
  }
  if (listing.encrypted) return "archiveEncrypted";
  if (listing.names.some(dangerousName)) return "archiveExecutable";
  for (const inner of listing.nested) {
    const innerName = inner.name.toLowerCase();
    try {
      const nested = await zipListing(inner.data, false);
      if (OOXML.has(suffix(innerName))) {
        if (nested.names.some((entry) => /vbaproject\.bin$/i.test(entry))) return "macro";
        continue;
      }
      if (nested.encrypted) return "archiveEncrypted";
      if (nested.names.some(dangerousName)) return "archiveExecutable";
    } catch {
      if (!OOXML.has(suffix(innerName))) return "archiveUnreadable";
    }
  }
  void name;
  return null;
}

/** 扫描单个文件；返回拦截原因或 null。relativePath 用于按扩展名补充判断。 */
export async function scanFile(file: string, relativePath: string, context: ScanContext, wasm: () => ArrayBuffer): Promise<ScanReason | null> {
  const name = relativePath.split("/").pop() ?? relativePath;
  if (BIDI.test(relativePath)) return "bidi";
  const ext = suffix(name);
  const head = readHead(file);
  if (head.subarray(0, EICAR.length).toString("latin1") === EICAR) return "eicar";
  if (EXECUTABLE_MAGIC.some((magic) => startsWith(head, magic))) return "executable";
  if (context === "site") return null;

  if (startsWith(head, Buffer.from("#!", "latin1"))) return "script";
  if (DISK_IMAGES.has(ext)) return "diskImage";
  if (UNSCANNABLE_ARCHIVES.has(ext) || startsWith(head, Buffer.from("7z\xbc\xaf\x27\x1c", "latin1"))
    || startsWith(head, Buffer.from("MSCF", "latin1"))) return "archiveUnsupported";
  if (startsWith(head, OLE)) return hasMacroOle(fs.readFileSync(file)) ? "macro" : null;
  if (startsWith(head, Buffer.from("%PDF", "latin1"))) return pdfIsActive(fs.readFileSync(file)) ? "pdfActive" : null;
  if (OOXML.has(ext) && startsWith(head, Buffer.from("PK", "latin1"))) {
    try {
      const listing = await zipListing(file, false);
      return listing.names.some((entry) => /vbaproject\.bin$/i.test(entry)) ? "macro" : null;
    } catch {
      return "archiveUnreadable";
    }
  }
  const archiveReason = await scanArchive(file, name, head, wasm);
  if (archiveReason) return archiveReason;
  if ([".html", ".htm", ".xhtml", ".shtml", ".svg", ".mht", ".mhtml", ".xml", ".hta"].includes(ext)
    || /^\s*<(?:!doctype html|html|svg)\b/i.test(head.toString("utf8"))) {
    if (ACTIVE_HTML.test(fs.readFileSync(file, "utf8"))) return "activeHtml";
  }
  return null;
}

// ---------------------------------------------------------------- ClamAV（可选）

interface ClamdTarget {
  path?: string;
  host?: string;
  port?: number;
}

export function clamdTarget(env: NodeJS.ProcessEnv = process.env): ClamdTarget | null {
  if (env.HOSTPAGES_CLAMD_SOCKET) return { path: env.HOSTPAGES_CLAMD_SOCKET };
  if (env.HOSTPAGES_CLAMD_HOST) return { host: env.HOSTPAGES_CLAMD_HOST, port: Number(env.HOSTPAGES_CLAMD_PORT ?? 3310) };
  return null;
}

/** clamd INSTREAM 协议；返回检测到的病毒名或 null。连接失败抛出错误。 */
export function clamdScan(target: ClamdTarget, file: string, timeoutMs = 60_000): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const socket = target.path ? net.createConnection(target.path) : net.createConnection(target.port!, target.host);
    let reply = "";
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("clamd timeout")));
    socket.on("error", reject);
    socket.on("data", (chunk) => { reply += chunk.toString(); });
    socket.on("end", () => {
      const text = reply.replace(/\0/g, "").trim();
      if (/:\s*OK$/.test(text)) resolve(null);
      else if (/FOUND$/.test(text)) resolve(text.replace(/^.*?:\s*/, "").replace(/\s*FOUND$/, ""));
      else reject(new Error("clamd: " + text));
    });
    socket.on("connect", async () => {
      socket.write("zINSTREAM\0");
      for await (const chunk of fs.createReadStream(file, { highWaterMark: 64 * 1024 })) {
        const size = Buffer.alloc(4);
        size.writeUInt32BE((chunk as Buffer).length, 0);
        if (!socket.write(Buffer.concat([size, chunk as Buffer]))) await new Promise((next) => socket.once("drain", next));
      }
      socket.write(Buffer.alloc(4));
    });
  });
}

// ---------------------------------------------------------------- 目录扫描

function walk(root: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...walk(root, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

export interface Scanner {
  /** 扫描目录中的全部文件，发现问题时抛出 422，并通过 onBlocked 记录（审计日志）。 */
  scanTree(root: string, context: ScanContext, actorId?: number): Promise<void>;
}

export function createScanner(options: {
  wasm: () => ArrayBuffer;
  clamd: ClamdTarget | null;
  onBlocked: (finding: Finding, context: ScanContext, actorId?: number) => void;
}): Scanner {
  return {
    async scanTree(root, context, actorId) {
      for (const relative of walk(root)) {
        const file = path.join(root, ...relative.split("/"));
        if (!fs.existsSync(file)) continue;
        let finding: Finding | null = null;
        const reason = await scanFile(file, relative, context, options.wasm);
        if (reason) finding = { path: relative, reason };
        else if (options.clamd) {
          let virus: string | null;
          try {
            virus = await clamdScan(options.clamd, file);
          } catch (error) {
            console.error("clamd scan failed", error);
            abort(503, "安全扫描服务暂不可用，请稍后重试");
          }
          if (virus) finding = { path: relative, reason: "malware", detail: virus };
        }
        if (finding) {
          options.onBlocked(finding, context, actorId);
          abort(422, `安全扫描未通过：${finding.path}（${REASONS[finding.reason].zh}${finding.detail ? `：${finding.detail}` : ""}）`);
        }
      }
    },
  };
}

