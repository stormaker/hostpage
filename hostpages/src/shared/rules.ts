/** 服务端与前端共用的网盘规则。 */

/** 可执行程序、脚本、安装包和快捷方式。按最后一个扩展名判断，忽略大小写及结尾的点和空格。 */
export const BLOCKED_SUFFIXES: ReadonlySet<string> = new Set([
  ".exe", ".com", ".bat", ".cmd", ".msi", ".msp", ".msix", ".appx", ".scr", ".pif", ".cpl",
  ".dll", ".sys", ".drv", ".ocx", ".efi", ".sh", ".bash", ".zsh", ".csh", ".ksh", ".fish",
  ".command", ".ps1", ".psm1", ".psd1", ".vbs", ".vbe", ".js", ".jse", ".mjs", ".cjs", ".wsf",
  ".wsh", ".hta", ".jar", ".class", ".apk", ".xapk", ".aab", ".ipa", ".app", ".dmg", ".pkg",
  ".mpkg", ".deb", ".rpm", ".run", ".bin", ".elf", ".so", ".dylib", ".appimage", ".py", ".pyc",
  ".pyw", ".pl", ".rb", ".php", ".lnk", ".url", ".reg", ".inf", ".scf", ".gadget", ".workflow",
]);

export const PASSWORD_MIN = 4;
export const PASSWORD_MAX = 64;
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 2000;

export function suffix(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function blockedName(name: string): boolean {
  const trimmed = name.replace(/[ .]+$/, "");
  return !trimmed || BLOCKED_SUFFIXES.has(suffix(trimmed));
}

/** 网站可发布的文件类型（扩展名 → Content-Type）。 */
export const SITE_MIME: Readonly<Record<string, string>> = {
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

/** 网站上传时自动跳过的文件：隐藏文件或目录（如 .DS_Store、.git）以及 macOS 的 __MACOSX。 */
export function isJunkPath(path: string): boolean {
  return path.replace(/\\/g, "/").split("/").some((part) => part.startsWith(".") || part === "__MACOSX");
}

export function isSiteFile(path: string): boolean {
  return Object.hasOwn(SITE_MIME, suffix(path));
}
