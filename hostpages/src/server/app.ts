/** HostPages 应用装配：中间件、错误处理和各模块路由。 */
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { SESSION_COOKIE, SESSION_SECONDS, loadConfig, type AppEnv, type Config, type Ctx, type MesServices, type Services } from "./context.ts";
import { Database } from "./db.ts";
import { registerDrive } from "./drive.ts";
import { HttpError, STATUS_TEXT, abort, now } from "./http.ts";
import { localize, requestLang } from "./messages.ts";
import { mesDirectory } from "./mesDirectory.ts";
import { unrarWasm } from "./archive.ts";
import { REASONS, clamdTarget, createScanner } from "./scanner.ts";
import { createAccessLogger, registerAccessLog } from "./accessLog.ts";
import { mesIdentity, registerOAuth } from "./oauth.ts";
import { Session, Signer, parseCookies, serializeCookie, type SessionData } from "./session.ts";
import { registerSites } from "./sites.ts";
import { registerUsers } from "./users.ts";

const STATIC_ASSETS: Record<string, string> = {
  "app.js": "text/javascript; charset=utf-8", "oauth.js": "text/javascript; charset=utf-8",
  "share.js": "text/javascript; charset=utf-8", "site-lock.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
};

export interface AppOptions {
  config?: Partial<Config>;
  mes?: Partial<MesServices>;
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function createApp(options: AppOptions = {}): { app: Hono<AppEnv>; services: Services } {
  const config = loadConfig(options.config);
  const db = new Database(config.data);
  const directory = mesDirectory(config.mesDirectoryDsn);
  const services: Services = {
    config, db,
    sessionSigner: new Signer(config.secretKey, "hostpages-session-v3"),
    assetSigner: new Signer(config.secretKey, "site-assets-v3"),
    mes: {
      identity: (bearer) => mesIdentity(config.mesMeUrl, bearer),
      search: directory.search, get: directory.get, ...options.mes,
    },
    storageLock: { busy: false },
    logAccess: () => undefined,
    scanner: createScanner({
      wasm: unrarWasm,
      clamd: clamdTarget(),
      onBlocked: (finding, context, actorId) => {
        console.warn(`security scan blocked ${context} upload by user ${actorId ?? "-"}: ${finding.path} (${finding.reason}${finding.detail ? ": " + finding.detail : ""})`);
        db.run("INSERT INTO audit(actor_id,action,object_id) VALUES(?,?,NULL)", actorId ?? null,
          `scan_blocked:${context}:${finding.reason}`);
      },
    }),
  };
  services.logAccess = createAccessLogger(services);
  if (clamdTarget()) console.log("ClamAV scanning enabled");
  void REASONS;
  const app = new Hono<AppEnv>();

  function errorResponse(c: Ctx, error: HttpError): Response {
    if (c.req.path.startsWith("/link/_api/")) {
      const message = localize(error.message, requestLang(c.req.header("X-HostPages-Lang")));
      return c.json(error.code ? { error: message, code: error.code } : { error: message }, error.status as 400);
    }
    if (error.status === 401 && c.req.header("Sec-Fetch-Mode") === "navigate") return c.redirect("/link/", 302);
    return c.text(`${error.status} ${STATUS_TEXT[error.status] ?? "Error"}`, error.status as 400);
  }

  app.onError((error, c) => {
    if (error instanceof HttpError) return errorResponse(c, error);
    console.error(error);
    return errorResponse(c, new HttpError(500, "服务器内部错误"));
  });
  app.notFound((c) => errorResponse(c, new HttpError(404)));

  app.use("*", async (c, next) => {
    const cookies = parseCookies(c.req.header("Cookie") ?? null);
    const session = new Session(services.sessionSigner.loads<SessionData>(cookies.get(SESSION_COOKIE)));
    c.set("session", session);
    c.set("sitePage", false);

    const method = c.req.method;
    let rejected: HttpError | null = null;
    if (c.req.path.startsWith("/link/_api/") && !["GET", "HEAD", "OPTIONS"].includes(method)
      && c.req.path !== "/link/_api/oauth/token") {
      const origin = c.req.header("Origin");
      if (origin !== undefined && origin !== config.origin) rejected = new HttpError(403, "请求来源不允许");
      else if (!sameText(session.data.csrf ?? "", c.req.header("X-CSRF-Token") ?? "")) {
        rejected = new HttpError(403, "会话校验失败，请刷新后重试");
      }
    }

    if (rejected) c.res = errorResponse(c, rejected);
    else await next();

    const headers = c.res.headers;
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cache-Control", "private, no-store");
    if (!c.get("sitePage") || c.res.status >= 400) {
      const assets = config.origin + "/link/_static/";
      const api = config.origin + "/link/_api/";
      headers.set("X-Frame-Options", "DENY");
      headers.set("Content-Security-Policy", `default-src 'none'; script-src ${assets}; style-src ${assets}; `
        + `img-src ${api} data:; connect-src ${api}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    }
    if (session.modified) {
      const empty = Object.keys(session.data).length === 0;
      if (empty && session.existed) {
        headers.append("Set-Cookie", serializeCookie(SESSION_COOKIE, "", { path: "/link/", sameSite: "Lax", maxAge: 0 }));
      } else if (!empty) {
        headers.append("Set-Cookie", serializeCookie(SESSION_COOKIE, services.sessionSigner.dumps(session.data), {
          path: "/link/", sameSite: "Lax", expires: session.data.permanent ? now() + SESSION_SECONDS : undefined,
        }));
      }
    }
  });

  app.get("/link/_health", (c) => {
    db.get("SELECT 1");
    return c.json({ status: "ok" });
  });

  app.get("/link/", (c) => c.html(fs.readFileSync(path.join(config.staticDir, "index.html"), "utf8")));

  app.get("/link/_static/:name", (c) => {
    const name = c.req.param("name");
    const type = Object.hasOwn(STATIC_ASSETS, name) ? STATIC_ASSETS[name] : undefined;
    if (!type) abort(404);
    return c.body(fs.readFileSync(path.join(config.staticDir, name)), 200, { "Content-Type": type });
  });

  registerOAuth(app, services);
  registerUsers(app, services);
  registerDrive(app, services);
  registerAccessLog(app, services);
  registerSites(app, services); // 含 /link/:slug 兜底路由，必须最后注册

  return { app, services };
}
