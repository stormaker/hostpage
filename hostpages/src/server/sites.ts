/** 静态站点：发布、版本切换、状态流转、二维码和沙箱下发。 */
import { randomBytes, randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import QRCode from "qrcode";
import { audit, currentUser, requireUser, type User } from "./auth.ts";
import { ASSET_COOKIE, MAX_BYTES, type AppEnv, type Ctx, type Services } from "./context.ts";
import type { Database } from "./db.ts";
import { MIME, sendFile, suffix, treeSize, withCharset } from "./files.ts";
import { abort, jsonFields, safeParts, textField } from "./http.ts";
import { parseCookies, serializeCookie, type Identity } from "./session.ts";
import { receiveUpload, syncDirectory, syncTree } from "./upload.ts";

const LEGACY_SLUG = /^[a-z0-9](?:[a-z0-9-]{1,46})[a-z0-9]$/;
const SHORT_SLUG_GROUPS = ["abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "0123456789", "-_~"];
const SHORT_SLUG_ALPHABET = SHORT_SLUG_GROUPS.join("");
const SHORT_SLUG = /^[A-Za-z0-9_~-]{8}$/;
export const RESERVED = new Set(["admin", "api", "assets", "health", "login", "oauth", "share", "static"]);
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
}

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
            if (mode !== "html" && mode !== "folder") abort(422, "请选择 HTML 文件或静态项目文件夹");
            received += 1;
            if (mode === "html") {
              if (received > 1 || ![".htm", ".html"].includes(suffix(filename))) abort(422, "单文件发布仅支持一个 HTML 文件");
              return ["index.html"];
            }
            const parts = safeParts(filename);
            if (!parts || !MIME[suffix(filename)]) abort(422, `不支持的静态文件或路径：${filename}`);
            return parts;
          },
        });
        const mode = upload.fields.get("mode");
        if (!upload.files.length || (mode !== "html" && mode !== "folder")) abort(422, "请选择 HTML 文件或静态项目文件夹");
        const index = path.join(root, "index.html");
        if (!fs.existsSync(index) || !fs.statSync(index).isFile() || fs.statSync(index).size === 0) {
          abort(422, "文件夹根目录必须有非空的 index.html");
        }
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
            id = db.run("INSERT INTO sites(owner_id,slug,name,state,version) VALUES(?,?,?,'live',?)",
              actor.id, slug, name, version).lastId;
          } else {
            const fresh = siteRecord(id!, actor, true);
            if (fresh.revision !== previous.revision || fresh.state === "suspended") abort(409, "网站状态已变更，请刷新后重试");
          }
          db.run("INSERT INTO releases(site_id,version,size) VALUES(?,?,?)", id!, version, upload.total);
          if (previous) {
            db.run(`UPDATE sites SET version=?,state='live',revision=revision+1,updated_at=CURRENT_TIMESTAMP
                    WHERE id=?`, version, id!);
          }
          audit(db, session, "publish", id!);
          return actor;
        });
        committed = true;
        return c.json({ site: siteView(siteRecord(id!, actor)) }, previous ? 200 : 201);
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
    const name = textField((await jsonFields(c.req.raw)).name, 100, "网站名称");
    const user = db.write(() => {
      const user = requireUser(c, services, { publish: true });
      siteRecord(siteId, user, true);
      db.run("UPDATE sites SET name=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", name, siteId);
      audit(db, c.get("session"), "rename", siteId);
      return user;
    });
    return c.json({ site: siteView(siteRecord(siteId, user)) });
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

  // ---- 已发布站点：仅所有者和管理员登录后可访问，内容在 CSP 沙箱中执行。----

  function liveSite(c: Ctx, slug: string, subresource = false): { version: string } {
    const session = c.get("session");
    let user = currentUser(db, session.data);
    // 沙箱页面是不透明源，不会携带管理会话；改用绑定站点的只读资源凭证。
    if (subresource && !session.data.sid && SUBRESOURCE_DESTS.has(c.req.header("Sec-Fetch-Dest") ?? "")) {
      const grant = services.assetSigner.loads<Identity & { slug: string }>(
        parseCookies(c.req.header("Cookie") ?? null).get(ASSET_COOKIE));
      if (!grant) abort(401);
      if (grant.slug === slug) user = currentUser(db, grant);
    }
    if (!user) abort(401);
    const row = db.get<{ version: string; owner_id: number }>(
      "SELECT version,owner_id FROM sites WHERE slug=? AND state='live'", slug);
    if (!row || (user.role !== "admin" && row.owner_id !== user.id)) abort(404);
    return row;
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
    const row = liveSite(c, slug, !html);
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
    if (html) {
      const { uid, epoch, sid, expires } = c.get("session").data;
      const grant = { uid, epoch, sid, expires, slug };
      response.headers.append("Set-Cookie", serializeCookie(ASSET_COOKIE, services.assetSigner.dumps(grant), {
        path: `/link/${slug}/`, sameSite: "None", expires,
      }));
    }
    c.set("sitePage", true);
    return response;
  }

  app.get("/link/:slug", (c) => {
    const slug = decodePath(c.req.param("slug")) ?? abort(404);
    liveSite(c, slug);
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
