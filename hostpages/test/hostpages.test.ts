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
  assert.equal(site.url, "https://hostpages.example.com/link/demo-site/");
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
  assert.equal(site.url, "https://hostpages.example.com/link/Aa1_~z-9/");
  assert.equal((await h.publisher.get("/link/" + slug)).headers.get("location"), "/link/" + slug + "/");
  assert.equal((await h.publisher.get("/link/" + slug + "/")).status, 200);
  assert.equal((await h.publisher.get("/link/" + slug.toLowerCase() + "/")).status, 404);
  assert.equal((await upload(h.other, "sites", slug)).status, 409);
  assert.equal((await h.publisher.get(site.qr_url)).status, 200);

  const automatic = await upload(h.publisher, "sites", "");
  assert.equal(automatic.status, 201);
  assert.match((await json(automatic)).site.slug, /[-_~]/);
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
    redirect_uri: "https://hostpages.example.com/link/_api/oauth/callback", ...overrides,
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

test("folder publish is public without a password and failed update keeps the old site", async () => {
  const result = await h.publisher.change("POST", "sites", {
    body: form([["slug", "folder-site"], ["name", "Folder"], ["mode", "folder"],
      ["files", ['<link rel="stylesheet" href="./assets/style.css">', "index.html"]],
      ["files", ["body {}", "assets/style.css"]]]),
  });
  assert.equal(result.status, 201);
  const site = (await json(result)).site;
  assert.equal(site.protected, false);
  assert.equal(site.password, null);
  assert.equal((await h.publisher.get("/link/folder-site")).status, 308);
  // 未设密码：匿名访客、其他用户、沙箱子资源请求都能直接访问。
  const anon = h.client();
  for (const client of [anon, h.other]) {
    assert.equal((await client.get("/link/folder-site")).status, 308);
    const page = await client.get("/link/folder-site/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /^sandbox allow-scripts;/);
    assert.equal(await (await client.get("/link/folder-site/assets/style.css", { headers: { "Sec-Fetch-Dest": "style" } })).text(), "body {}");
  }
  assert.equal(anon.getCookie(ASSET_COOKIE), undefined); // 公开站点无需资源凭证
  // 不存在或已下线的站点仍为 404。
  assert.equal((await anon.get("/link/no-such-site/")).status, 404);
  const bad = await h.publisher.change("POST", `sites/${site.id}/publish`, {
    body: form([["mode", "folder"], ["files", ["invalid", "other.html"]]]),
  });
  assert.equal(bad.status, 422);
  assert.equal((await anon.get("/link/folder-site/assets/style.css")).status, 200);
  assert.equal((await h.publisher.change("POST", `sites/${site.id}/unpublish`)).status, 200);
  assert.equal((await anon.get("/link/folder-site/")).status, 404);
  assert.equal((await h.publisher.get("/link/folder-site/")).status, 404);
});

test("folder publish skips hidden files such as .DS_Store and unsupported types", async () => {
  const result = await h.publisher.change("POST", "sites", {
    body: form([["slug", "mac-folder"], ["name", "Mac"], ["mode", "folder"],
      ["files", ["<h1>mac</h1>", "index.html"]], ["files", ["junk", ".DS_Store"]], ["files", ["junk", "img/.DS_Store"]],
      ["files", ["ref: x", ".git/HEAD"]], ["files", ["# notes", "README.md"]], ["files", ["p{}", "css/a.css"]]]),
  });
  assert.equal(result.status, 201, await result.clone().text());
  const body = await json(result);
  assert.equal(body.skipped, 4);
  const site = body.site;
  const files = (await json(await h.publisher.get(`/link/_api/sites/${site.id}/files`))).files;
  assert.deepEqual(files.map((file: { path: string }) => file.path), ["css/a.css", "index.html"]);
  // 只有隐藏文件、没有首页时仍然报错。
  const empty = await h.publisher.change("POST", "sites", {
    body: form([["slug", "only-junk"], ["name", "J"], ["mode", "folder"], ["files", ["junk", ".DS_Store"]]]),
  });
  assert.equal(empty.status, 422);
});

test("password-protected site: lock page, unlock, asset grant, change and clear", async () => {
  const created = await h.publisher.change("POST", "sites", {
    body: form([["slug", "secret-site"], ["name", "内部周报"], ["password", "pass-1234"], ["mode", "folder"],
      ["files", ['<script src="./app.js"></script>', "index.html"]], ["files", ["console.log(1)", "app.js"]]]),
  });
  assert.equal(created.status, 201);
  const site = (await json(created)).site;
  assert.equal(site.protected, true);
  assert.equal(site.password, "pass-1234");
  assert.equal((await json(await h.admin.get("/link/_api/sites"))).sites[0].password, "pass-1234");

  const visitor = h.client();
  const locked = await visitor.get("/link/secret-site/");
  assert.equal(locked.status, 401);
  const lockHtml = await locked.text();
  assert.match(lockHtml, /site-lock\.js/);
  assert.doesNotMatch(lockHtml, /console\.log/);
  assert.match(locked.headers.get("content-security-policy")!, /^default-src 'none'/);
  assert.equal((await visitor.get("/link/secret-site/app.js", { headers: { "Sec-Fetch-Dest": "script" } })).status, 401);
  const info = await json(await visitor.get("/link/_api/site-access/secret-site"));
  assert.deepEqual([info.name, info.locked], ["内部周报", true]);
  assert.equal(JSON.stringify(info).includes("pass-1234"), false);
  const unlock = (password: string, client = visitor) => client.change("POST", "site-access/secret-site", {
    json: { password }, headers: { "X-Real-IP": "203.0.113.7" },
  });
  const wrong = await unlock("wrong-pass");
  assert.equal(wrong.status, 403);
  assert.equal((await json(wrong)).code, "password_incorrect");
  assert.equal((await json(await visitor.get("/link/_api/site-access/no-such-site"))).code, "site_not_found");
  assert.equal((await unlock("pass-1234")).status, 200);
  const page = await visitor.get("/link/secret-site/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /app\.js/);

  // 沙箱中的子资源请求不带会话，只凭绑定站点的资源凭证。
  const grant = visitor.getCookie(ASSET_COOKIE, "/link/secret-site/")!;
  assert.ok(grant);
  const sandbox = h.client();
  sandbox.setCookie(ASSET_COOKIE, grant.value, "/link/");
  const headers = { "Sec-Fetch-Dest": "script" };
  assert.equal(await (await sandbox.get("/link/secret-site/app.js", { headers })).text(), "console.log(1)");
  assert.equal((await sandbox.get("/link/secret-site/", { headers })).status, 401);
  assert.equal((await sandbox.get("/link/_api/sites", { headers })).status, 401);

  // 所有者和管理员免密，其他用户需要密码。
  assert.equal((await h.publisher.get("/link/secret-site/")).status, 200);
  assert.equal((await h.admin.get("/link/secret-site/")).status, 200);
  assert.equal((await h.other.get("/link/secret-site/")).status, 401);

  // 修改密码后，已解锁的访客和旧资源凭证都失效。
  assert.equal((await h.other.change("PATCH", `sites/${site.id}`, { json: { password: "hack-1234" } })).status, 404);
  const changed = await h.publisher.change("PATCH", `sites/${site.id}`, { json: { password: "pass-5678" } });
  assert.equal((await json(changed)).site.password, "pass-5678");
  assert.equal((await visitor.get("/link/secret-site/")).status, 401);
  assert.equal((await sandbox.get("/link/secret-site/app.js", { headers })).status, 401);
  // 更新内容不影响密码。
  const republished = await h.publisher.change("POST", `sites/${site.id}/publish`, {
    body: form([["mode", "html"], ["files", ["<p>v2</p>", "index.html"]]]),
  });
  assert.equal((await json(republished)).site.password, "pass-5678");
  // 取消密码后公开。
  const cleared = await h.publisher.change("PATCH", `sites/${site.id}`, { json: { password: null } });
  assert.equal((await json(cleared)).site.protected, false);
  assert.equal(await (await h.client().get("/link/secret-site/")).text(), "<p>v2</p>");
  assert.equal((await h.publisher.change("PATCH", `sites/${site.id}`, { json: { password: "abc" } })).status, 422);
});

test("site unlock attempts are rate limited per client", async () => {
  await h.publisher.change("POST", "sites", {
    body: form([["slug", "limit-site"], ["name", "L"], ["password", "right-pass"], ["mode", "html"], ["files", ["x", "a.html"]]]),
  });
  const visitor = h.client();
  const attempt = (password: string) => visitor.change("POST", "site-access/limit-site", {
    json: { password }, headers: { "X-Real-IP": "198.51.100.4" },
  });
  for (let index = 0; index < 10; index += 1) assert.equal((await attempt("bad-" + index)).status, 403);
  const limited = await attempt("right-pass");
  assert.equal(limited.status, 429);
  assert.equal((await json(limited)).code, "too_many_attempts");
});

test("logout and revocation remove owner bypass on protected sites", async () => {
  await h.publisher.change("POST", "sites", {
    body: form([["slug", "demo-site"], ["name", "Demo"], ["password", "pass-1234"], ["mode", "html"], ["files", ["<h1>x</h1>", "a.html"]]]),
  });
  assert.equal((await h.publisher.get("/link/demo-site/")).status, 200);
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
  assert.equal((await h.publisher.get("/link/_api/sites")).status, 401);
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
