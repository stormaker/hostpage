/** 签名 Cookie 会话（替代 Flask 会话）以及站点资源只读凭证。 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface OAuthAttempt {
  verifier: string;
  state: string;
  expires: number;
}

export interface SessionData {
  uid?: number;
  epoch?: number;
  sid?: string;
  expires?: number;
  csrf?: string;
  permanent?: boolean;
  oauth_client?: OAuthAttempt;
  /** 已验证访问密码的分享：token → 验证时的 revision。 */
  shares?: Record<string, number>;
  /** 已验证访问密码的网站：slug → 密码指纹。 */
  sites?: Record<string, string>;
}

export interface Identity {
  uid?: number;
  epoch?: number;
  sid?: string;
  expires?: number;
}

export class Signer {
  readonly #key: string;
  readonly #salt: string;

  constructor(key: string, salt: string) {
    this.#key = key;
    this.#salt = salt;
  }

  #signature(payload: string): Buffer {
    return createHmac("sha256", this.#key).update(this.#salt + "." + payload).digest();
  }

  dumps(value: unknown): string {
    const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    return payload + "." + this.#signature(payload).toString("base64url");
  }

  loads<T>(value: string | undefined): T | null {
    if (!value) return null;
    const dot = value.lastIndexOf(".");
    if (dot <= 0) return null;
    const payload = value.slice(0, dot);
    const supplied = Buffer.from(value.slice(dot + 1), "base64url");
    const expected = this.#signature(payload);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
    try {
      const data: unknown = JSON.parse(Buffer.from(payload, "base64url").toString());
      return typeof data === "object" && data !== null && !Array.isArray(data) ? data as T : null;
    } catch {
      return null;
    }
  }
}

export class Session {
  data: SessionData;
  modified = false;
  readonly existed: boolean;

  constructor(data: SessionData | null) {
    this.data = data ?? {};
    this.existed = data !== null;
  }

  update(values: Partial<SessionData>): void {
    Object.assign(this.data, values);
    this.modified = true;
  }

  delete(key: keyof SessionData): void {
    if (key in this.data) {
      delete this.data[key];
      this.modified = true;
    }
  }

  clear(): void {
    this.data = {};
    this.modified = true;
  }
}

export function parseCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const pair of (header ?? "").split(";")) {
    const index = pair.indexOf("=");
    if (index < 0) continue;
    const name = pair.slice(0, index).trim();
    if (name && !cookies.has(name)) {
      try {
        cookies.set(name, decodeURIComponent(pair.slice(index + 1).trim()));
      } catch {
        // 忽略无法解码的 Cookie。
      }
    }
  }
  return cookies;
}

export interface CookieOptions {
  path: string;
  expires?: number;
  maxAge?: number;
  sameSite: "Lax" | "None" | "Strict";
}

export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path}`, "Secure", "HttpOnly",
    `SameSite=${options.sameSite}`];
  if (options.expires !== undefined) parts.push(`Expires=${new Date(options.expires * 1000).toUTCString()}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  return parts.join("; ");
}
