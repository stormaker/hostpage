/**
 * 接口错误提示的英文版。服务端以中文书写提示；请求头 X-HostPages-Lang: en 时按此表返回英文。
 * 未收录的提示原样返回（新增 abort 文案时请同步补充，测试会检查覆盖）。
 */

export const EXACT: Record<string, string> = {
  "MES 返回的用户身份无法验证": "Yihe MES returned an identity that could not be verified.",
  "OAuth2 授权参数不正确": "Invalid OAuth2 authorization parameters.",
  "上传中断，请重试": "Upload interrupted. Please try again.",
  "上传内容无法解析": "The upload could not be read.",
  "上传内容超过 100 MiB": "The upload exceeds 100 MiB.",
  "会话校验失败，请刷新后重试": "Session check failed. Please refresh and try again.",
  "分享不存在或已取消": "This share does not exist or is no longer available.",
  "分享设置有误": "Invalid sharing setting.",
  "单个文件请直接下载": "Single files can be downloaded directly.",
  "单文件上传仅支持一个文件": "Single-file upload accepts exactly one file.",
  "单文件发布仅支持一个 HTML 文件": "Single-file publishing accepts exactly one HTML file.",
  "存储空间不足，请联系管理员": "Not enough storage space. Please contact an administrator.",
  "密码错误次数过多，请 10 分钟后再试": "Too many incorrect attempts. Please try again in 10 minutes.",
  "已被管理员下架，无法修改": "Suspended by an administrator and can't be changed.",
  "已被管理员下架，请联系管理员处理": "Suspended by an administrator. Please contact an administrator.",
  "当前状态不支持此操作": "This action isn't available in the current status.",
  "文件不存在": "File not found.",
  "文件夹根目录必须有非空的 index.html": "The folder must contain a non-empty index.html at its root.",
  "暂时无法生成分享链接，请重试": "Couldn't generate a share link. Please try again.",
  "暂时无法生成短链接，请重试": "Couldn't generate a short link. Please try again.",
  "暂时无法联系壹禾MES": "Yihe MES can't be reached right now.",
  "暂时无法读取壹禾MES 用户，请稍后重试": "Yihe MES users can't be loaded right now. Please try again later.",
  "服务器内部错误": "Internal server error.",
  "正在处理另一个上传，请稍后重试": "Another upload is in progress. Please try again shortly.",
  "每次上传最多 100 MiB": "Each upload is limited to 100 MiB.",
  "用户不存在": "User not found.",
  "用户搜索条件无效": "Invalid user search.",
  "用户角色、状态或权限设置有误": "Invalid role, status or permission.",
  "用户角色或权限设置有误": "Invalid role or permission.",
  "短链接格式无效，请重新生成": "Invalid short link. Please generate a new one.",
  "网站上线后可下载二维码": "The QR code is available once the site is published.",
  "网站不存在": "Site not found.",
  "网站已被管理员下架，无法修改访问密码": "The site is suspended by an administrator; its password can't be changed.",
  "网站当前状态不支持此操作": "This action isn't available for the site's current status.",
  "网站状态已变更，请刷新后重试": "The site has changed. Please refresh and try again.",
  "网页不存在或已下线": "This page does not exist or is no longer available.",
  "至少需要保留一位启用的管理员": "At least one active administrator is required.",
  "表单字段过长": "A form field is too long.",
  "访问密码不正确": "Incorrect password.",
  "该 MES 账号已添加": "This MES account has already been added.",
  "该壹禾MES 用户不存在或已停用，请重新选择": "This Yihe MES user doesn't exist or is disabled. Please choose another.",
  "该网址已被使用，请换一个短链接": "This address is taken. Please choose another short link.",
  "请先登录壹禾MES": "Please sign in to Yihe MES first.",
  "请先输入访问密码": "Please enter the password first.",
  "请先通过壹禾MES 登录": "Please sign in with Yihe MES.",
  "请提交 JSON 对象": "Please send a JSON object.",
  "请求内容过大": "The request is too large.",
  "请求来源不允许": "Request origin not allowed.",
  "请输入有效的 MES 用户 ID": "Please enter a valid MES user ID.",
  "请选择 HTML 文件或静态项目文件夹": "Please choose an HTML file or a static project folder.",
  "请选择一个文件或一个文件夹": "Please choose a file or a folder.",
  "请选择要上传的文件": "Please choose files to upload.",
  "账号没有发布权限": "This account doesn't have publishing permission.",
  "需要管理员权限": "Administrator permission required.",
  "文件路径无效（各级名称不能以 . 开头或包含控制字符）": "Invalid file path (names can't start with \".\" or contain control characters).",
  "网站已被管理员下架，无法修改": "The site is suspended by an administrator and can't be changed.",
  "该文件不是可在线编辑的文本文件": "This file type can't be edited online.",
  "文件过大，无法在线编辑（最大 900 KiB）": "The file is too large to edit online (900 KiB max).",
  "文件不是 UTF-8 文本，无法在线编辑": "The file isn't UTF-8 text and can't be edited online.",
  "请提交文件内容": "Please provide the file content.",
  "新路径与原路径相同": "The new path is the same as the current one.",
  "目标路径已存在同名文件或文件夹": "A file or folder already exists at the target path.",
  "不能删除首页 index.html": "The home page index.html can't be deleted.",
  "存在重复的文件路径": "Duplicate file path.",
  "查询条件无效": "Invalid query.",
  "安全扫描服务暂不可用，请稍后重试": "The security scanning service is unavailable. Please try again later.",
  "请上传一个 zip 或 rar 压缩包": "Please upload a single zip or rar archive.",
  "压缩包中没有可发布的网页文件": "The archive contains no publishable web files.",
  "压缩包包含不安全的路径": "The archive contains an unsafe path.",
  "压缩包内存在重复的文件路径": "The archive contains duplicate file paths.",
  "压缩包已损坏或无法读取": "The archive is damaged or can't be read.",
  "不支持加密的压缩包": "Password-protected archives aren't supported.",
  "不支持分卷压缩包": "Multi-volume archives aren't supported.",
  "解压后的内容超过 100 MiB": "The extracted content exceeds 100 MiB.",
  "仅支持 zip 和 rar 压缩包": "Only zip and rar archives are supported.",
  "无法保存上传文件": "The uploaded file couldn't be saved.",
};

import { REASONS } from "./scanner.ts";

const REASON_EN = new Map<string, string>(Object.values(REASONS).map((reason) => [reason.zh, reason.en]));

function scanReason(text: string): string {
  const index = text.indexOf("：");
  const [reason, detail] = index >= 0 ? [text.slice(0, index), text.slice(index + 1)] : [text, ""];
  return (REASON_EN.get(reason) ?? reason) + (detail ? `: ${detail}` : "");
}

const LABELS: Record<string, string> = { 网站名称: "site name", 名称: "name", 备注名称: "display name" };

const PATTERNS: [RegExp, (...groups: string[]) => string][] = [
  [/^一次最多上传 (\d+) 个文件$/, (count) => `You can upload up to ${count} files at a time.`],
  [/^不支持的文件名或路径：(.*)（不能以 \. 开头或包含控制字符）$/s,
    (name) => `Unsupported file name or path: ${name} (names can't start with "." or contain control characters).`],
  [/^不支持的静态文件或路径：(.*)$/s, (name) => `Unsupported static file or path: ${name}`],
  [/^文件内容为可执行程序或脚本，已拒绝：(.*)$/s, (name) => `Rejected because the file is an executable or script: ${name}`],
  [/^网盘不接收可执行文件或脚本：(.*)$/s, (name) => `Executables and scripts aren't allowed in Drive: ${name}`],
  [/^访问密码需为 (\d+)–(\d+) 位，且首尾不能有空格$/,
    (min, max) => `Passwords must be ${min}–${max} characters with no leading or trailing spaces.`],
  [/^请输入有效的(.+)（最多 (\d+) 字）$/, (label, max) => `Please enter a valid ${LABELS[label!] ?? label} (up to ${max} characters).`],
  [/^请选择一个文件或一个文件夹（最多 (\d+) 个文件）$/, (count) => `Please choose a file or a folder (up to ${count} files).`],
  [/^安全扫描未通过：(.*)（([^（）]+)）$/s, (file, reason) => `Security scan failed: ${file} (${scanReason(reason!)}).`],
];

export type Lang = "zh" | "en";

export function requestLang(header: string | undefined): Lang {
  return header?.trim().toLowerCase() === "en" ? "en" : "zh";
}

export function localize(message: string, lang: Lang): string {
  if (lang === "zh") return message;
  if (Object.hasOwn(EXACT, message)) return EXACT[message]!;
  for (const [pattern, render] of PATTERNS) {
    const match = pattern.exec(message);
    if (match) return render(...match.slice(1));
  }
  return message;
}
