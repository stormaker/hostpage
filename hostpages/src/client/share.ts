/** 网盘分享页：显示分享内容，按需验证访问密码，提供单文件和打包下载。 */
import { $, bytes, html, type ApiError } from "./common.ts";

interface ShareInfo {
  name: string;
  kind: "file" | "folder";
  size: number;
  files: number;
  owner: string;
  created_at: string;
  protected: boolean;
  locked: boolean;
  manager: boolean;
  shared: boolean;
  state: "active" | "suspended";
}

interface Entry {
  path: string;
  size: number;
}

const shell = $("#share");
const panel = $("#share-panel");
const token = location.pathname.split("/")[3] ?? "";
const apiBase = "/link/_api/share/" + encodeURIComponent(token);
let csrf = "";

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") {
    headers["X-CSRF-Token"] = csrf;
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(apiBase + path, {
    method, headers, credentials: "same-origin", body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null) as (T & ApiError) | null;
  if (!response.ok) throw new Error(data?.error || "请求失败（" + response.status + "）");
  return data as T;
}

function fileLink(path: string): string {
  return apiBase + "/file?" + new URLSearchParams({ path });
}

function header(share: ShareInfo): string {
  const meta = [share.kind === "folder" ? "文件夹 · " + share.files + " 个文件" : "文件", bytes(share.size), "分享者 " + share.owner];
  return '<div class="section-header"><div><h1 class="share-title">' + html(share.name) + "</h1>"
    + '<p class="muted">' + html(meta.join(" · ")) + "</p></div></div>";
}

function lockedView(share: ShareInfo): void {
  panel.innerHTML = header(share)
    + '<form class="form" id="unlock-form"><label class="field"><span>访问密码</span>'
    + '<input name="password" type="password" autocomplete="off" required maxlength="64" autofocus></label>'
    + '<p class="form-error" role="alert" hidden></p>'
    + '<div class="actions"><button class="button primary" type="submit">打开分享</button></div></form>';
  const form = $<HTMLFormElement>("#unlock-form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $<HTMLButtonElement>('[type="submit"]', form);
    const error = $(".form-error", form);
    button.disabled = true;
    error.hidden = true;
    try {
      await request("/unlock", "POST", { password: (form.elements.namedItem("password") as HTMLInputElement).value });
      await load();
    } catch (failure) {
      error.textContent = (failure as Error).message;
      error.hidden = false;
      button.disabled = false;
    }
  });
}

function openView(share: ShareInfo, entries: Entry[]): void {
  const notes: string[] = [];
  if (share.manager && !share.shared) notes.push("分享已关闭，只有你和管理员可以打开。");
  if (share.manager && share.state !== "active") notes.push("已被管理员下架，访客无法打开。");
  if (share.manager && share.protected) notes.push("你是所有者或管理员，无需输入访问密码。");
  const archive = share.kind === "folder"
    ? '<a class="button primary" href="' + html(apiBase + "/archive") + '">打包下载（ZIP）</a>' : "";
  panel.innerHTML = header(share)
    + notes.map((note) => '<p class="notice">' + html(note) + "</p>").join("")
    + (archive ? '<div class="actions share-actions">' + archive + "</div>" : "")
    + '<div class="table-wrap"><table><thead><tr><th scope="col">文件</th><th scope="col">大小</th>'
    + '<th scope="col" class="right">操作</th></tr></thead><tbody>'
    + entries.map((entry) => '<tr><td class="name">' + html(entry.path) + "</td><td>" + html(bytes(entry.size))
      + '</td><td class="right"><a class="button compact" href="' + html(fileLink(entry.path)) + '">下载</a></td></tr>').join("")
    + "</tbody></table></div>";
}

async function load(): Promise<void> {
  try {
    const data = await request<{ share: ShareInfo; entries: Entry[] | null; csrf: string }>("");
    csrf = data.csrf;
    document.title = data.share.name + " · HostPages 文件分享";
    if (data.share.locked || !data.entries) lockedView(data.share);
    else openView(data.share, data.entries);
  } catch (failure) {
    panel.innerHTML = '<h1 class="share-title">无法打开分享</h1><p class="muted">' + html((failure as Error).message) + "</p>";
  } finally {
    shell.removeAttribute("aria-busy");
  }
}

void load();
