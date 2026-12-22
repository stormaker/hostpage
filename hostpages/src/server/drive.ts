/**
 * 网盘模式：上传非可执行文件或文件夹，可设置访问密码，生成分享链接。
 * 持有链接即可打开分享；设置了密码的需先验证。所有者和管理员免密。
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { Hono } from "hono";
import { audit, csrfToken, currentUser, requireUser, token as randomToken, type User } from "./auth.ts";
import { MAX_FILES, type AppEnv, type Ctx, type Services } from "./context.ts";
import { attachment, listFiles, sendFile } from "./files.ts";
import { PASSWORD_MAX, PASSWORD_MIN, blockedName } from "../shared/rules.ts";
import { HttpError, abort, jsonFields, now, safeParts, textField } from "./http.ts";
import { qrPng, storageGuard, withStorageLock } from "./sites.ts";
import { receiveUpload, syncDirectory, syncTree } from "./upload.ts";
import { createZip } from "./zip.ts";

export const SHARE_TOKEN = /^[A-Za-z0-9_-]{12}$/;
const FAILURE_WINDOW = 600;
const FAILURES_PER_CLIENT = 10;
const FAILURES_PER_SHARE = 100;
const REMEMBERED_SHARES = 30;

/** PE、ELF、Mach-O（含通用二进制和 Java class）以及 #! 脚本。 */
const EXECUTABLE_MAGIC = [
  [0x4d, 0x5a], [0x7f, 0x45, 0x4c, 0x46], [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe], [0x23, 0x21],
].map((bytes) => Buffer.from(bytes));

interface DriveRow {
  id: number;
  owner_id: number;
  token: string;
  storage: string;
  name: string;
  kind: "file" | "folder";
  size: number;
  files: number;
  password_hash: string | null;
  password_secret: string | null;
  shared: number;
  state: "active" | "suspended";
  revision: number;
  created_at: string;
  updated_at: string;
  login: string;
}

export function isExecutable(head: Buffer): boolean {
  return EXECUTABLE_MAGIC.some((magic) => head.subarray(0, magic.length).equals(magic));
}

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

function passwordField(value: unknown): string {
  if (typeof value !== "string" || value !== value.trim() || [...value].length < PASSWORD_MIN || [...value].length > PASSWORD_MAX) {
    abort(422, `访问密码需为 ${PASSWORD_MIN}–${PASSWORD_MAX} 位，且首尾不能有空格`);
  }
  return hashPassword(value);
}

export function registerDrive(app: Hono<AppEnv>, services: Services): void {
  const { db, config } = services;
  const driveRoot = path.join(config.data, "drive");
  const sealKey = passwordKey(config.secretKey);

  function itemView(row: DriveRow) {
    return {
      id: row.id, owner_id: row.owner_id, login: row.login, name: row.name, kind: row.kind, size: row.size,
      files: row.files, state: row.state, created_at: row.created_at, updated_at: row.updated_at,
      shared: Boolean(row.shared), protected: Boolean(row.password_hash),
      // 仅返回给所有者和管理员（管理接口均已按此过滤）。旧数据只有哈希时为 null。
      password: row.password_hash ? openPassword(sealKey, row.password_secret) : null,
      url: `${config.origin}/link/_share/${row.token}`, qr_url: `/link/_api/drive/${row.id}/qr.png`,
    };
  }

  function itemRecord(itemId: number, user: User, ownerOnly = false): DriveRow {
    const row = db.get<DriveRow>("SELECT d.*,u.login FROM drive_items d JOIN users u ON d.owner_id=u.id WHERE d.id=?", itemId);
    if (!row || ((ownerOnly || user.role !== "admin") && row.owner_id !== user.id)) abort(404, "文件不存在");
    return row;
  }

  function newToken(): string {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = randomToken(9);
      if (SHARE_TOKEN.test(candidate) && !db.get("SELECT 1 FROM drive_items WHERE token=?", candidate)) return candidate;
    }
    abort(503, "暂时无法生成分享链接，请重试");
  }

  function cleanupOrphans(): void {
    const active = new Set(db.all<{ storage: string }>("SELECT storage FROM drive_items").map((row) => row.storage));
    for (const child of fs.readdirSync(driveRoot)) {
      const target = path.join(driveRoot, child);
      if (!active.has(child) && Date.now() / 1000 - fs.statSync(target).ctimeMs / 1000 > 600) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }

  // ---- 管理台 ----

  app.get("/link/_api/drive", (c) => {
    const user = requireUser(c, services);
    const rows = db.all<DriveRow>(`SELECT d.*,u.login FROM drive_items d JOIN users u ON d.owner_id=u.id
      WHERE (?='admin' OR d.owner_id=?) ORDER BY d.updated_at DESC,d.id DESC`, user.role, user.id);
    return c.json({ items: rows.map(itemView) });
  });

  app.post("/link/_api/drive", (c) => {
    requireUser(c, services, { publish: true });
    return withStorageLock(services, async () => {
      cleanupOrphans();
      storageGuard(services);
      const storage = randomBytes(24).toString("hex");
      const root = path.join(driveRoot, storage);
      fs.mkdirSync(root, { mode: 0o750 });
      let committed = false;
      try {
        let received = 0;
        const upload = await receiveUpload(c.req.raw, root, {
          target(filename, fields) {
            const mode = fields.get("mode");
            if (mode !== "file" && mode !== "folder") abort(422, "请选择一个文件或一个文件夹");
            received += 1;
            if (mode === "file" && received > 1) abort(422, "单文件上传仅支持一个文件");
            const name = mode === "file" ? filename.replace(/\\/g, "/").split("/").pop() ?? "" : filename;
            const parts = safeParts(name);
            if (!parts) abort(422, `不支持的文件名或路径：${name}（不能以 . 开头或包含控制字符）`);
            if (blockedName(parts.at(-1)!)) abort(422, `网盘不接收可执行文件或脚本：${name}`);
            return parts;
          },
          inspect(filename, head) {
            if (isExecutable(head)) throw new HttpError(422, `文件内容为可执行程序或脚本，已拒绝：${filename}`);
          },
        });
        const { fields, files, total } = upload;
        const mode = fields.get("mode");
        if (!files.length || (mode !== "file" && mode !== "folder")) {
          abort(422, `请选择一个文件或一个文件夹（最多 ${MAX_FILES} 个文件）`);
        }
        const shared = fields.get("shared") ?? "1";
        if (shared !== "0" && shared !== "1") abort(422, "分享设置有误");
        const password = fields.get("password") ?? "";
        const passwordHash = password ? passwordField(password) : null;
        const passwordSecret = password ? sealPassword(sealKey, password) : null;
        const name = textField(fields.get("name"), 100, "名称");
        syncTree(root);
        syncDirectory(driveRoot);
        const { itemId, actor } = db.write(() => {
          const actor = requireUser(c, services, { publish: true });
          const itemId = db.run(`INSERT INTO drive_items(owner_id,token,storage,name,kind,size,files,password_hash,
            password_secret,shared,state) VALUES(?,?,?,?,?,?,?,?,?,?,'active')`, actor.id, newToken(), storage, name, mode,
          total, files.length, passwordHash, passwordSecret, Number(shared)).lastId;
          audit(db, c.get("session"), "drive_upload", itemId);
          return { itemId, actor };
        });
        committed = true;
        return c.json({ item: itemView(itemRecord(itemId, actor)) }, 201);
      } finally {
        if (!committed) fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  app.patch("/link/_api/drive/:id{[0-9]+}", async (c) => {
    const itemId = Number(c.req.param("id"));
    const body = await jsonFields(c.req.raw);
    // scrypt 较慢，放在事务外计算。
    const newHash = "password" in body && body.password ? passwordField(body.password) : null;
    const newSecret = newHash ? sealPassword(sealKey, body.password as string) : null;
    const user = db.write(() => {
      const user = requireUser(c, services, { publish: true });
      const row = itemRecord(itemId, user, true);
      if (row.state === "suspended") abort(409, "已被管理员下架，无法修改");
      const name = "name" in body ? textField(body.name, 100, "名称") : row.name;
      const shared = body.shared ?? Boolean(row.shared);
      if (typeof shared !== "boolean") abort(422, "分享设置有误");
      const passwordHash = "password" in body ? newHash : row.password_hash;
      const passwordSecret = "password" in body ? newSecret : row.password_secret;
      const bump = Number(shared !== Boolean(row.shared) || "password" in body);
      db.run(`UPDATE drive_items SET name=?,shared=?,password_hash=?,password_secret=?,revision=revision+?,
        updated_at=CURRENT_TIMESTAMP WHERE id=?`, name, Number(shared), passwordHash, passwordSecret, bump, itemId);
      audit(db, c.get("session"), "drive_update", itemId);
      return user;
    });
    return c.json({ item: itemView(itemRecord(itemId, user)) });
  });

  app.delete("/link/_api/drive/:id{[0-9]+}", (c) => {
    const itemId = Number(c.req.param("id"));
    const row = db.write(() => {
      const user = requireUser(c, services);
      const row = itemRecord(itemId, user);
      if (user.role !== "admin") {
        if (!user.can_publish) abort(403, "账号没有发布权限");
        if (row.state === "suspended") abort(409, "已被管理员下架，请联系管理员处理");
      }
      db.run("DELETE FROM drive_items WHERE id=?", itemId);
      audit(db, c.get("session"), "drive_delete", itemId);
      return row;
    });
    fs.rmSync(path.join(driveRoot, row.storage), { recursive: true, force: true });
    return c.json({ deleted: itemId });
  });

  app.post("/link/_api/drive/:id{[0-9]+}/:action", (c) => {
    const itemId = Number(c.req.param("id"));
    const transitions: Record<string, [string, string]> = { suspend: ["active", "suspended"], unlock: ["suspended", "active"] };
    const action = c.req.param("action");
    const transition = Object.hasOwn(transitions, action) ? transitions[action] : undefined;
    if (!transition) abort(404);
    const user = db.write(() => {
      const user = requireUser(c, services, { admin: true });
      const row = itemRecord(itemId, user);
      if (row.state !== transition[0]) abort(409, "当前状态不支持此操作");
      db.run("UPDATE drive_items SET state=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        transition[1], itemId);
      audit(db, c.get("session"), "drive_" + action, itemId);
      return user;
    });
    return c.json({ item: itemView(itemRecord(itemId, user)) });
  });

  app.get("/link/_api/drive/:id{[0-9]+}/qr.png", async (c) => {
    const item = itemView(itemRecord(Number(c.req.param("id")), requireUser(c, services)));
    return new Response(new Uint8Array(await qrPng(item.url)), {
      headers: { "Content-Type": "image/png", "Content-Disposition": `attachment; filename="share-${item.id}.png"` },
    });
  });

  // ---- 分享访问 ----

  function shareAccess(c: Ctx, token: string): { row: DriveRow; locked: boolean; manager: boolean } {
    if (!SHARE_TOKEN.test(token)) abort(404, "分享不存在或已取消");
    const row = db.get<DriveRow>("SELECT d.*,u.login FROM drive_items d JOIN users u ON d.owner_id=u.id WHERE d.token=?", token);
    const session = c.get("session");
    const user = currentUser(db, session.data);
    const admin = user?.role === "admin";
    const manager = admin || (!!user && !!row && user.id === row.owner_id);
    if (!row || (row.state !== "active" && !admin) || (!row.shared && !manager)) abort(404, "分享不存在或已取消");
    const locked = Boolean(row.password_hash) && !manager && session.data.shares?.[token] !== row.revision;
    return { row, locked, manager };
  }

  function unlocked(c: Ctx, token: string): DriveRow {
    const { row, locked } = shareAccess(c, token);
    if (locked) abort(403, "请先输入访问密码");
    return row;
  }

  app.get("/link/_share/:token", (c) => {
    if (!SHARE_TOKEN.test(c.req.param("token"))) abort(404);
    return c.html(fs.readFileSync(path.join(config.staticDir, "share.html"), "utf8"));
  });

  app.get("/link/_api/share/:token", (c) => {
    const token = c.req.param("token");
    const { row, locked, manager } = shareAccess(c, token);
    return c.json({
      share: {
        name: row.name, kind: row.kind, size: row.size, files: row.files, owner: row.login, created_at: row.created_at,
        protected: Boolean(row.password_hash), locked, manager, shared: Boolean(row.shared), state: row.state,
      },
      entries: locked ? null : listFiles(path.join(driveRoot, row.storage)),
      csrf: csrfToken(c.get("session")),
    });
  });

  app.post("/link/_api/share/:token/unlock", async (c) => {
    const token = c.req.param("token");
    const { row, locked } = shareAccess(c, token);
    if (!locked) return c.json({ unlocked: true });
    const password = (await jsonFields(c.req.raw)).password;
    const client = (c.req.header("X-Real-IP") ?? "unknown").slice(0, 64);
    const since = now() - FAILURE_WINDOW;
    db.write(() => {
      db.run("DELETE FROM share_failures WHERE created < ?", since);
      const counts = db.get<{ mine: number; total: number }>(`SELECT COALESCE(SUM(client=?),0) mine, COUNT(*) total
        FROM share_failures WHERE drive_id=? AND created >= ?`, client, row.id, since)!;
      if (counts.mine >= FAILURES_PER_CLIENT || counts.total >= FAILURES_PER_SHARE) {
        abort(429, "密码错误次数过多，请 10 分钟后再试");
      }
    });
    const correct = typeof password === "string" && [...password].length <= PASSWORD_MAX
      && verifyPassword(row.password_hash!, password);
    if (!correct) {
      db.write(() => {
        db.run("INSERT INTO share_failures(drive_id,client) VALUES(?,?)", row.id, client);
        audit(db, c.get("session"), "share_unlock_failed", row.id);
      });
      abort(403, "访问密码不正确");
    }
    const session = c.get("session");
    const remembered = Object.entries(session.data.shares ?? {}).filter(([key]) => key !== token)
      .slice(-(REMEMBERED_SHARES - 1));
    session.update({ shares: Object.fromEntries([...remembered, [token, row.revision]]) });
    return c.json({ unlocked: true });
  });

  app.get("/link/_api/share/:token/file", (c) => {
    const row = unlocked(c, c.req.param("token"));
    const parts = safeParts(c.req.query("path"));
    const file = parts ? path.join(driveRoot, row.storage, ...parts) : null;
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) abort(404, "文件不存在");
    if (c.req.method === "GET" && !c.req.header("Range")) {
      db.write(() => audit(db, c.get("session"), "share_download", row.id));
    }
    return sendFile(c.req.raw, file, {
      "Content-Type": "application/octet-stream", "Content-Disposition": attachment(parts!.at(-1)!),
    }, { range: true });
  });

  app.get("/link/_api/share/:token/archive", (c) => {
    const row = unlocked(c, c.req.param("token"));
    if (row.kind !== "folder") abort(404, "单个文件请直接下载");
    const root = path.join(driveRoot, row.storage);
    db.write(() => audit(db, c.get("session"), "share_archive", row.id));
    const name = row.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^[ .]+|[ .]+$/g, "") || "share";
    const output = new PassThrough();
    createZip(root, listFiles(root).map((entry) => entry.path), output).catch((error: unknown) => output.destroy(error as Error));
    return new Response(c.req.method === "HEAD" ? null : Readable.toWeb(output) as unknown as ReadableStream, {
      headers: { "Content-Type": "application/zip", "Content-Disposition": attachment(name + ".zip") },
    });
  });
}
