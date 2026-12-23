import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";
import { createApp } from "../src/server/app.ts";
import type { AppEnv, MesAccount, MesIdentity, Services } from "../src/server/context.ts";

export const ORIGIN = "https://hostpages.example.com";
const STATIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "static");

interface Cookie {
  name: string;
  value: string;
  path: string;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  json?: unknown;
  query?: Record<string, string | number>;
}

/** 带 Cookie 罐的测试客户端，模拟浏览器对 app.request 的调用。 */
export class Client {
  cookies: Cookie[] = [];
  readonly app: Hono<AppEnv>;

  constructor(app: Hono<AppEnv>) {
    this.app = app;
  }

  cookieHeader(pathname: string): string {
    return this.cookies.filter((cookie) => pathname.startsWith(cookie.path))
      .sort((a, b) => b.path.length - a.path.length)
      .map((cookie) => `${cookie.name}=${encodeURIComponent(cookie.value)}`).join("; ");
  }

  getCookie(name: string, cookiePath?: string): Cookie | undefined {
    return this.cookies.find((cookie) => cookie.name === name && (!cookiePath || cookie.path === cookiePath));
  }

  setCookie(name: string, value: string, cookiePath = "/link/"): void {
    this.cookies = this.cookies.filter((cookie) => !(cookie.name === name && cookie.path === cookiePath));
    this.cookies.push({ name, value, path: cookiePath });
  }

  async open(target: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(target, ORIGIN);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { ...options.headers };
    const cookie = this.cookieHeader(url.pathname);
    if (cookie) headers.Cookie = cookie;
    let body = options.body;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["Content-Type"] = "application/json";
    }
    const response = await this.app.request(url.href, { method: options.method ?? "GET", headers, body });
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(";").map((part) => part.trim());
      const index = pair!.indexOf("=");
      const name = pair!.slice(0, index);
      const value = decodeURIComponent(pair!.slice(index + 1));
      const cookiePath = attributes.find((part) => part.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
      const removed = attributes.some((part) => part.toLowerCase() === "max-age=0");
      this.cookies = this.cookies.filter((item) => !(item.name === name && item.path === cookiePath));
      if (!removed) this.cookies.push({ name, value, path: cookiePath });
    }
    return response;
  }

  get(target: string, options: Omit<RequestOptions, "method"> = {}): Promise<Response> {
    return this.open(target, options);
  }

  async csrf(): Promise<string> {
    return ((await (await this.get("/link/_api/session")).json()) as { csrf: string }).csrf;
  }

  async change(method: string, apiPath: string, options: Omit<RequestOptions, "method"> = {}): Promise<Response> {
    const csrf = await this.csrf();
    return this.open("/link/_api/" + apiPath, { ...options, method, headers: { ...options.headers, "X-CSRF-Token": csrf } });
  }
}

export function form(entries: [string, string | [Uint8Array | string, string]][]): FormData {
  const data = new FormData();
  for (const [key, value] of entries) {
    if (typeof value === "string") data.append(key, value);
    else data.append(key, new Blob([value[0] as BlobPart]), value[1]);
  }
  return data;
}

export async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return await response.json() as T;
}

export interface Harness {
  app: Hono<AppEnv>;
  services: Services;
  admin: Client;
  publisher: Client;
  other: Client;
  publisherId: number;
  client(): Client;
  login(client: Client, token: string): Promise<void>;
  oauthCallback(client: Client, token: string): Promise<string>;
  cleanup(): void;
}

export async function setup(): Promise<Harness> {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "hostpages-test-"));
  const identities: Record<string, MesIdentity> = {
    admin: { id: 100, role: "admin", name: "Admin", employeeNo: "100" },
    alice: { id: 101, role: "publisher", name: "Alice", employeeNo: "101" },
    bob: { id: 102, role: "publisher", name: "Bob", employeeNo: "102" },
    outside: { id: 103, role: "publisher", name: "Outside", employeeNo: "103" },
  };
  const directory = new Map<number, MesAccount>([
    [101, { id: 101, name: "Alice", employee_no: "FD-101" }],
    [102, { id: 102, name: "Bob", employee_no: "FD-102" }],
    [103, { id: 103, name: "叶测试", employee_no: "FD-103" }],
  ]);
  const { app, services } = createApp({
    config: { data, origin: ORIGIN, staticDir: STATIC },
    mes: {
      identity: async (bearer) => identities[bearer] ?? null,
      search: async (query, offset) => {
        const matches = [...directory.values()].filter((account) =>
          [account.name, account.employee_no].some((field) => field.toLowerCase().includes(query.toLowerCase())));
        return { rows: matches.slice(offset, offset + 25), hasMore: matches.length > offset + 25 };
      },
      get: async (id) => directory.get(id) ?? null,
    },
  });

  async function oauthCallback(client: Client, token: string): Promise<string> {
    const location = (await client.get("/link/_api/oauth/start")).headers.get("location")!;
    const page = await client.get(location);
    if (page.status !== 200) throw new Error("authorize page " + page.status);
    const csrf = await client.csrf();
    const result = await client.open(location, { method: "POST", headers: { Authorization: `Bearer ${token}`, "X-CSRF-Token": csrf } });
    if (result.status !== 200) throw new Error("authorize " + result.status);
    return (await json<{ redirect: string }>(result)).redirect;
  }

  async function login(client: Client, token: string): Promise<void> {
    const callback = await oauthCallback(client, token);
    const location = (await client.get(callback)).headers.get("location");
    if (location !== "/link/") throw new Error("login failed: " + location);
  }

  const admin = new Client(app);
  const publisher = new Client(app);
  const other = new Client(app);
  await login(admin, "admin");
  let publisherId = 0;
  for (const [mesId, name, client] of [[101, "alice", publisher], [102, "bob", other]] as const) {
    const result = await admin.change("POST", "users", { json: { mes_id: mesId, login: name, role: "publisher", can_publish: true } });
    if (result.status !== 201) throw new Error("create user " + result.status);
    if (name === "alice") publisherId = (await json(result)).user.id;
    await login(client, name);
  }
  return {
    app, services, admin, publisher, other, publisherId, login, oauthCallback,
    client: () => new Client(app),
    cleanup: () => {
      services.db.close();
      fs.rmSync(data, { recursive: true, force: true });
    },
  };
}
