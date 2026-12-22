/** 网站托管、登录授权、用户管理与安全响应头。 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { ASSET_COOKIE, SESSION_COOKIE } from "../src/server/context.ts";
import { Client, form, json, setup, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => { h = await setup(); });
afterEach(() => h.cleanup());

function upload(client: Client, target = "sites", slug = "demo-site", content = "<h1>hello</h1>", name = "Demo") {
  return client.change("POST", target, {
    body: form([["slug", slug], ["name", name], ["mode", "html"], ["files", [content, "demo.html"]]]),
  });
}

test("publish, share, permissions and suspend", async () => {
  const first = await upload(h.publisher);
  assert.equal(first.status, 201);
  const site = (await json(first)).site;
  assert.equal(site.url, "https://mes.yhrepeat.com/link/demo-site/");
  const page = await h.admin.get("/link/demo-site/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /hello/);
  assert.match(page.headers.get("content-security-policy")!, /sandbox allow-scripts;/);
  assert.doesNotMatch(page.headers.get("content-security-policy")!, /allow-same-origin/);
  const png = await h.publisher.get(site.qr_url);
  assert.deepEqual([...new Uint8Array(await png.arrayBuffer()).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal((await upload(h.other)).status, 409);
  assert.equal((await upload(h.other, `sites/${site.id}/publish`)).status, 404);
  assert.equal((await h.admin.change("POST", `sites/${site.id}/suspend`)).status, 200);
  assert.equal((await h.publisher.get("/link/demo-site/")).status, 404);
  assert.equal((await upload(h.publisher, `sites/${site.id}/publish`)).status, 409);
});

test("short link generation, access and case", async () => {
  const endpoint = "/link/_api/sites/short-link";
  assert.equal((await h.client().get(endpoint)).status, 401);
  const suggested = (await json(await h.publisher.get(endpoint))).slug as string;
  assert.match(suggested, /^[A-Za-z0-9_~-]{8}$/);
  for (const category of [/[A-Z]/, /[a-z]/, /[0-9]/, /[-_~]/]) assert.match(suggested, category);
  const alternative = (await json(await h.publisher.get(endpoint, { query: { exclude: suggested } }))).slug;
  assert.notEqual(alternative, suggested);

  const slug = "Aa1_~z-9";
  const result = await upload(h.publisher, "sites", slug);
  assert.equal(result.status, 201);
  const site = (await json(result)).site;
  assert.equal(site.url, "https://mes.yhrepeat.com/link/Aa1_~z-9/");
  assert.equal((await h.publisher.get("/link/" + slug)).headers.get("location"), "/link/" + slug + "/");
  assert.equal((await h.publisher.get("/link/" + slug + "/")).status, 200);
  assert.equal((await h.publisher.get("/link/" + slug.toLowerCase() + "/")).status, 404);
  assert.equal((await upload(h.other, "sites", slug)).status, 409);
  assert.equal((await h.publisher.get(site.qr_url)).status, 200);

  const automatic = await upload(h.publisher, "sites", "");
  assert.equal(automatic.status, 201);
  assert.match((await json(automatic)).site.slug, /[-_~]/);
});

test("folder publish and failed update keep the old site", async () => {
  const result = await h.publisher.change("POST", "sites", {
    body: form([["slug", "folder-site"], ["name", "Folder"], ["mode", "folder"],
      ["files", ['<link rel="stylesheet" href="./assets/style.css">', "index.html"]],
      ["files", ["body {}", "assets/style.css"]]]),
  });
  assert.equal(result.status, 201);
  const site = (await json(result)).site;
  assert.equal((await h.publisher.get("/link/folder-site")).status, 308);
  const anon = h.client();
  for (const target of ["/link/folder-site", "/link/folder-site/", "/link/folder-site/assets/style.css"]) {
    for (const [client, status] of [[anon, 401], [h.other, 404]] as const) {
      for (const method of ["GET", "HEAD"]) {
        const denied = await client.open(target, { method, headers: { Range: "bytes=0-9" } });
        assert.equal(denied.status, status, `${method} ${target}`);
        assert.doesNotMatch(await denied.text(), /body \{\}/);
        assert.equal(denied.headers.get("cache-control"), "private, no-store");
      }
    }
  }
  assert.equal((await anon.get("/link/folder-site/", { headers: { "Sec-Fetch-Mode": "navigate" } })).headers.get("location"), "/link/");
  assert.equal(await (await h.publisher.get("/link/folder-site/assets/style.css")).text(), "body {}");
  const bad = await h.publisher.change("POST", `sites/${site.id}/publish`, {
    body: form([["mode", "folder"], ["files", ["invalid", "other.html"]]]),
  });
  assert.equal(bad.status, 422);
  assert.equal((await h.publisher.get("/link/folder-site/assets/style.css")).status, 200);

  assert.equal((await h.publisher.get("/link/folder-site/")).status, 200);
  const cookie = h.publisher.getCookie(ASSET_COOKIE, "/link/folder-site/")!;
  assert.ok(cookie);
  const isolated = h.client();
  isolated.setCookie(ASSET_COOKIE, cookie.value, "/link/");
  const headers = { "Sec-Fetch-Dest": "style" };
  const css = "/link/folder-site/assets/style.css";
  assert.equal(await (await isolated.get(css, { headers })).text(), "body {}");
  for (const target of ["/link/folder-site/", "/link/other-site/s.css", "/link/_api/sites"]) {
    assert.equal((await isolated.get(target, { headers })).status, 401, target);
  }
  await h.publisher.change("DELETE", "session");
  assert.equal((await isolated.get(css, { headers })).status, 401);
});

test("admin can find and grant a MES directory user", async () => {
  const url = "/link/_api/users/mes-directory";
  assert.equal((await h.client().get(url)).status, 401);
  assert.equal((await h.publisher.get(url)).status, 403);
  const result = await json(await h.admin.get(url, { query: { q: "fd-103" } }));
  assert.deepEqual(result.users, [{ mes_id: 103, name: "叶测试", employee_no: "FD-103", granted: false }]);
  assert.equal(result.next_offset, null);
  assert.equal(result.prev_offset, null);
  assert.equal((await h.admin.get(url, { query: { offset: 2 } })).status, 422);
  assert.equal((await h.admin.change("POST", "users", { json: { mes_id: 999 } })).status, 422);
  const created = await h.admin.change("POST", "users", { json: { mes_id: 103, role: "admin" } });
  assert.equal(created.status, 201);
  const user = (await json(created)).user;
  assert.equal(user.login, "叶测试 · FD-103");
  assert.equal(user.role, "admin");
  assert.equal((await json(await h.admin.get(url, { query: { q: "叶测试" } }))).users[0].granted, true);
  assert.equal((await h.admin.change("POST", "users", { json: { mes_id: 103 } })).status, 409);
});

test("OAuth replay, state and unauthorized identity", async () => {
  const client = h.client();
  let callback = await h.oauthCallback(client, "outside");
  assert.equal((await client.get(callback)).headers.get("location"), "/link/?auth=denied");
  assert.equal((await client.get(callback)).headers.get("location"), "/link/?auth=provider_error");
  assert.equal((await json(await client.get("/link/_api/session"))).user, null);
  callback = await h.oauthCallback(client, "alice");
  assert.equal((await client.get(callback + "bad")).headers.get("location"), "/link/?auth=provider_error");
  assert.equal((await json(await client.get("/link/_api/session"))).user, null);
});

test("OAuth token endpoint requires PKCE and consumes the code", async () => {
  const client = h.client();
  const callback = await h.oauthCallback(client, "alice");
  const code = new URL(callback).searchParams.get("code")!;
  const session = h.services.sessionSigner.loads<{ oauth_client: { verifier: string } }>(client.getCookie(SESSION_COOKIE)!.value)!;
  const verifier = session.oauth_client.verifier;
  const secret = createHmac("sha256", h.services.config.secretKey).update("hostpages-oauth-client-v1").digest("hex");
  const authorization = "Basic " + Buffer.from(`hostpages:${secret}`).toString("base64");
  const endpoint = "/link/_api/oauth/token";
  const fields = (overrides: Record<string, string> = {}) => new URLSearchParams({
    grant_type: "authorization_code", code, code_verifier: verifier,
    redirect_uri: "https://mes.yhrepeat.com/link/_api/oauth/callback", ...overrides,
  });
  assert.equal((await client.open(endpoint, { method: "POST", body: fields() })).status, 401);
  assert.equal((await client.open(endpoint, { method: "POST", body: fields({ code_verifier: "x".repeat(48) }),
    headers: { Authorization: authorization } })).status, 400);
  const tokenResponse = await client.open(endpoint, { method: "POST", body: fields(), headers: { Authorization: authorization } });
  assert.equal(tokenResponse.status, 200);
  const profile = await client.get("/link/_api/oauth/userinfo", {
    headers: { Authorization: "Bearer " + (await json(tokenResponse)).access_token },
  });
  assert.equal((await json(profile)).sub, "101");
  assert.equal((await client.open(endpoint, { method: "POST", body: fields(), headers: { Authorization: authorization } })).status, 400);
});

test("logout invalidates the site session", async () => {
  await upload(h.publisher);
  const cookie = h.publisher.getCookie(SESSION_COOKIE, "/link/")!;
  assert.equal((await h.publisher.change("DELETE", "session")).status, 200);
  h.publisher.setCookie(SESSION_COOKIE, cookie.value, "/link/");
  assert.equal((await h.publisher.get("/link/demo-site/")).status, 401);
});

test("revocation and CSRF", async () => {
  await upload(h.publisher);
  assert.equal((await h.publisher.open("/link/_api/sites", { method: "POST" })).status, 403);
  assert.equal((await h.admin.change("PATCH", `users/${h.publisherId}`, { json: { can_publish: false } })).status, 200);
  assert.equal((await upload(h.publisher)).status, 403);
  assert.equal((await h.admin.change("PATCH", `users/${h.publisherId}`, { json: { state: "disabled" } })).status, 200);
  assert.equal((await h.publisher.get("/link/demo-site/")).status, 401);
  assert.equal((await json(await h.publisher.get("/link/_api/session"))).user, null);
});

test("last active admin cannot be demoted", async () => {
  const me = (await json(await h.admin.get("/link/_api/session"))).user;
  const result = await h.admin.change("PATCH", `users/${me.id}`, { json: { role: "publisher" } });
  assert.equal(result.status, 409);
  assert.equal((await json(result)).error, "至少需要保留一位启用的管理员");
});

test("security headers on console, API errors and CSRF rejections", async () => {
  for (const response of [await h.client().get("/link/"), await h.client().get("/link/_api/sites"),
    await h.publisher.open("/link/_api/sites", { method: "POST" })]) {
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.match(response.headers.get("content-security-policy")!, /^default-src 'none'/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
  assert.equal((await h.client().get("/link/_health")).status, 200);
  assert.equal((await h.client().get("/link/_static/app.js")).status, 200);
  assert.equal((await h.client().get("/link/_static/secret.txt")).status, 404);
});
