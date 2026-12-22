/** 静态文件 MIME 与文件响应（含单段 Range）。 */
import fs from "node:fs";
import { Readable } from "node:stream";

export const MIME: Record<string, string> = {
  ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
  ".txt": "text/plain", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".wasm": "application/wasm", ".webmanifest": "application/manifest+json",
};

export { suffix } from "../shared/rules.ts";

export function withCharset(mime: string): string {
  return mime.startsWith("text/") || mime === "application/json" || mime === "application/manifest+json"
    ? mime + "; charset=utf-8" : mime;
}

/** RFC 6266 附件文件名，兼容中文。 */
export function attachment(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, "_") || "download";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function fileStream(file: string, start?: number, end?: number): ReadableStream {
  return Readable.toWeb(fs.createReadStream(file, { start, end })) as unknown as ReadableStream;
}

export function sendFile(request: Request, file: string, headers: Record<string, string>, options: { range?: boolean } = {}): Response {
  const stat = fs.statSync(file);
  const head = request.method === "HEAD";
  const base = { ...headers, "Accept-Ranges": options.range ? "bytes" : "none" };
  const range = options.range ? request.headers.get("range") : null;
  const match = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (match && (match[1] || match[2])) {
    let start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]));
    let end = match[1] && match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${stat.size}` } });
    }
    start = Math.max(0, start);
    end = Math.max(start, end);
    return new Response(head ? null : fileStream(file, start, end), {
      status: 206,
      headers: { ...base, "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${stat.size}` },
    });
  }
  return new Response(head || stat.size === 0 ? null : fileStream(file), {
    status: 200, headers: { ...base, "Content-Length": String(stat.size) },
  });
}

/** 递归列出目录中的文件（相对路径，POSIX 分隔符，按路径排序）。 */
export function listFiles(root: string): { path: string; size: number }[] {
  const entries: { path: string; size: number }[] = [];
  const walk = (folder: string, prefix: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) walk(folder + "/" + entry.name, relative + "/");
      else if (entry.isFile()) entries.push({ path: relative, size: fs.statSync(folder + "/" + entry.name).size });
    }
  };
  walk(root, "");
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function treeSize(root: string): number {
  if (!fs.existsSync(root)) return 0;
  return listFiles(root).reduce((sum, entry) => sum + entry.size, 0);
}
