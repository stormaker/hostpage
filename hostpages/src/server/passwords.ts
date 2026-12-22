/** 访问密码：scrypt 哈希用于校验，AES-256-GCM 加密副本供所有者和管理员查看。网站与网盘共用。 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { PASSWORD_MAX, PASSWORD_MIN } from "../shared/rules.ts";
import { abort } from "./http.ts";

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$32768$8$1$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyPassword(stored: string, password: string): boolean {
  const [scheme, n, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
  });
  return timingSafeEqual(actual, expected);
}

/**
 * 访问密码的可解密副本（AES-256-GCM），仅用于所有者和管理员在管理台查看、复制。
 * 访客验证始终只比对 scrypt 哈希。
 */
export function passwordKey(secretKey: string): Buffer {
  return createHmac("sha256", secretKey).update("hostpages-drive-password-v1").digest();
}

export function sealPassword(key: Buffer, password: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

export function openPassword(key: Buffer, sealed: string | null): string | null {
  const [version, iv, tag, data] = (sealed ?? "").split(".");
  if (version !== "v1" || !iv || !tag || data === undefined) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function passwordField(value: unknown): string {
  if (typeof value !== "string" || value !== value.trim() || [...value].length < PASSWORD_MIN || [...value].length > PASSWORD_MAX) {
    abort(422, `访问密码需为 ${PASSWORD_MIN}–${PASSWORD_MAX} 位，且首尾不能有空格`);
  }
  return hashPassword(value);
}

/** 密码哈希的指纹，用于记住已解锁的访客；修改密码（即使相同明文）后指纹变化。 */
export function passwordFingerprint(hash: string): string {
  return createHash("sha256").update(hash).digest("base64url").slice(0, 22);
}
