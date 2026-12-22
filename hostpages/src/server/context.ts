/** 应用配置、共享服务和 Hono 上下文类型。 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "hono";
import { Database } from "./db.ts";
import { Session, Signer } from "./session.ts";
import type { Scanner } from "./scanner.ts";
import type { AccessEntry } from "./accessLog.ts";

export const MAX_BYTES = 100 * 1024 * 1024;
export const MAX_FILES = 2000;
export const SESSION_SECONDS = 3600;
export const SESSION_COOKIE = "__Secure-hostpages-v3";
export const ASSET_COOKIE = "__Secure-hostpages-assets";

export interface MesIdentity {
  id: number;
  role: string;
  name: string;
  employeeNo: string;
}

export interface MesAccount {
  id: number;
  name: string;
  employee_no: string;
}

export interface MesServices {
  /** 用 MES 登录令牌换取身份，令牌无效返回 null。 */
  identity(bearer: string): Promise<MesIdentity | null>;
  search(query: string, offset: number): Promise<{ rows: MesAccount[]; hasMore: boolean }>;
  get(id: number): Promise<MesAccount | null>;
}

export interface Config {
  data: string;
  origin: string;
  secretKey: string;
  storageLimit: number;
  oauthClientSecret?: string;
  mesMeUrl: string;
  mesDirectoryDsn: string;
  staticDir: string;
}

export interface Services {
  config: Config;
  db: Database;
  sessionSigner: Signer;
  assetSigner: Signer;
  mes: MesServices;
  /** 网站访问与下载记录。 */
  logAccess: (c: Ctx, entry: AccessEntry) => void;
  /** 文件安全扫描。 */
  scanner: Scanner;
  /** 发布与网盘上传共享的存储锁（单进程）。 */
  storageLock: { busy: boolean };
}

export type AppEnv = { Variables: { session: Session; sitePage: boolean } };
export type Ctx = Context<AppEnv>;

/** 读取或原子创建 session.key。会话签名和 OAuth 客户端密钥均由它派生。 */
export function loadSecretKey(data: string): string {
  const key = path.join(data, "session.key");
  if (!fs.existsSync(key)) {
    const candidate = path.join(data, ".session-key-" + randomBytes(12).toString("hex"));
    try {
      fs.writeFileSync(candidate, randomBytes(48).toString("hex"), { mode: 0o600, flag: "wx" });
      try {
        fs.linkSync(candidate, key);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } finally {
      fs.rmSync(candidate, { force: true });
    }
  }
  return fs.readFileSync(key, "utf8");
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const data = path.resolve(overrides.data ?? process.env.HOSTPAGES_DATA ?? ".data");
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  for (const folder of ["releases", "drive"]) fs.mkdirSync(path.join(data, folder), { recursive: true, mode: 0o700 });
  const origin = (overrides.origin ?? process.env.HOSTPAGES_ORIGIN ?? "https://mes.yhrepeat.com").replace(/\/+$/, "");
  return {
    data,
    origin,
    secretKey: overrides.secretKey ?? loadSecretKey(data),
    storageLimit: overrides.storageLimit ?? Number(process.env.HOSTPAGES_STORAGE_BYTES ?? 2 * 1024 ** 3),
    oauthClientSecret: overrides.oauthClientSecret ?? (process.env.HOSTPAGES_OAUTH_CLIENT_SECRET || undefined),
    mesMeUrl: overrides.mesMeUrl ?? process.env.HOSTPAGES_MES_ME_URL ?? origin + "/api/v1/auth/me",
    mesDirectoryDsn: overrides.mesDirectoryDsn ?? process.env.HOSTPAGES_MES_DIRECTORY_DSN
      ?? "host=/var/run/postgresql dbname=yihe_mes user=hostpages",
    staticDir: overrides.staticDir ?? process.env.HOSTPAGES_STATIC
      ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "static"),
  };
}
