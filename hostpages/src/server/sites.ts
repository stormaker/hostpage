/** 静态站点：发布、版本切换、状态流转、二维码和沙箱下发。 */
import { randomBytes, randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import QRCode from "qrcode";
import { audit, csrfToken, currentUser, requireUser, type User } from "./auth.ts";
import { ASSET_COOKIE, MAX_BYTES, MAX_FILES, type AppEnv, type Ctx, type Services } from "./context.ts";
import type { Database } from "./db.ts";
import { MIME, attachment, listFiles, sendFile, suffix, treeSize, withCharset } from "./files.ts";
import { abort, jsonFields, now, safeParts, textField } from "./http.ts";
import { openPassword, passwordField, passwordFingerprint, passwordKey, sealPassword, verifyPassword } from "./passwords.ts";
import { PASSWORD_MAX, isJunkPath, isSiteFile } from "../shared/rules.ts";
import { parseCookies, serializeCookie, type Identity } from "./session.ts";
import { receiveUpload, syncDirectory, syncTree } from "./upload.ts";
import { extractArchive } from "./archive.ts";

const LEGACY_SLUG = /^[a-z0-9](?:[a-z0-9-]{1,46})[a-z0-9]$/;
const SHORT_SLUG_GROUPS = ["abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "0123456789", "-_~"];
const SHORT_SLUG_ALPHABET = SHORT_SLUG_GROUPS.join("");
const SHORT_SLUG = /^[A-Za-z0-9_~-]{8}$/;
export const RESERVED = new Set(["admin", "api", "assets", "health", "login", "oauth", "share", "static"]);
const ARCHIVE_UPLOAD = ".upload-archive";
const SUBRESOURCE_DESTS = new Set(["style", "script", "image", "audio", "video", "font", "track", "empty"]);

interface SiteRow {
  id: number;
  owner_id: number;
  slug: string;
  name: string;
  state: "live" | "offline" | "suspended";
  version: string;
  revision: number;
  updated_at: string;
  login: string;
  password_hash: string | null;
  password_secret: string | null;
}

interface LiveSite {
  id: number;
  name: string;
  version: string;
  owner_id: number;
  password_hash: string | null;
}

/** manager：所有者或管理员；public：未设密码；password：已验证密码；null：需要输入密码。 */
type SiteAccess = "manager" | "public" | "password" | null;
const PASSWORD_GRANT_SECONDS = 12 * 3600;
const FAILURE_WINDOW = 600;
const FAILURES_PER_CLIENT = 10;
const FAILURES_PER_SITE = 100;
const REMEMBERED_SITES = 30;

export function isShortSlug(value: string): boolean {
  return SHORT_SLUG.test(value) && SHORT_SLUG_GROUPS.every((group) => [...value].some((char) => group.includes(char)));
}

export function availableShortSlug(db: Database, exclude = ""): string {
  for (let attempt = 0; attempt < 128; attempt += 1) {
    const candidate = Array.from({ length: 8 }, () => SHORT_SLUG_ALPHABET[randomInt(SHORT_SLUG_ALPHABET.length)]).join("");
    if (candidate !== exclude && isShortSlug(candidate) && !db.get("SELECT 1 FROM sites WHERE slug=?", candidate)) {
      return candidate;
    }
  }
  abort(503, "暂时无法生成短链接，请重试");
}

/** 站点与网盘共享的存储配额。 */
export function storageGuard(services: Services): void {
  const base = services.config.data;
  const used = treeSize(path.join(base, "releases")) + treeSize(path.join(base, "drive"));
  const disk = fs.statfsSync(base);
  if (used + MAX_BYTES > services.config.storageLimit || disk.bavail * disk.bsize < MAX_BYTES * 3) {
    abort(507, "存储空间不足，请联系管理员");
  }
}

/** 获取单进程存储锁；忙时返回 409，由客户端重试。 */
export async function withStorageLock<T>(services: Services, fn: () => Promise<T>): Promise<T> {
  if (services.storageLock.busy) abort(409, "正在处理另一个上传，请稍后重试");
  services.storageLock.busy = true;
  try {
    return await fn();
  } finally {
    services.storageLock.busy = false;
  }
}

export function qrPng(text: string): Promise<Buffer> {
  return QRCode.toBuffer(text, { type: "png", errorCorrectionLevel: "M", margin: 4, scale: 10 });
}

export function registerSites(app: Hono<AppEnv>, services: Services): void {
  const { db, config } = services;
  const releases = path.join(config.data, "releases");
  const sealKey = passwordKey(config.secretKey);

  function siteRecord(siteId: number, user: User, ownerOnly = false): SiteRow {
    const row = db.get<SiteRow>("SELECT s.*,u.login FROM sites s JOIN users u ON s.owner_id=u.id WHERE s.id=?", siteId);
    if (!row || ((ownerOnly || user.role !== "admin") && row.owner_id !== user.id)) abort(404, "网站不存在");
    return row;
  }

  function siteView(row: SiteRow) {
    return {
      id: row.id, owner_id: row.owner_id, name: row.name, slug: row.slug, state: row.state, login: row.login,
      updated_at: row.updated_at, url: `${config.origin}/link/${row.slug}/`,
      qr_url: row.state === "live" ? `/link/_api/sites/${row.id}/qr.png` : null,
      protected: Boolean(row.password_hash),
      // 仅返回给所有者和管理员（管理接口均已按此过滤）。
      password: row.password_hash ? openPassword(sealKey, row.password_secret) : null,
    };
  }

  function cleanupReleases(): void {
    const active = new Set(db.all<{ version: string }>("SELECT version FROM sites").map((row) => row.version));
    for (const child of fs.readdirSync(releases)) {
      const target = path.join(releases, child);
      if (!active.has(child) && Date.now() / 1000 - fs.statSync(target).ctimeMs / 1000 > 600) {
        fs.rmSync(target, { recursive: true, force: true });
        db.write(() => db.run("DELETE FROM releases WHERE version=?", child));
      }
    }
  }

  async function publishVersion(c: Ctx, siteId?: number): Promise<Response> {
    const user = requireUser(c, services, { publish: true });
    const previous = siteId !== undefined ? siteRecord(siteId, user, true) : null;
    return withStorageLock(services, async () => {
      cleanupReleases();
      storageGuard(services);
      const version = randomBytes(24).toString("hex");
      const root = path.join(releases, version);
      fs.mkdirSync(root, { mode: 0o750 });
      let committed = false;
      try {
        let received = 0;
        const upload = await receiveUpload(c.req.raw, root, {
          target(filename, fields) {
            const mode = fields.get("mode");
            if (mode !== "html" && mode !== "folder" && mode !== "archive") abort(422, "请选择 HTML 文件或静态项目文件夹");
            received += 1;
            if (mode === "archive") {
              if (received > 1 || ![".zip", ".rar"].includes(suffix(filename))) abort(422, "请上传一个 zip 或 rar 压缩包");
              return [ARCHIVE_UPLOAD];
            }
            if (mode === "html") {
              if (received > 1 || ![".htm", ".html"].includes(suffix(filename))) abort(422, "单文件发布仅支持一个 HTML 文件");
              return ["index.html"];
            }
            // 文件夹上传：跳过隐藏文件（如 .DS_Store）和网站不支持的类型，只拒绝无法表示的路径。
            if (isJunkPath(filename) || !isSiteFile(filename)) return null;
            const parts = safeParts(filename);
            if (!parts) abort(422, `不支持的静态文件或路径：${filename}`);
            return parts;
          },
        });
        const mode = upload.fields.get("mode");
        if (!upload.files.length || (mode !== "html" && mode !== "folder" && mode !== "archive")) {
          abort(422, "请选择 HTML 文件或静态项目文件夹");
        }
        let size = upload.total;
        let skipped = upload.skipped;
        if (mode === "archive") {
          // 压缩包先落在版本目录下的隐藏文件中，解压到同一目录后删除（解压会跳过隐藏文件，不会冲突）。
          const archive = path.join(root, ARCHIVE_UPLOAD);
          const result = await extractArchive(archive, root, (parts) => Boolean(MIME[suffix(parts.at(-1)!)]));
          fs.rmSync(archive);
          if (!result.files) abort(422, "压缩包中没有可发布的网页文件");
          size = result.total;
          skipped += result.skipped;
        }
        const index = path.join(root, "index.html");
        if (!fs.existsSync(index) || !fs.statSync(index).isFile() || fs.statSync(index).size === 0) {
          abort(422, "文件夹根目录必须有非空的 index.html");
        }
        await services.scanner.scanTree(root, "site", user.id);
        const rawPassword = previous ? "" : upload.fields.get("password") ?? "";
        const password = rawPassword ? { hash: passwordField(rawPassword), secret: sealPassword(sealKey, rawPassword) } : null;
        syncTree(root);
        syncDirectory(releases);
        const session = c.get("session");
        let id = siteId;
        const actor = db.write(() => {
          const actor = requireUser(c, services, { publish: true });
          if (!previous) {
            const requested = (upload.fields.get("slug") ?? "").trim();
            const slug = !requested ? availableShortSlug(db) : isShortSlug(requested) ? requested : requested.toLowerCase();
            if (!(isShortSlug(slug) || LEGACY_SLUG.test(slug)) || RESERVED.has(slug)) abort(422, "短链接格式无效，请重新生成");
            if (db.get("SELECT 1 FROM sites WHERE slug=?", slug)) abort(409, "该网址已被使用，请换一个短链接");
            const name = textField(upload.fields.get("name"), 100, "网站名称");
            id = db.run(`INSERT INTO sites(owner_id,slug,name,state,version,password_hash,password_secret)
              VALUES(?,?,?,'live',?,?,?)`, actor.id, slug, name, version, password?.hash ?? null, password?.secret ?? null).lastId;
          } else {
            const fresh = siteRecord(id!, actor, true);
            if (fresh.revision !== previous.revision || fresh.state === "suspended") abort(409, "网站状态已变更，请刷新后重试");
          }
          db.run("INSERT INTO releases(site_id,version,size) VALUES(?,?,?)", id!, version, size);
          if (previous) {
            db.run(`UPDATE sites SET version=?,state='live',revision=revision+1,updated_at=CURRENT_TIMESTAMP
                    WHERE id=?`, version, id!);
          }
          audit(db, session, "publish", id!);
          return actor;
        });
        committed = true;
        return c.json({ site: siteView(siteRecord(id!, actor)), skipped }, previous ? 200 : 201);
      } finally {
        if (!committed) fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  app.get("/link/_api/sites/short-link", (c) => {
    requireUser(c, services, { publish: true });
    return c.json({ slug: availableShortSlug(db, c.req.query("exclude") ?? "") });
  });

  app.get("/link/_api/sites", (c) => {
    const user = requireUser(c, services);
    const rows = db.all<SiteRow>(`SELECT s.*,u.login FROM sites s JOIN users u ON s.owner_id=u.id
      WHERE (?='admin' OR s.owner_id=?) ORDER BY s.updated_at DESC,s.id DESC`, user.role, user.id);
    return c.json({ sites: rows.map(siteView) });
  });

  app.post("/link/_api/sites", (c) => publishVersion(c));

  app.patch("/link/_api/sites/:id{[0-9]+}", async (c) => {
    const siteId = Number(c.req.param("id"));
    const body = await jsonFields(c.req.raw);
    const name = "name" in body ? textField(body.name, 100, "网站名称") : null;
    // scrypt 较慢，放在事务外计算。password 为 null 或空字符串表示取消密码。
    const newHash = "password" in body && body.password ? passwordField(body.password) : null;
    const newSecret = newHash ? sealPassword(sealKey, body.password as string) : null;
    const user = db.write(() => {
      const user = requireUser(c, services, { publish: true });
      const row = siteRecord(siteId, user, true);
      if ("password" in body && row.state === "suspended") abort(409, "网站已被管理员下架，无法修改访问密码");
      db.run(`UPDATE sites SET name=?,password_hash=?,password_secret=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        name ?? row.name, "password" in body ? newHash : row.password_hash,
        "password" in body ? newSecret : row.password_secret, siteId);
      audit(db, c.get("session"), "password" in body ? "site_password" : "rename", siteId);
      return user;
    });
    return c.json({ site: siteView(siteRecord(siteId, user)) });
  });

  // ---- 站点文件管理：所有者（有发布权限）和管理员可查看、上传、编辑、重命名、删除单个文件。
  // 每次修改都复制当前版本生成新版本，校验通过后在事务中切换；失败时线上版本不变。----

  const TEXT_SUFFIXES = new Set([".html", ".htm", ".css", ".js", ".mjs", ".json", ".txt", ".svg", ".webmanifest"]);
  const MAX_TEXT_BYTES = 900 * 1024;

  /** 读取权限：所有者或管理员。 */
  function fileReader(c: Ctx, siteId: number): { user: User; site: SiteRow } {
    const user = requireUser(c, services);
    return { user, site: siteRecord(siteId, user) };
  }

  /** 修改权限：管理员，或有发布权限的所有者（站点未被下架）。 */
  function checkFileEditor(user: User, site: SiteRow): void {
    if (user.role === "admin") return;
    if (!user.can_publish) abort(403, "账号没有发布权限");
    if (site.state === "suspended") abort(409, "网站已被管理员下架，无法修改");
  }

  function sitePath(value: unknown): string[] {
    const parts = typeof value === "string" ? safeParts(value.trim()) : null;
    if (!parts) abort(422, "文件路径无效（各级名称不能以 . 开头或包含控制字符）");
    return parts;
  }

  function allowedFile(parts: string[]): string[] {
    if (!MIME[suffix(parts.at(-1)!)]) abort(422, `不支持的静态文件或路径：${parts.join("/")}`);
    return parts;
  }

  function existingFile(root: string, parts: string[]): string {
    const file = path.join(root, ...parts);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) abort(404, "文件不存在");
    return file;
  }

  function removeEmptyParents(root: string, parts: string[]): void {
    for (let depth = parts.length - 1; depth > 0; depth -= 1) {
      const folder = path.join(root, ...parts.slice(0, depth));
      if (fs.readdirSync(folder).length) return;
      fs.rmdirSync(folder);
    }
  }

  async function editVersion(c: Ctx, siteId: number, action: string,
    prepare: (root: string) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void): Promise<Response> {
    const { user, site: previous } = fileReader(c, siteId);
    checkFileEditor(user, previous);
    return withStorageLock(services, async () => {
      cleanupReleases();
      storageGuard(services);
      const version = randomBytes(24).toString("hex");
      const root = path.join(releases, version);
      fs.cpSync(path.join(releases, previous.version), root, { recursive: true });
      let committed = false;
      try {
        const extra = (await prepare(root)) ?? {};
        await services.scanner.scanTree(root, "site", user.id);
        const index = path.join(root, "index.html");
        if (!fs.existsSync(index) || !fs.statSync(index).isFile() || fs.statSync(index).size === 0) {
          abort(422, "文件夹根目录必须有非空的 index.html");
        }
        const entries = listFiles(root);
        if (entries.length > MAX_FILES) abort(422, `一次最多上传 ${MAX_FILES} 个文件`);
        const size = entries.reduce((sum, entry) => sum + entry.size, 0);
        if (size > MAX_BYTES) abort(413, "每次上传最多 100 MiB");
        syncTree(root);
        syncDirectory(releases);
        const actor = db.write(() => {
          const actor = requireUser(c, services);
          const fresh = siteRecord(siteId, actor);
          checkFileEditor(actor, fresh);
          if (fresh.revision !== previous.revision || fresh.version !== previous.version) abort(409, "网站状态已变更，请刷新后重试");
          db.run("INSERT INTO releases(site_id,version,size) VALUES(?,?,?)", siteId, version, size);
          db.run("UPDATE sites SET version=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?", version, siteId);
          audit(db, c.get("session"), action, siteId);
          return actor;
        });
        committed = true;
        return c.json({ ...extra, site: siteView(siteRecord(siteId, actor)), files: listFiles(root) });
      } finally {
        if (!committed) fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  app.get("/link/_api/sites/:id{[0-9]+}/files", (c) => {
    const { site } = fileReader(c, Number(c.req.param("id")));
    return c.json({ files: listFiles(path.join(releases, site.version)) });
  });

  app.get("/link/_api/sites/:id{[0-9]+}/files/raw", (c) => {
    const { site } = fileReader(c, Number(c.req.param("id")));
    const parts = sitePath(c.req.query("path"));
    const file = existingFile(path.join(releases, site.version), parts);
    return sendFile(c.req.raw, file, {
      "Content-Type": "application/octet-stream", "Content-Disposition": attachment(parts.at(-1)!),
    }, { range: true });
  });

  app.get("/link/_api/sites/:id{[0-9]+}/files/content", (c) => {
    const { site } = fileReader(c, Number(c.req.param("id")));
    const parts = sitePath(c.req.query("path"));
    if (!TEXT_SUFFIXES.has(suffix(parts.at(-1)!))) abort(422, "该文件不是可在线编辑的文本文件");
    const file = existingFile(path.join(releases, site.version), parts);
    if (fs.statSync(file).size > MAX_TEXT_BYTES) abort(422, "文件过大，无法在线编辑（最大 900 KiB）");
    const content = fs.readFileSync(file);
    const text = content.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(content)) abort(422, "文件不是 UTF-8 文本，无法在线编辑");
    return c.json({ path: parts.join("/"), content: text });
  });

  // 保存文本文件；文件不存在时新建。
  app.put("/link/_api/sites/:id{[0-9]+}/files/content", async (c) => {
    const body = await jsonFields(c.req.raw);
    const parts = allowedFile(sitePath(body.path));
    if (!TEXT_SUFFIXES.has(suffix(parts.at(-1)!))) abort(422, "该文件不是可在线编辑的文本文件");
    if (typeof body.content !== "string") abort(422, "请提交文件内容");
    if (Buffer.byteLength(body.content) > MAX_TEXT_BYTES) abort(422, "文件过大，无法在线编辑（最大 900 KiB）");
    const content = body.content;
    return editVersion(c, Number(c.req.param("id")), "site_file_edit", (root) => {
      const file = path.join(root, ...parts);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
        if (fs.existsSync(file) && !fs.statSync(file).isFile()) throw new Error("directory");
        fs.writeFileSync(file, content, { mode: 0o640 });
      } catch {
        abort(422, "存在重复的文件路径");
      }
    });
  });

  // 上传文件到指定文件夹（同名覆盖）。表单字段 dir 需排在文件之前。
  app.post("/link/_api/sites/:id{[0-9]+}/files", (c) =>
    editVersion(c, Number(c.req.param("id")), "site_file_upload", async (root) => {
      const staging = root + ".upload";
      fs.mkdirSync(staging, { mode: 0o750 });
      try {
        const upload = await receiveUpload(c.req.raw, staging, {
          target(filename, fields) {
            const dir = (fields.get("dir") ?? "").trim().replace(/^\/+|\/+$/g, "");
            const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
            if (isJunkPath(base)) return null;
            return allowedFile(sitePath(dir ? `${dir}/${base}` : base));
          },
        });
        if (!upload.files.length) abort(422, "请选择要上传的文件");
        try {
          fs.cpSync(staging, root, { recursive: true, force: true });
        } catch {
          abort(422, "存在重复的文件路径");
        }
        return { skipped: upload.skipped };
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }));

  app.post("/link/_api/sites/:id{[0-9]+}/files/move", async (c) => {
    const body = await jsonFields(c.req.raw);
    const from = sitePath(body.from);
    const to = allowedFile(sitePath(body.to));
    if (from.join("/") === to.join("/")) abort(422, "新路径与原路径相同");
    return editVersion(c, Number(c.req.param("id")), "site_file_move", (root) => {
      const source = existingFile(root, from);
      const target = path.join(root, ...to);
      if (fs.existsSync(target)) abort(409, "目标路径已存在同名文件或文件夹");
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o750 });
      } catch {
        abort(422, "存在重复的文件路径");
      }
      fs.renameSync(source, target);
      removeEmptyParents(root, from);
    });
  });

  app.delete("/link/_api/sites/:id{[0-9]+}/files", (c) => {
    const parts = sitePath(c.req.query("path"));
    if (parts.join("/") === "index.html") abort(422, "不能删除首页 index.html");
    return editVersion(c, Number(c.req.param("id")), "site_file_delete", (root) => {
      fs.rmSync(existingFile(root, parts));
      removeEmptyParents(root, parts);
    });
  });

  app.post("/link/_api/sites/:id{[0-9]+}/publish", (c) => publishVersion(c, Number(c.req.param("id"))));

  const transitions: Record<string, [boolean, string[], string]> = {
    unpublish: [false, ["live"], "offline"], republish: [false, ["offline"], "live"],
    suspend: [true, ["live", "offline"], "suspended"], unlock: [true, ["suspended"], "offline"],
  };

  app.post("/link/_api/sites/:id{[0-9]+}/:action", (c) => {
    const siteId = Number(c.req.param("id"));
    const action = c.req.param("action");
    const transition = Object.hasOwn(transitions, action) ? transitions[action] : undefined;
    if (!transition) abort(404);
    const [admin, from, target] = transition;
    const user = db.write(() => {
      const user = requireUser(c, services, { admin, publish: !admin });
      const row = siteRecord(siteId, user, !admin);
      if (!from.includes(row.state)) abort(409, "网站当前状态不支持此操作");
      db.run("UPDATE sites SET state=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?", target, siteId);
      audit(db, c.get("session"), action, siteId);
      return user;
    });
    return c.json({ site: siteView(siteRecord(siteId, user)) });
  });

  app.get("/link/_api/sites/:id{[0-9]+}/qr.png", async (c) => {
    const site = siteView(siteRecord(Number(c.req.param("id")), requireUser(c, services)));
    if (!site.qr_url) abort(409, "网站上线后可下载二维码");
    return new Response(new Uint8Array(await qrPng(site.url)), {
      headers: { "Content-Type": "image/png", "Content-Disposition": `attachment; filename="${site.slug}.png"` },
    });
  });

  // ---- 已发布站点：凭链接公开访问，可选访问密码；所有者和管理员免密。内容在 CSP 沙箱中执行。----

  /**
   * 判定访客能否查看已上线站点。所有者和管理员免密；未设密码的站点公开；
   * 设了密码的站点需在本会话中验证过密码。沙箱页面是不透明源，子资源请求不带会话，
   * 改用 HTML 下发时设置的、绑定站点的只读资源凭证。
   */
  function siteAccess(c: Ctx, slug: string, subresource = false): { row: LiveSite; access: SiteAccess } {
    const row = db.get<LiveSite>(
      "SELECT id,name,version,owner_id,password_hash FROM sites WHERE slug=? AND state='live'", slug);
    if (!row) abort(404, "网页不存在或已下线", "site_not_found");
    const session = c.get("session");
    const manager = (user: User | null) => !!user && (user.role === "admin" || user.id === row.owner_id);
    if (manager(currentUser(db, session.data))) return { row, access: "manager" };
    if (!row.password_hash) return { row, access: "public" };
    const fingerprint = passwordFingerprint(row.password_hash);
    if (session.data.sites?.[slug] === fingerprint) return { row, access: "password" };
    if (subresource && SUBRESOURCE_DESTS.has(c.req.header("Sec-Fetch-Dest") ?? "")) {
      const grant = services.assetSigner.loads<Identity & { slug: string; pw?: string }>(
        parseCookies(c.req.header("Cookie") ?? null).get(ASSET_COOKIE));
      if (grant?.slug === slug) {
        if (grant.pw && grant.pw === fingerprint && (grant.expires ?? 0) > now()) return { row, access: "password" };
        if (grant.uid !== undefined && manager(currentUser(db, grant))) return { row, access: "manager" };
      }
    }
    return { row, access: null };
  }

  function lockPage(c: Ctx): Response {
    // 密码页属于管理台页面，使用管理台的 CSP，而不是站点沙箱。
    return c.html(fs.readFileSync(path.join(config.staticDir, "site-lock.html"), "utf8"), 401);
  }

  function decodePath(raw: string): string | null {
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }

  function serveSite(c: Ctx, slug: string, rawAsset: string): Response {
    const asset = rawAsset || "index.html";
    const html = [".html", ".htm"].includes(suffix(asset));
    const { row, access } = siteAccess(c, slug, !html);
    if (!access) {
      if (html) {
        services.logAccess(c, { kind: "site_locked", siteId: row.id, path: asset, internal: false });
        return lockPage(c);
      }
      abort(401);
    }
    const parts = safeParts(asset);
    const mime = MIME[suffix(asset)];
    if (!parts || !mime) abort(404);
    const file = path.join(releases, row.version, ...parts);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) abort(404);
    const siteSource = `${config.origin}/link/${slug}/`;
    const headers: Record<string, string> = {
      "Content-Type": withCharset(mime),
      "Content-Security-Policy": `sandbox allow-scripts; default-src 'none'; script-src ${siteSource} 'unsafe-inline'; `
        + `style-src ${siteSource} 'unsafe-inline'; img-src ${siteSource} data: blob:; `
        + `font-src ${siteSource} data:; media-src ${siteSource} blob:; connect-src ${siteSource}; `
        + "object-src 'none'; worker-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    };
    if (mime !== "text/html" && mime !== "image/svg+xml") headers["Access-Control-Allow-Origin"] = "null";
    const response = sendFile(c.req.raw, file, headers);
    if (html) services.logAccess(c, { kind: "site_view", siteId: row.id, path: parts.join("/"), internal: access === "manager" });
    // 公开站点的子资源无需凭证；设了密码的站点为沙箱中的子资源请求签发绑定站点的只读凭证。
    if (html && row.password_hash) {
      const session = c.get("session").data;
      const grant = access === "manager" && session.sid
        ? { uid: session.uid, epoch: session.epoch, sid: session.sid, expires: session.expires, slug }
        : { pw: passwordFingerprint(row.password_hash), expires: now() + PASSWORD_GRANT_SECONDS, slug };
      response.headers.append("Set-Cookie", serializeCookie(ASSET_COOKIE, services.assetSigner.dumps(grant), {
        path: `/link/${slug}/`, sameSite: "None", expires: grant.expires,
      }));
    }
    c.set("sitePage", true);
    return response;
  }

  // ---- 访客密码验证 ----

  app.get("/link/_api/site-access/:slug", (c) => {
    const { row, access } = siteAccess(c, c.req.param("slug"));
    return c.json({ name: row.name, locked: !access, csrf: csrfToken(c.get("session")) });
  });

  app.post("/link/_api/site-access/:slug", async (c) => {
    const slug = c.req.param("slug");
    const { row, access } = siteAccess(c, slug);
    if (access) return c.json({ unlocked: true });
    const password = (await jsonFields(c.req.raw)).password;
    const client = (c.req.header("X-Real-IP") ?? "unknown").slice(0, 64);
    const since = now() - FAILURE_WINDOW;
    db.write(() => {
      db.run("DELETE FROM site_failures WHERE created < ?", since);
      const counts = db.get<{ mine: number; total: number }>(`SELECT COALESCE(SUM(client=?),0) mine, COUNT(*) total
        FROM site_failures WHERE site_id=? AND created >= ?`, client, row.id, since)!;
      if (counts.mine >= FAILURES_PER_CLIENT || counts.total >= FAILURES_PER_SITE) {
        abort(429, "密码错误次数过多，请 10 分钟后再试", "too_many_attempts");
      }
    });
    const correct = typeof password === "string" && [...password].length <= PASSWORD_MAX
      && verifyPassword(row.password_hash!, password);
    if (!correct) {
      db.write(() => db.run("INSERT INTO site_failures(site_id,client) VALUES(?,?)", row.id, client));
      services.logAccess(c, { kind: "site_unlock_failed", siteId: row.id, internal: false });
      abort(403, "访问密码不正确", "password_incorrect");
    }
    const session = c.get("session");
    const remembered = Object.entries(session.data.sites ?? {}).filter(([key]) => key !== slug).slice(-(REMEMBERED_SITES - 1));
    session.update({ sites: Object.fromEntries([...remembered, [slug, passwordFingerprint(row.password_hash!)]]) });
    services.logAccess(c, { kind: "site_unlock", siteId: row.id, internal: false });
    return c.json({ unlocked: true });
  });

  app.get("/link/:slug", (c) => {
    const slug = decodePath(c.req.param("slug")) ?? abort(404);
    siteAccess(c, slug);
    return c.redirect(`/link/${c.req.param("slug")}/`, 308);
  });

  app.get("/link/:slug/*", (c) => {
    const pathname = new URL(c.req.url).pathname;
    const rest = pathname.slice("/link/".length);
    const index = rest.indexOf("/");
    const slug = decodePath(rest.slice(0, index)) ?? abort(404);
    const asset = decodePath(rest.slice(index + 1)) ?? abort(404);
    return serveSite(c, slug, asset);
  });
}
