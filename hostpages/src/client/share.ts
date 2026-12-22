/** 网盘分享页：显示分享内容，按需验证访问密码，提供单文件和打包下载。中英双语。 */
import { $, bytes, html } from "./common.ts";
import { errorText, mountLangToggle, onLangChange, requestJson, translator } from "./i18n.ts";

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

const t = translator({
  pageTitle: { zh: "HostPages · 文件分享", en: "HostPages · File share" },
  docTitle: { zh: "{name} · HostPages 文件分享", en: "{name} · HostPages file share" },
  opening: { zh: "正在打开分享…", en: "Opening share…" },
  folder: { zh: "文件夹 · {count} 个文件", en: "Folder · {count} files" },
  folderOne: { zh: "文件夹 · 1 个文件", en: "Folder · 1 file" },
  file: { zh: "文件", en: "File" },
  sharedBy: { zh: "分享者 {owner}", en: "Shared by {owner}" },
  lockedHint: { zh: "此分享设置了访问密码，请输入后查看。", en: "This share is password protected. Enter the password to view it." },
  password: { zh: "访问密码", en: "Password" },
  open: { zh: "打开分享", en: "Open" },
  noteClosed: { zh: "分享已关闭，只有你和管理员可以打开。", en: "Sharing is turned off. Only you and administrators can open it." },
  noteSuspended: { zh: "已被管理员下架，访客无法打开。", en: "Suspended by an administrator. Visitors cannot open it." },
  noteBypass: { zh: "你是所有者或管理员，无需输入访问密码。", en: "You are the owner or an administrator, so no password is needed." },
  archive: { zh: "打包下载（ZIP）", en: "Download all (ZIP)" },
  colFile: { zh: "文件", en: "File" },
  colSize: { zh: "大小", en: "Size" },
  colActions: { zh: "操作", en: "Actions" },
  download: { zh: "下载", en: "Download" },
  downloadLabel: { zh: "下载 {name}", en: "Download {name}" },
  failedTitle: { zh: "无法打开分享", en: "Unable to open this share" },
});

const shell = $("#share");
const panel = $("#share-panel");
const token = location.pathname.split("/")[3] ?? "";
const apiBase = "/link/_api/share/" + encodeURIComponent(token);
let csrf = "";
/** 当前视图，切换语言时按它重新渲染。 */
let state: { kind: "loading" } | { kind: "locked"; share: ShareInfo } | { kind: "open"; share: ShareInfo; entries: Entry[] }
  | { kind: "failed"; error: unknown } = { kind: "loading" };

function fileLink(path: string): string {
  return apiBase + "/file?" + new URLSearchParams({ path });
}

function header(share: ShareInfo): string {
  const kind = share.kind === "folder" ? (share.files === 1 ? t("folderOne") : t("folder", { count: share.files })) : t("file");
  const meta = [kind, bytes(share.size), t("sharedBy", { owner: share.owner })];
  return '<div class="section-header"><div><h1 class="share-title">' + html(share.name) + "</h1>"
    + '<p class="muted">' + html(meta.join(" · ")) + "</p></div></div>";
}

function lockedView(share: ShareInfo): void {
  const typed = (document.querySelector<HTMLInputElement>("#unlock-form input[name=password]"))?.value ?? "";
  panel.innerHTML = header(share) + '<p class="muted lock-hint">' + t("lockedHint") + "</p>"
    + '<form class="form" id="unlock-form"><label class="field"><span>' + t("password") + "</span>"
    + '<input name="password" type="password" autocomplete="off" required maxlength="64" autofocus></label>'
    + '<p class="form-error" role="alert" hidden></p>'
    + '<div class="actions"><button class="button primary" type="submit">' + t("open") + "</button></div></form>";
  const form = $<HTMLFormElement>("#unlock-form");
  const input = form.elements.namedItem("password") as HTMLInputElement;
  input.value = typed;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $<HTMLButtonElement>('[type="submit"]', form);
    const error = $(".form-error", form);
    button.disabled = true;
    error.hidden = true;
    try {
      await requestJson(apiBase + "/unlock", {
        method: "POST", body: JSON.stringify({ password: input.value }),
        headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": csrf },
      });
      await load();
    } catch (failure) {
      error.textContent = errorText(failure);
      error.hidden = false;
      button.disabled = false;
    }
  });
}

function openView(share: ShareInfo, entries: Entry[]): void {
  const notes: string[] = [];
  if (share.manager && !share.shared) notes.push(t("noteClosed"));
  if (share.manager && share.state !== "active") notes.push(t("noteSuspended"));
  if (share.manager && share.protected) notes.push(t("noteBypass"));
  const archive = share.kind === "folder"
    ? '<a class="button primary" href="' + html(apiBase + "/archive") + '">' + t("archive") + "</a>" : "";
  panel.innerHTML = header(share)
    + notes.map((note) => '<p class="notice">' + html(note) + "</p>").join("")
    + (archive ? '<div class="actions share-actions">' + archive + "</div>" : "")
    + '<div class="table-wrap"><table><thead><tr><th scope="col">' + t("colFile") + '</th><th scope="col">' + t("colSize") + "</th>"
    + '<th scope="col" class="right">' + t("colActions") + "</th></tr></thead><tbody>"
    + entries.map((entry) => '<tr><td class="name">' + html(entry.path) + "</td><td>" + html(bytes(entry.size))
      + '</td><td class="right"><a class="button compact" href="' + html(fileLink(entry.path)) + '" aria-label="'
      + html(t("downloadLabel", { name: entry.path })) + '">' + t("download") + "</a></td></tr>").join("")
    + "</tbody></table></div>";
}

function render(): void {
  document.title = state.kind === "locked" || state.kind === "open" ? t("docTitle", { name: state.share.name }) : t("pageTitle");
  switch (state.kind) {
    case "loading":
      panel.innerHTML = '<p class="muted">' + t("opening") + "</p>";
      break;
    case "locked":
      lockedView(state.share);
      break;
    case "open":
      openView(state.share, state.entries);
      break;
    case "failed":
      panel.innerHTML = '<h1 class="share-title">' + t("failedTitle") + '</h1><p class="muted">' + html(errorText(state.error)) + "</p>";
  }
}

async function load(): Promise<void> {
  try {
    const data = await requestJson<{ share: ShareInfo; entries: Entry[] | null; csrf: string }>(apiBase, {
      headers: { Accept: "application/json" },
    });
    csrf = data.csrf;
    state = data.share.locked || !data.entries ? { kind: "locked", share: data.share }
      : { kind: "open", share: data.share, entries: data.entries };
  } catch (failure) {
    state = { kind: "failed", error: failure };
  }
  render();
  shell.removeAttribute("aria-busy");
}

mountLangToggle($<HTMLButtonElement>("#lang-toggle"));
onLangChange(render);
render();
void load();
