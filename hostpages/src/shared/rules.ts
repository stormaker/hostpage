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
