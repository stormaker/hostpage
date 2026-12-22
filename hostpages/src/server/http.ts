/** HTTP 错误与通用请求校验。 */

export const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
  409: "Conflict", 413: "Request Entity Too Large", 422: "Unprocessable Entity", 429: "Too Many Requests",
  500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 507: "Insufficient Storage",
};

export class HttpError extends Error {
  readonly status: number;
  /** 机器可读的错误代码，供对外页面按语言显示提示。 */
  readonly code?: string;
  constructor(status: number, message?: string, code?: string) {
    super(message ?? STATUS_TEXT[status] ?? "Error");
    this.status = status;
    this.code = code;
  }
}

export function abort(status: number, message?: string, code?: string): never {
  throw new HttpError(status, message, code);
}

export type JsonObject = Record<string, unknown>;

const JSON_LIMIT = 1024 * 1024;

/** 读取请求体文本，超过上限返回 413。 */
export async function readText(request: Request, limit = JSON_LIMIT): Promise<string> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) abort(413, "请求内容过大");
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) abort(413, "请求内容过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function jsonFields(request: Request): Promise<JsonObject> {
  let data: unknown;
  try {
    data = JSON.parse(await readText(request));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    data = null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) abort(422, "请提交 JSON 对象");
  return data as JsonObject;
}

export function textField(value: unknown, length: number, label: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  // 按 Unicode 码点计数，中文和 emoji 各算一个字。
  if (!text || [...text].length > length) abort(422, `请输入有效的${label}（最多 ${length} 字）`);
  return text;
}

export function isSafeInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

/** 校验站点或网盘中的相对路径，返回各级名称；不合法返回 null。 */
export function safeParts(value: string | null | undefined): string[] | null {
  if (!value || [...value].length > 500 || value.includes("\\")) return null;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 32 || code === 127) return null;
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part.startsWith(".") || Buffer.byteLength(part) > 200)) return null;
  return parts;
}

export function now(): number {
  return Math.floor(Date.now() / 1000);
}
