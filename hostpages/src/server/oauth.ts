/** 固定注册的 HostPages OAuth2 客户端：state、精确回调、S256 PKCE、授权码一次性消费。 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { csrfToken, localLogin, token } from "./auth.ts";
import { abort, now } from "./http.ts";
import type { AppEnv, MesIdentity, Services } from "./context.ts";

const BASE = "/link/_api/oauth";
const CLIENT = "hostpages";
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;
const BEARER = /^[A-Za-z0-9._~+/=-]{16,4096}$/;

const digest = (value: string) => createHash("sha256").update(value, "ascii").digest("hex");
export const challenge = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

export function clientSecret(services: Services): string {
  return services.config.oauthClientSecret
    ?? createHmac("sha256", services.config.secretKey).update("hostpages-oauth-client-v1").digest("hex");
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 调用壹禾MES /api/v1/auth/me 校验登录令牌。 */
export async function mesIdentity(endpoint: string, bearer: string): Promise<MesIdentity | null> {
  if (!BEARER.test(bearer)) return null;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" },
      redirect: "manual", signal: AbortSignal.timeout(7000),
    });
  } catch {
    abort(502, "暂时无法联系壹禾MES");
  }
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) abort(502, "暂时无法联系壹禾MES");
  let data: Record<string, unknown>;
  try {
    const text = (await response.text()).slice(0, 65536);
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    abort(502, "暂时无法联系壹禾MES");
  }
  const id = data?.id;
  if (typeof data !== "object" || data === null || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    abort(502, "MES 返回的用户身份无法验证");
  }
  const text = (key: string) => String(data[key] ?? "").slice(0, 120);
  return { id, role: text("role"), name: text("name"), employeeNo: text("employeeNo") };
}

export function registerOAuth(app: Hono<AppEnv>, services: Services): void {
  const { db, config } = services;
  const callbackUri = config.origin + BASE + "/callback";

  function exchange(code: string, verifier: string, client: string, uri: string): string | null {
    if (client !== CLIENT || uri !== callbackUri || !TOKEN.test(code) || !VERIFIER.test(verifier)) return null;
    return db.write(() => {
      const row = db.get<{ client_id: string; redirect_uri: string; challenge: string; identity: string }>(
        "SELECT * FROM oauth_codes WHERE code_hash=? AND expires>?", digest(code), now());
      if (!row || row.client_id !== client || row.redirect_uri !== uri || !sameText(row.challenge, challenge(verifier))) {
        return null;
      }
      db.run("DELETE FROM oauth_codes WHERE code_hash=?", digest(code));
      const bearer = token();
      db.run("INSERT INTO oauth_tokens VALUES(?,?,?)", digest(bearer), row.identity, now() + 60);
      return bearer;
    });
  }

  function getIdentity(bearer: string, consume = false): MesIdentity | null {
    if (!TOKEN.test(bearer)) return null;
    const row = db.write(() => {
      const row = db.get<{ identity: string }>("SELECT identity FROM oauth_tokens WHERE token_hash=? AND expires>?",
        digest(bearer), now());
      if (row && consume) db.run("DELETE FROM oauth_tokens WHERE token_hash=?", digest(bearer));
      return row;
    });
    return row ? JSON.parse(row.identity) as MesIdentity : null;
  }

  app.get(BASE + "/start", (c) => {
    const verifier = token(48);
    const state = token(32);
    c.get("session").update({ oauth_client: { verifier, state, expires: now() + 300 } });
    const query = new URLSearchParams({
      client_id: CLIENT, redirect_uri: callbackUri, response_type: "code", scope: "profile",
      state, code_challenge: challenge(verifier), code_challenge_method: "S256",
    });
    return c.redirect(BASE + "/authorize?" + query, 302);
  });

  app.on(["GET", "POST"], BASE + "/authorize", async (c) => {
    const args = new URL(c.req.url).searchParams;
    const state = args.get("state") ?? "";
    const proof = args.get("code_challenge") ?? "";
    if (args.get("client_id") !== CLIENT || args.get("redirect_uri") !== callbackUri
      || args.get("response_type") !== "code" || args.get("scope") !== "profile"
      || args.get("code_challenge_method") !== "S256" || !TOKEN.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(proof)) {
      abort(400, "OAuth2 授权参数不正确");
    }
    if (c.req.method === "GET") {
      csrfToken(c.get("session"));
      return c.html(fs.readFileSync(path.join(config.staticDir, "oauth.html"), "utf8"));
    }
    const header = c.req.header("Authorization") ?? "";
    const identity = await services.mes.identity(header.startsWith("Bearer ") ? header.slice(7) : header);
    if (!identity) abort(401, "请先登录壹禾MES");
    const code = token();
    const issued = now();
    db.write(() => {
      db.run("DELETE FROM oauth_codes WHERE expires <= ?", issued);
      db.run("DELETE FROM oauth_tokens WHERE expires <= ?", issued);
      db.run("INSERT INTO oauth_codes VALUES(?,?,?,?,?,?)", digest(code), CLIENT, callbackUri, proof,
        JSON.stringify(identity), issued + 60);
    });
    return c.json({ redirect: callbackUri + "?" + new URLSearchParams({ code, state }) });
  });

  app.get(BASE + "/callback", (c) => {
    const session = c.get("session");
    const attempt = session.data.oauth_client;
    session.delete("oauth_client");
    const state = c.req.query("state") ?? "";
    if (!attempt || attempt.expires < Date.now() / 1000 || !TOKEN.test(state) || !sameText(state, attempt.state)) {
      return c.redirect("/link/?auth=provider_error", 302);
    }
    const bearer = exchange(c.req.query("code") ?? "", attempt.verifier, CLIENT, callbackUri);
    const identity = bearer ? getIdentity(bearer, true) : null;
    if (!identity) return c.redirect("/link/?auth=provider_error", 302);
    return c.redirect(localLogin(session, db, identity) ? "/link/" : "/link/?auth=denied", 302);
  });

  app.post(BASE + "/token", async (c) => {
    const header = c.req.header("Authorization") ?? "";
    let user = "";
    let password = "";
    if (header.toLowerCase().startsWith("basic ")) {
      const decoded = Buffer.from(header.slice(6).trim(), "base64").toString();
      const index = decoded.indexOf(":");
      if (index >= 0) [user, password] = [decoded.slice(0, index), decoded.slice(index + 1)];
    }
    if (user !== CLIENT || !sameText(password, clientSecret(services))) {
      return c.json({ error: "invalid_client" }, 401, { "WWW-Authenticate": 'Basic realm="HostPages OAuth2"' });
    }
    const form = await c.req.raw.formData().catch(() => new FormData());
    const field = (name: string) => String(form.get(name) ?? "");
    if (field("grant_type") !== "authorization_code") return c.json({ error: "unsupported_grant_type" }, 400);
    const bearer = exchange(field("code"), field("code_verifier"), CLIENT, field("redirect_uri"));
    if (!bearer) return c.json({ error: "invalid_grant" }, 400);
    return c.json({ access_token: bearer, token_type: "Bearer", expires_in: 60, scope: "profile" });
  });

  app.get(BASE + "/userinfo", (c) => {
    const header = c.req.header("Authorization") ?? "";
    const identity = header.toLowerCase().startsWith("bearer ") ? getIdentity(header.slice(7).trim()) : null;
    if (!identity) return c.json({ error: "invalid_token" }, 401, { "WWW-Authenticate": 'Bearer error="invalid_token"' });
    return c.json({ sub: String(identity.id), name: identity.name });
  });
}
