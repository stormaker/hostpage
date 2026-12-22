/** 设了访问密码的网站：访客输入密码后重新载入页面。 */
import { $, html, type ApiError } from "./common.ts";

const shell = $("#share");
const panel = $("#lock-panel");
const rawSlug = location.pathname.split("/")[2] ?? "";
const endpoint = "/link/_api/site-access/" + rawSlug;

async function request<T>(method = "GET", body?: unknown, csrf = ""): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") Object.assign(headers, { "Content-Type": "application/json", "X-CSRF-Token": csrf });
  const response = await fetch(endpoint, {
    method, headers, credentials: "same-origin", body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null) as (T & ApiError) | null;
  if (!response.ok) throw new Error(data?.error || "请求失败（" + response.status + "）");
  return data as T;
}

async function load(): Promise<void> {
  try {
    const info = await request<{ name: string; locked: boolean; csrf: string }>();
    if (!info.locked) {
      location.reload();
      return;
    }
    document.title = info.name + " · 需要访问密码";
    panel.innerHTML = '<h1 class="share-title">' + html(info.name) + "</h1>"
      + '<p class="muted">此网页设置了访问密码，请输入后查看。</p>'
      + '<form class="form lock-form" id="unlock-form"><label class="field"><span>访问密码</span>'
      + '<input name="password" type="password" autocomplete="off" required maxlength="64" autofocus></label>'
      + '<p class="form-error" role="alert" hidden></p>'
      + '<div class="actions"><button class="button primary" type="submit">打开网页</button></div></form>';
    const form = $<HTMLFormElement>("#unlock-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = $<HTMLButtonElement>('[type="submit"]', form);
      const error = $(".form-error", form);
      button.disabled = true;
      error.hidden = true;
      try {
        await request("POST", { password: (form.elements.namedItem("password") as HTMLInputElement).value }, info.csrf);
        location.reload();
      } catch (failure) {
        error.textContent = (failure as Error).message;
        error.hidden = false;
        button.disabled = false;
      }
    });
  } catch (failure) {
    panel.innerHTML = '<h1 class="share-title">无法打开网页</h1><p class="muted">' + html((failure as Error).message) + "</p>";
  } finally {
    shell.removeAttribute("aria-busy");
  }
}

void load();
