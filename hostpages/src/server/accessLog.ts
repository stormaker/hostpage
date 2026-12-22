/**
 * 网站访问与网盘下载的行为记录。
 * - 只记录页面和下载本身（不记 CSS、图片等子资源；分段续传只记起始请求），HEAD 请求不记。
 * - 记录访客 IP（nginx 的 X-Real-IP）、User-Agent 摘要、来源域名；已登录时记录用户，并标记是否为所有者或管理员（internal）。
 * - 保留 180 天，过期自动删除。
 */
import type { Hono } from "hono";
import { currentUser, requireUser } from "./auth.ts";
import type { AppEnv, Ctx, Services } from "./context.ts";
import type { Database } from "./db.ts";
import { abort } from "./http.ts";
import { requestLang } from "./messages.ts";
import { buildXlsx, type XlsxColumn } from "./xlsx.ts";
import { consoleMessages } from "../client/consoleMessages.ts";

export const ACCESS_KINDS = [
  "site_view", "site_locked", "site_unlock", "site_unlock_failed",
  "share_view", "share_locked", "share_unlock", "share_unlock_failed", "share_download", "share_archive",
] as const;
export type AccessKind = typeof ACCESS_KINDS[number];

/** 汇总口径：访问 = 打开网页或分享页；下载 = 单文件或打包下载；密码失败。 */
const VIEW_KINDS = ["site_view", "share_view"];
const DOWNLOAD_KINDS = ["share_download", "share_archive"];
const FAILED_KINDS = ["site_unlock_failed", "share_unlock_failed"];
const GROUPS: Record<string, readonly string[]> = {
  views: [...VIEW_KINDS, "site_locked", "share_locked"],
  downloads: DOWNLOAD_KINDS,
  passwords: ["site_unlock", "site_unlock_failed", "share_unlock", "share_unlock_failed"],
};

export const RETENTION_DAYS = 180;
const PAGE_SIZE = 50;
const EXPORT_LIMIT = 50_000;

export interface AccessEntry {
  kind: AccessKind;
  siteId?: number;
  driveId?: number;
  path?: string;
  /** 访问者是否为该对象的所有者或管理员。 */
  internal: boolean;
}

/** 从 User-Agent 归纳浏览器与设备，便于在后台阅读。 */
export function describeAgent(agent: string): { browser: string; device: string; bot: boolean } {
  const ua = agent.toLowerCase();
  const bot = /bot|spider|crawl|slurp|curl|wget|python-requests|httpclient|headless|preview|facebookexternalhit|feedfetcher/.test(ua);
  const browser = /micromessenger/.test(ua) ? "WeChat" : /dingtalk/.test(ua) ? "DingTalk" : /wxwork/.test(ua) ? "WeCom"
    : /edg\//.test(ua) ? "Edge" : /firefox\//.test(ua) ? "Firefox" : /chrome\/|crios\//.test(ua) ? "Chrome"
      : /safari\//.test(ua) ? "Safari" : bot ? "Bot" : agent ? "Other" : "Unknown";
  const device = /iphone|ipod/.test(ua) ? "iPhone" : /ipad/.test(ua) ? "iPad" : /android/.test(ua) ? "Android"
    : /windows/.test(ua) ? "Windows" : /mac os x|macintosh/.test(ua) ? "macOS" : /linux/.test(ua) ? "Linux" : "Other";
  return { browser, device, bot };
}

function refererHost(value: string | undefined, origin: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === origin ? "(self)" : url.host.slice(0, 120);
  } catch {
    return null;
  }
}

export function createAccessLogger(services: Services) {
  const { db, config } = services;
  let lastPurge = 0;
  return function logAccess(c: Ctx, entry: AccessEntry): void {
    if (c.req.method === "HEAD") return;
    const range = c.req.header("Range");
    if (range && !/^bytes=0-/.test(range)) return; // 续传分段只记起始请求
    const agent = (c.req.header("User-Agent") ?? "").slice(0, 400);
    const user = currentUser(db, c.get("session").data);
    try {
      db.run(`INSERT INTO access_log(kind,site_id,drive_id,path,ip,user_agent,referer,user_id,internal)
        VALUES(?,?,?,?,?,?,?,?,?)`, entry.kind, entry.siteId ?? null, entry.driveId ?? null, entry.path?.slice(0, 500) ?? null,
      (c.req.header("X-Real-IP") ?? "").slice(0, 64) || null, agent || null,
      refererHost(c.req.header("Referer"), config.origin), user?.id ?? null, Number(entry.internal));
      if (Date.now() - lastPurge > 3600_000) {
        lastPurge = Date.now();
        db.run("DELETE FROM access_log WHERE created < unixepoch() - ?", RETENTION_DAYS * 86400);
      }
    } catch (error) {
      // 记录失败不影响访问本身。
      console.error("access log write failed", error);
    }
  };
}

interface Filters {
  where: string;
  params: (string | number)[];
}

function filters(c: Ctx, services: Services): Filters {
  const user = requireUser(c, services);
  const q = (name: string) => c.req.query(name) ?? "";
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (user.role !== "admin") {
    clauses.push("(s.owner_id = ? OR d.owner_id = ?)");
    params.push(user.id, user.id);
  }
  const days = Number(q("days") || 7);
  if (!Number.isInteger(days) || days < 1 || days > RETENTION_DAYS) abort(422, "查询条件无效");
  clauses.push("a.created >= unixepoch() - ?");
  params.push(days * 86400);
  const group = q("group");
  if (group) {
    const kinds = GROUPS[group] ?? (ACCESS_KINDS.includes(group as AccessKind) ? [group] : null);
    if (!kinds) abort(422, "查询条件无效");
    clauses.push(`a.kind IN (${kinds.map(() => "?").join(",")})`);
    params.push(...kinds);
  }
  const target = q("target");
  const match = /^(site|drive):(\d+)$/.exec(target);
  if (target && !match) abort(422, "查询条件无效");
  if (match) {
    clauses.push(match[1] === "site" ? "a.site_id = ?" : "a.drive_id = ?");
    params.push(Number(match[2]));
  }
  if (q("internal") !== "1") clauses.push("a.internal = 0");
  const search = q("q").trim().slice(0, 100);
  if (search) {
    clauses.push("(a.ip LIKE ? OR a.path LIKE ? OR a.user_agent LIKE ? OR u.login LIKE ?)");
    const like = `%${search.replace(/[\\%_]/g, (char) => "\\" + char)}%`;
    params.push(like, like, like, like);
  }
  return { where: clauses.map((clause) => clause.replace(/ LIKE \?/g, " LIKE ? ESCAPE '\\'")).join(" AND "), params };
}

const FROM = `FROM access_log a LEFT JOIN sites s ON a.site_id = s.id LEFT JOIN drive_items d ON a.drive_id = d.id
  LEFT JOIN users u ON a.user_id = u.id`;

interface RecordRow {
  id: number;
  created: number;
  kind: AccessKind;
  site_id: number | null;
  drive_id: number | null;
  site_name: string | null;
  site_slug: string | null;
  drive_name: string | null;
  path: string | null;
  ip: string | null;
  user_agent: string | null;
  referer: string | null;
  login: string | null;
  internal: number;
}

function recordView(row: RecordRow) {
  return {
    id: row.id, created: row.created, kind: row.kind, path: row.path, ip: row.ip, referer: row.referer,
    user: row.login, internal: Boolean(row.internal), agent: describeAgent(row.user_agent ?? ""),
    target: row.site_id !== null
      ? { type: "site", id: row.site_id, name: row.site_name ?? "(已删除)", slug: row.site_slug }
      : { type: "drive", id: row.drive_id, name: row.drive_name ?? "(已删除)", slug: null },
  };
}

const SELECT = `SELECT a.*, s.name site_name, s.slug site_slug, d.name drive_name, u.login`;

export function registerAccessLog(app: Hono<AppEnv>, services: Services): void {
  const { db } = services;

  app.get("/link/_api/access", (c) => {
    const { where, params } = filters(c, services);
    // 翻页游标为“时间:编号”，按时间倒序、同一秒内按编号倒序。
    const cursor = /^(\d+):(\d+)$/.exec(c.req.query("before") ?? "");
    if (c.req.query("before") && !cursor) abort(422, "查询条件无效");
    const summary = db.get<{ views: number; visitors: number; downloads: number; failed: number; total: number }>(`
      SELECT COUNT(*) total,
        COALESCE(SUM(a.kind IN ('${VIEW_KINDS.join("','")}')), 0) views,
        COUNT(DISTINCT CASE WHEN a.kind IN ('${VIEW_KINDS.join("','")}') THEN a.ip END) visitors,
        COALESCE(SUM(a.kind IN ('${DOWNLOAD_KINDS.join("','")}')), 0) downloads,
        COALESCE(SUM(a.kind IN ('${FAILED_KINDS.join("','")}')), 0) failed
      ${FROM} WHERE ${where}`, ...params)!;
    // 按北京时间分日。
    const daily = db.all<{ day: string; count: number }>(`
      SELECT date(a.created + 8 * 3600, 'unixepoch') day, COUNT(*) count ${FROM} WHERE ${where}
      GROUP BY day ORDER BY day`, ...params);
    const rows = db.all<RecordRow>(`${SELECT} ${FROM} WHERE ${where}${cursor ? " AND (a.created < ? OR (a.created = ? AND a.id < ?))" : ""}
      ORDER BY a.created DESC, a.id DESC LIMIT ${PAGE_SIZE + 1}`, ...params,
    ...(cursor ? [Number(cursor[1]), Number(cursor[1]), Number(cursor[2])] : []));
    const page = rows.slice(0, PAGE_SIZE);
    const last = page.at(-1);
    return c.json({
      summary, daily, records: page.map(recordView),
      next_before: rows.length > PAGE_SIZE && last ? `${last.created}:${last.id}` : null,
      retention_days: RETENTION_DAYS,
    });
  });

  app.get("/link/_api/access.xlsx", (c) => {
    const { where, params } = filters(c, services);
    const lang = requestLang(c.req.query("lang") ?? c.req.header("X-HostPages-Lang"));
    const label = (key: keyof typeof consoleMessages) => consoleMessages[key][lang];
    const rows = db.all<RecordRow>(`${SELECT} ${FROM} WHERE ${where} ORDER BY a.created DESC, a.id DESC LIMIT ${EXPORT_LIMIT}`, ...params);
    const zh = lang === "zh";
    const columns: XlsxColumn[] = [
      { header: label("colTime"), width: 20, beijingTime: true },
      { header: label("colAction"), width: 16 },
      { header: zh ? "类型" : "Type", width: 8 },
      { header: "ID", width: 7 },
      { header: label("colItem"), width: 28 },
      { header: label("colDetail"), width: 36 },
      { header: "IP", width: 16 },
      { header: zh ? "浏览器" : "Browser", width: 11 },
      { header: label("colDevice"), width: 10 },
      { header: label("botBadge"), width: 7 },
      { header: label("colReferer"), width: 22 },
      { header: label("colUser"), width: 14 },
      { header: label("internalBadge"), width: 7 },
      { header: "User-Agent", width: 60 },
    ];
    const yes = zh ? "是" : "Yes";
    const deleted = zh ? "(已删除)" : "(deleted)";
    const data = rows.map((row) => {
      const view = recordView(row);
      const kind = `kind_${row.kind}` as keyof typeof consoleMessages;
      return [
        row.created, consoleMessages[kind]?.[lang] ?? row.kind,
        view.target.type === "site" ? (zh ? "网站" : "Site") : (zh ? "网盘" : "Drive"), view.target.id,
        (view.target.type === "site" ? row.site_name : row.drive_name) ?? deleted, row.path, row.ip,
        view.agent.browser, view.agent.device, view.agent.bot ? yes : "",
        row.referer === "(self)" ? label("refererSelf") : row.referer, row.login, row.internal ? yes : "", row.user_agent,
      ];
    });
    const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    return new Response(new Uint8Array(buildXlsx(zh ? "访问记录" : "Activity", columns, data)), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="hostpages-access-${stamp}.xlsx"; filename*=UTF-8''${encodeURIComponent((zh ? "访问记录-" : "activity-") + stamp)}.xlsx`,
        "Cache-Control": "no-store",
      },
    });
  });
}

export type AccessLogger = ReturnType<typeof createAccessLogger>;
export function isInternal(db: Database, c: Ctx, ownerId: number): boolean {
  const user = currentUser(db, c.get("session").data);
  return !!user && (user.role === "admin" || user.id === ownerId);
}
