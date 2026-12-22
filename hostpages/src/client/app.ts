/** HostPages 管理台：网站、网盘和用户管理。 */
import { $, bytes, html, shanghaiTime, type ApiError } from "./common.ts";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES, PASSWORD_MAX, PASSWORD_MIN, blockedName } from "../shared/rules.ts";

type Role = "admin" | "publisher";

interface User {
  id: number;
  mes_id: number;
  login: string;
  role: Role;
  state: "active" | "disabled";
  can_publish: boolean;
}

interface Site {
  id: number;
  owner_id: number;
  name: string;
  slug: string;
  state: "live" | "offline" | "suspended";
  login: string;
  updated_at: string;
  url: string;
  qr_url: string | null;
  protected: boolean;
  /** 访问密码明文，仅所有者和管理员可见。 */
  password: string | null;
}

interface DriveItem {
  id: number;
  owner_id: number;
  login: string;
  name: string;
  kind: "file" | "folder";
  size: number;
  files: number;
  state: "active" | "suspended";
  shared: boolean;
  protected: boolean;
  /** 访问密码明文，仅所有者和管理员可见；未设置或旧数据无法还原时为 null。 */
  password: string | null;
  created_at: string;
  updated_at: string;
  url: string;
  qr_url: string;
}

interface SessionInfo {
  user: User | null;
  csrf: string;
}

interface DirectoryUser {
  mes_id: number;
  name: string;
  employee_no: string;
  granted: boolean;
}

type Section = "sites" | "drive" | "users";

const app = $("#app");
const notification = $("#notification");
const apiRoot = "/link/_api/";
const siteRoot = "/link/";
const view: { user: User | null; csrf: string; section: Section; sites: Site[]; drive: DriveItem[]; users: User[] } = {
  user: null, csrf: "", section: "sites", sites: [], drive: [], users: [],
};
const siteStatuses: Record<string, string> = { draft: "草稿", live: "已发布", offline: "已下线", suspended: "管理员下架" };
const driveStatuses: Record<string, string> = { active: "正常", suspended: "管理员下架" };
const userStatuses: Record<string, string> = { active: "启用", disabled: "停用" };
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function me(): User {
  if (!view.user) throw new Error("未登录");
  return view.user;
}

function safePath(value: string | null | undefined, prefix = siteRoot): string {
  if (!value) return "";
  try {
    const url = new URL(value, location.origin);
    const valid = url.origin === location.origin && url.pathname.startsWith(prefix) && !url.username && !url.password;
    return valid ? url.href : "";
  } catch {
    return "";
  }
}

function notice(message: string): void {
  clearTimeout(noticeTimer);
  notification.textContent = message;
  notification.hidden = false;
  noticeTimer = setTimeout(() => { notification.hidden = true; }, 4500);
}

async function api<T = Record<string, unknown>>(path: string, method = "GET", body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") headers["X-CSRF-Token"] = view.csrf;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(apiRoot + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin",
  });
  const data = await response.json().catch(() => null) as (T & ApiError) | null;
  if (!response.ok) throw new Error(data?.error || "请求失败（" + response.status + "）");
  return (data ?? {}) as T;
}

function upload<T>(path: string, body: FormData, progress: HTMLProgressElement, doneText = "已上传，正在发布…"): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", apiRoot + path);
    request.setRequestHeader("Accept", "application/json");
    request.setRequestHeader("X-CSRF-Token", view.csrf);
    request.responseType = "json";
    request.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable) return;
      progress.value = event.loaded / event.total * 100;
      const caption = $("[data-progress-caption]", progress.parentElement!);
      caption.textContent = event.loaded === event.total ? doneText : "正在上传 " + Math.floor(progress.value) + "%";
    });
    request.addEventListener("load", () => {
      const response = request.response as (T & ApiError) | null;
      if (request.status >= 200 && request.status < 300 && response) resolve(response);
      else reject(new Error(response?.error || "上传失败（" + request.status + "）"));
    });
    request.addEventListener("error", () => reject(new Error("上传中断，请检查网络后重试。")));
    request.send(body);
  });
}

function bindForm(form: HTMLFormElement, handler: (form: HTMLFormElement) => Promise<void>): void {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $<HTMLButtonElement>('[type="submit"]', form);
    const error = $(".form-error", form);
    button.disabled = true;
    error.hidden = true;
    try {
      await handler(form);
    } catch (failure) {
      error.textContent = (failure as Error).message;
      error.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
}

function field<T extends Element = HTMLInputElement>(form: HTMLFormElement, name: string): T {
  return form.elements.namedItem(name) as unknown as T;
}

function copyText(text: string, done: string): void {
  if (!navigator.clipboard) {
    notice("请手动选中并复制上方地址。");
    return;
  }
  navigator.clipboard.writeText(text).then(() => notice(done)).catch(() => notice("复制失败，请手动选中并复制上方地址。"));
}

function loginScreen(): void {
  const authResult = new URLSearchParams(location.search).get("auth") ?? "";
  const messages: Record<string, string> = {
    denied: "该壹禾MES 账号尚未获准使用 HostPages，请联系管理员开通权限。",
    provider_error: "壹禾MES 登录未完成，请重试。",
  };
  const oauthError = Object.hasOwn(messages, authResult) ? messages[authResult] : "";
  app.innerHTML = '<main id="main" class="login-shell">'
    + '<section class="login-brand"><div class="brand">HostPages</div><h1>网页托管与网盘</h1>'
    + "<p>发布 HTML 网页和前端项目，上传文件并通过链接分享。</p></section>"
    + '<section class="login-panel"><div class="panel"><h2>登录管理台</h2><div class="form">'
    + (oauthError ? '<p class="form-error" role="alert">' + oauthError + "</p>" : "")
    + '<a class="button primary" href="/link/_api/oauth/start">使用壹禾MES 登录</a>'
    + "</div></div></section></main>";
}

function signedInShell(): void {
  const user = me();
  const usersButton = user.role === "admin" ? '<button type="button" data-tab="users">用户管理</button>' : "";
  const siteLabel = user.role === "admin" ? "网站管理" : "我的网站";
  app.innerHTML = '<div class="console"><aside class="sidebar"><div class="brand">HostPages</div>'
    + '<nav class="nav" aria-label="管理台导航"><button type="button" data-tab="sites">' + siteLabel + "</button>"
    + '<button type="button" data-tab="drive">网盘</button>'
    + usersButton + '</nav><div class="sidebar-footer"><small>' + html(user.login) + "</small>"
    + '<button type="button" class="side-action" id="sign-out">退出登录</button></div></aside>'
    + '<main id="main" class="page"></main></div>';
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    button.addEventListener("click", () => void navigate(button.dataset.tab as Section));
  }
  $("#sign-out").addEventListener("click", async (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    try {
      await api("session", "DELETE");
      await openSession(await api<SessionInfo>("session"));
    } catch (error) {
      notice((error as Error).message);
      button.disabled = false;
    }
  });
}

async function openSession(session: SessionInfo): Promise<void> {
  view.user = session.user;
  view.csrf = session.csrf;
  app.removeAttribute("aria-busy");
  if (!view.user) {
    loginScreen();
    return;
  }
  signedInShell();
  await navigate("sites");
}

function main(): HTMLElement {
  return $("#main");
}

function markSection(section: Section): void {
  view.section = section;
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    if (button.dataset.tab === section) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

let navigation = 0;

async function navigate(section: Section): Promise<void> {
  const token = ++navigation;
  markSection(section);
  main().textContent = "正在加载…";
  try {
    const data = await api<{ sites?: Site[]; items?: DriveItem[]; users?: User[] }>(section);
    if (token !== navigation) return;
    if (section === "sites") {
      view.sites = data.sites ?? [];
      sitesScreen();
    } else if (section === "drive") {
      view.drive = data.items ?? [];
      driveScreen();
    } else {
      view.users = data.users ?? [];
      usersScreen();
    }
  } catch (error) {
    if (token !== navigation) return;
    main().innerHTML = '<p class="form-error" role="alert">' + html((error as Error).message)
      + '</p><p><button class="button" type="button" id="retry-load">重试</button></p>';
    $("#retry-load").addEventListener("click", () => void navigate(section));
  }
}

function status(value: string, known: Record<string, string>): string {
  if (!Object.hasOwn(known, value)) return html(value);
  return '<span class="status ' + value + '">' + known[value] + "</span>";
}

/** 复制链接；有密码时一并复制。protectedLink 表示设了密码但明文不可得（升级前设置）。 */
function copyLink(url: string, password: string | null | undefined, protectedLink = false): void {
  copyText(password ? "链接：" + url + "\n访问密码：" + password : url, password ? "链接和密码已复制。"
    : protectedLink ? "链接已复制。该密码设置于升级前无法查看，请重新设置密码后再复制。" : "链接已复制。");
}

function accessBadge(isProtected: boolean): string {
  return isProtected ? '<span class="badge">有密码</span>' : '<span class="badge">公开</span>';
}

// ---------------------------------------------------------------- 网站

function sitesScreen(): void {
  const user = me();
  const admin = user.role === "admin";
  const create = user.can_publish ? '<button class="button primary" id="site-add" type="button">创建网站</button>' : "";
  const noPublish = user.can_publish ? "" : '<p class="notice">请联系管理员开通发布权限。</p>';
  main().innerHTML = '<header class="page-header"><div><h1>' + (admin ? "网站管理" : "我的网站")
    + '</h1><p class="muted">查看发布状态、更新网页和复制访问地址。</p></div>' + create
    + '</header><section class="panel"><div class="section-header"><h2>站点列表</h2>'
    + '<input class="filter" id="filter-sites" type="search" aria-label="搜索站点" placeholder="按名称或地址搜索">'
    + "</div>" + noPublish + '<div id="site-rows"></div></section>';
  const filter = $<HTMLInputElement>("#filter-sites");
  const rows = $("#site-rows");
  function paint(): void {
    const query = filter.value.trim().toLowerCase();
    const results = view.sites.filter((site) =>
      [site.name, site.slug, site.login].some((value) => String(value ?? "").toLowerCase().includes(query)));
    if (!results.length) {
      rows.innerHTML = '<p class="empty">' + (query ? "没有符合条件的站点。" : "还没有托管网站。") + "</p>";
      return;
    }
    rows.innerHTML = '<div class="table-wrap"><table><thead><tr><th scope="col">网站</th>'
      + (admin ? '<th scope="col">所有者</th>' : "") + '<th scope="col">状态</th><th scope="col" class="right">操作</th>'
      + "</tr></thead><tbody>" + results.map((site) =>
        '<tr><td><b class="name">' + html(site.name) + '</b><span class="address">' + html(siteRoot + site.slug)
        + "</span></td>" + (admin ? "<td>" + html(site.login) + "</td>" : "")
        + "<td>" + status(site.state, siteStatuses) + (site.state === "live" ? accessBadge(site.protected) : "")
        + '</td><td class="right"><div class="row-actions">' + quickLinks(site)
        + '<button type="button" class="button compact" data-site-id="' + html(site.id) + '">查看详情</button></div></td></tr>')
        .join("") + "</tbody></table></div>";
    for (const button of rows.querySelectorAll<HTMLButtonElement>("[data-copy-site]")) {
      button.addEventListener("click", () => {
        const site = results.find((entry) => String(entry.id) === button.dataset.copySite);
        if (site) copyLink(safePath(site.url), site.password, site.protected);
      });
    }
    for (const button of rows.querySelectorAll<HTMLButtonElement>("[data-site-id]")) {
      button.addEventListener("click", () => {
        const item = results.find((site) => String(site.id) === button.dataset.siteId);
        if (item) siteDetails(item);
      });
    }
  }
  filter.addEventListener("input", paint);
  document.querySelector("#site-add")?.addEventListener("click", () => siteEditor());
  paint();
}

/** 已发布站点在列表中直接提供「打开」和「复制链接（和密码）」。 */
function quickLinks(site: Site): string {
  const url = site.state === "live" ? safePath(site.url) : "";
  if (!url) return "";
  return '<a class="button compact" target="_blank" rel="noopener noreferrer" href="' + html(url) + '" aria-label="在新页面打开 '
    + html(site.name) + '">打开</a><button type="button" class="button compact" data-copy-site="' + html(site.id)
    + '">' + (site.password ? "复制链接和密码" : "复制链接") + "</button>";
}

function fileFields(): string {
  return '<fieldset><legend>上传方式</legend><div class="actions">'
    + '<label class="check"><input name="mode" type="radio" value="html" checked> HTML 文件</label>'
    + '<label class="check"><input name="mode" type="radio" value="folder"> 项目文件夹</label></div></fieldset>'
    + '<label class="field" data-file="html"><span>HTML 文件</span>'
    + '<input type="file" name="html_file" accept=".html,.htm,text/html" required>'
    + "<small>上传包含必要样式和脚本的独立网页。</small></label>"
    + '<label class="field" data-file="folder" hidden><span>项目文件夹</span>'
    + '<input type="file" name="folder" webkitdirectory multiple disabled>'
    + "<small>请选择构建产物目录，根目录应包含 index.html。</small></label>";
}

function bindModeSwitch(form: HTMLFormElement): void {
  for (const radio of form.querySelectorAll<HTMLInputElement>('[name="mode"]')) {
    radio.addEventListener("change", () => {
      const mode = (form.elements.namedItem("mode") as RadioNodeList).value;
      for (const wrapper of form.querySelectorAll<HTMLElement>("[data-file]")) {
        const selected = wrapper.dataset.file === mode;
        wrapper.hidden = !selected;
        const input = $<HTMLInputElement>("input", wrapper);
        input.disabled = !selected;
        input.required = selected;
      }
    });
  }
}

function progressBlock(): string {
  return '<div class="field" id="upload-progress" hidden><span data-progress-caption>正在上传…</span>'
    + '<progress aria-label="上传进度" max="100" value="0"></progress></div>';
}

function siteEditor(site?: Site): void {
  const updating = Boolean(site);
  const title = updating ? "更新网站内容" : "创建网站";
  main().innerHTML = '<header class="page-header"><div><h1>' + title + "</h1></div>"
    + '<button type="button" class="button" id="back-sites">返回</button></header>'
    + '<section class="panel"><form id="site-editor" class="form">'
    + (updating ? '<p class="notice" id="update-site-name"></p>'
      : '<div class="fields split"><label class="field"><span>网站名称</span>'
      + '<input name="name" maxlength="100" placeholder="例如：季度经营分析" required></label>'
      + '<div class="field"><label for="site-slug">短链接标识</label><div class="short-link-fields">'
      + '<input id="site-slug" name="slug" readonly placeholder="正在生成…" aria-describedby="short-link-help">'
      + '<button type="button" class="button" id="new-short-link">换一个</button></div>'
      + '<small id="short-link-help">自动生成 8 位，区分大小写。发布后地址固定。</small></div></div>'
      + '<p class="address muted url-preview" aria-live="polite" id="url-preview"></p>')
    + fileFields() + (site ? "" : passwordInput("password", false, "留空则任何人持有链接即可访问。"))
    + '<p class="notice">' + (site ? "将沿用现有的访问密码设置。" : "未设置访问密码时，任何人持有链接即可打开网页；设置后访客需输入密码。")
    + "所有者和管理员登录后免密。请先移除私密资料和密钥。</p>"
    + '<p class="form-error" role="alert" hidden></p>' + progressBlock()
    + '<div class="actions"><button class="button primary" type="submit">' + (updating ? "发布新版本" : "发布网站")
    + "</button></div></form></section>";
  const form = $<HTMLFormElement>("#site-editor");
  if (site) $("#update-site-name").textContent = "网站：" + site.name + "。将沿用现有地址。";
  else {
    const slug = field(form, "slug");
    const preview = $("#url-preview");
    const regenerate = $<HTMLButtonElement>("#new-short-link", form);
    const error = $(".form-error", form);
    const generateAddress = async () => {
      regenerate.disabled = true;
      error.hidden = true;
      try {
        const { slug: suggested } = await api<{ slug: string }>("sites/short-link?exclude=" + encodeURIComponent(slug.value));
        slug.value = suggested;
        preview.textContent = location.origin + siteRoot + suggested + "/";
      } catch (failure) {
        if (!slug.value) slug.placeholder = "点击「换一个」重试";
        error.textContent = (failure as Error).message;
        error.hidden = false;
      } finally {
        regenerate.disabled = false;
      }
    };
    regenerate.addEventListener("click", () => void generateAddress());
    void generateAddress();
  }
  $("#back-sites").addEventListener("click", () => site ? siteDetails(site) : void navigate("sites"));
  bindModeSwitch(form);
  bindForm(form, async () => {
    const body = new FormData();
    const mode = (form.elements.namedItem("mode") as RadioNodeList).value;
    const input = field(form, mode === "html" ? "html_file" : "folder");
    const files = Array.from(input.files ?? []);
    if (!files.length) throw new Error("请选择发布文件。");
    if (!site) {
      body.append("name", field(form, "name").value.trim());
      if ($<HTMLButtonElement>("#new-short-link", form).disabled) throw new Error("正在生成短链接，请稍候。");
      if (!field(form, "slug").value) throw new Error("请先点击「换一个」生成短链接。");
      body.append("slug", field(form, "slug").value);
      const password = field(form, "password").value;
      if (password && (password !== password.trim() || [...password].length < PASSWORD_MIN)) {
        throw new Error("访问密码需为 " + PASSWORD_MIN + "–" + PASSWORD_MAX + " 位，且首尾不能有空格。");
      }
      body.append("password", password);
    }
    body.append("mode", mode);
    if (mode === "html") {
      body.append("files", files[0]!, files[0]!.name);
    } else {
      const relativePaths = files.map((file) => file.webkitRelativePath.split("/").slice(1).join("/"));
      if (!relativePaths.includes("index.html")) throw new Error("所选文件夹的根目录没有 index.html。");
      files.forEach((file, index) => body.append("files", file, relativePaths[index]));
    }
    const wrapper = $("#upload-progress");
    wrapper.hidden = false;
    $("[data-progress-caption]", wrapper).textContent = "正在上传…";
    const progress = $<HTMLProgressElement>("progress", wrapper);
    progress.value = 0;
    const navToken = navigation;
    try {
      const path = site ? "sites/" + encodeURIComponent(site.id) + "/publish" : "sites";
      const result = await upload<{ site: Site }>(path, body, progress);
      notice("网站已发布。");
      if (navToken === navigation && main().contains(form)) siteDetails(result.site);
    } finally {
      wrapper.hidden = true;
    }
  });
}

function siteDetails(site: Site): void {
  const user = me();
  const admin = user.role === "admin";
  const canEdit = user.can_publish && user.id === site.owner_id;
  const url = safePath(site.url);
  const qrUrl = safePath(site.qr_url);
  const live = site.state === "live" && Boolean(url);
  const disabledSite = site.state === "suspended";
  const ownerActions = canEdit && !disabledSite
    ? '<button type="button" class="button" data-site-action="rename">修改名称</button>'
      + '<button type="button" class="button" data-site-action="password">' + (site.protected ? "修改访问密码" : "设置访问密码") + "</button>"
      + (site.protected ? '<button type="button" class="button" data-site-action="clear-password">取消访问密码</button>' : "")
      + '<button type="button" class="button primary" data-site-action="update">更新内容</button>'
      + (live ? '<button type="button" class="button danger" data-site-action="unpublish">下线</button>' : "")
      + (site.state === "offline" ? '<button type="button" class="button" data-site-action="republish">重新上线</button>' : "")
    : "";
  const adminActions = admin
    ? (disabledSite ? '<button type="button" class="button" data-site-action="unlock">解除管理员下架</button>'
      : '<button type="button" class="button danger" data-site-action="suspend">管理员下架</button>') : "";
  const shareButtons = live
    ? '<a target="_blank" rel="noopener noreferrer" class="button compact" href="' + html(url) + '">打开网站</a>'
      + '<button type="button" class="button compact" data-site-action="copy">' + (site.password ? "复制链接和密码" : "复制链接") + "</button>"
      + (qrUrl ? '<a class="button compact" download="' + html(site.slug) + '-qr.png" href="' + html(qrUrl)
        + '">下载二维码</a>' : "") : "";
  main().innerHTML = '<header class="page-header"><div><h1>' + html(site.name)
    + "</h1><p>" + status(site.state, siteStatuses) + "</p></div>"
    + '<button type="button" class="button" id="back-sites">返回列表</button></header>'
    + '<section class="panel"><div class="section-header"><h2>访问地址</h2></div>'
    + (live
      ? '<div class="share-layout">' + (qrUrl ? '<img class="qr-image" alt="网站访问二维码" src="' + html(qrUrl) + '">' : "")
        + '<div class="link-box"><code>' + html(url) + "</code>"
        + (site.password ? '<p>访问密码：<code id="site-password"></code></p>' : "")
        + '<div class="actions">' + shareButtons + "</div>"
        + '<p class="muted">' + (site.password ? "访客需输入访问密码。"
          : site.protected ? "已设置访问密码（设置于升级前，无法查看；重新设置后可查看和复制）。"
            : "未设置访问密码，任何人持有链接即可打开。") + "所有者和管理员登录后免密。</p></div></div>"
      : '<p class="muted">网站上线后可复制访问链接和下载二维码。固定地址为 <code>'
        + html(siteRoot + site.slug) + "</code>。</p>") + "</section>"
    + (ownerActions || adminActions
      ? '<section class="panel"><div class="section-header"><h2>网站设置</h2></div><div class="actions">'
        + ownerActions + adminActions + "</div></section>" : "");
  if (site.password && live) $("#site-password").textContent = site.password;
  $("#back-sites").addEventListener("click", () => void navigate("sites"));
  for (const button of main().querySelectorAll<HTMLButtonElement>("[data-site-action]")) {
    button.addEventListener("click", () => siteAction(site, button.dataset.siteAction ?? ""));
  }
}

function openDialog(title: string, fields: string, save: string, onSubmit: (data: FormData, form: HTMLFormElement) => Promise<void>,
  danger = false): HTMLDialogElement {
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-labelledby", "dialog-title");
  dialog.innerHTML = '<h2 id="dialog-title">' + html(title) + '</h2><form class="form">'
    + fields + '<p class="form-error" role="alert" hidden></p><div class="actions">'
    + '<button class="button" type="button" data-close>取消</button>'
    + '<button class="button ' + (danger ? "danger" : "primary") + '" type="submit">' + html(save) + "</button></div></form>";
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove());
  $("[data-close]", dialog).addEventListener("click", () => dialog.close());
  bindForm($<HTMLFormElement>("form", dialog), async (form) => {
    await onSubmit(new FormData(form), form);
    dialog.close();
  });
  dialog.showModal();
  return dialog;
}

function siteAction(site: Site, action: string): void {
  const path = "sites/" + encodeURIComponent(site.id);
  if (action === "update") {
    siteEditor(site);
    return;
  }
  if (action === "copy") {
    copyLink(safePath(site.url), site.password, site.protected);
    return;
  }
  if (action === "password") {
    const dialog = openDialog(site.protected ? "修改访问密码" : "设置访问密码", passwordInput("password", true)
      + '<p class="muted">保存后，之前已输入旧密码的访客需要重新验证。</p>', "保存", async (data) => {
      const password = String(data.get("password"));
      if (password !== password.trim()) throw new Error("访问密码首尾不能有空格。");
      siteDetails((await api<{ site: Site }>(path, "PATCH", { password })).site);
      notice("访问密码已更新。");
    });
    bindRandomCode(dialog);
    return;
  }
  if (action === "clear-password") {
    openDialog("取消访问密码", "<p>取消后，任何持有链接的人都能直接打开网页。</p>", "取消密码", async () => {
      siteDetails((await api<{ site: Site }>(path, "PATCH", { password: null })).site);
      notice("已取消访问密码。");
    }, true);
    return;
  }
  if (action === "rename") {
    openDialog("修改网站名称", '<label class="field"><span>网站名称</span><input name="name" maxlength="100" required value="'
      + html(site.name) + '"></label>', "保存", async (data) => {
      const result = await api<{ site: Site }>(path, "PATCH", { name: String(data.get("name")).trim() });
      siteDetails(result.site);
      notice("名称已更新。");
    });
    return;
  }
  const prompts: Record<string, [string, string]> = {
    unpublish: ["下线网站", "下线后，访客将无法打开该网站。"],
    republish: ["重新上线", "将使用原网址重新上线最后一次发布的内容。"],
    suspend: ["管理员下架", "下架后，访客将无法访问，站点所有者也无法自行重新上线。"],
    unlock: ["解除管理员下架", "解除后，网站保持下线，由站点所有者重新上线。"],
  };
  const prompt = Object.hasOwn(prompts, action) ? prompts[action] : undefined;
  if (!prompt) return;
  openDialog(prompt[0], "<p>" + prompt[1] + "</p>", prompt[0], async () => {
    const result = await api<{ site: Site }>(path + "/" + action, "POST");
    siteDetails(result.site);
    notice("网站状态已更新。");
  });
}

// ---------------------------------------------------------------- 网盘

function randomCode(length = 6): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const values = crypto.getRandomValues(new Uint32Array(length));
  return Array.from(values, (value) => alphabet[value % alphabet.length]).join("");
}

function shareLabel(item: DriveItem): string {
  if (item.state !== "active") return '<span class="muted">不可访问</span>';
  if (!item.shared) return '<span class="muted">仅自己</span>';
  return "已分享" + (item.protected ? '<span class="badge">有密码</span>' : '<span class="badge">公开链接</span>');
}

function copyShare(item: DriveItem, password = item.password): void {
  copyLink(safePath(item.url, "/link/_share/"), password, item.protected);
}

/** 分享可访问时，列表中直接提供「打开分享页」和「复制链接（和密码）」。 */
function driveQuickLinks(item: DriveItem): string {
  const url = item.shared && item.state === "active" ? safePath(item.url, "/link/_share/") : "";
  if (!url) return "";
  return '<a class="button compact" target="_blank" rel="noopener noreferrer" href="' + html(url) + '" aria-label="打开 '
    + html(item.name) + ' 的分享页">打开分享页</a><button type="button" class="button compact" data-copy-share="' + html(item.id)
    + '">' + (item.password ? "复制链接和密码" : "复制链接") + "</button>";
}

function driveScreen(): void {
  const user = me();
  const admin = user.role === "admin";
  const create = user.can_publish ? '<button class="button primary" id="drive-add" type="button">上传文件</button>' : "";
  const noPublish = user.can_publish ? "" : '<p class="notice">请联系管理员开通上传权限。</p>';
  main().innerHTML = '<header class="page-header"><div><h1>网盘</h1>'
    + '<p class="muted">上传文件或文件夹，设置访问密码后通过链接分享。</p></div>' + create + "</header>"
    + '<section class="panel"><div class="section-header"><h2>' + (admin ? "全部文件" : "我的文件") + "</h2>"
    + '<input class="filter" id="filter-drive" type="search" aria-label="搜索文件" placeholder="按名称搜索">'
    + "</div>" + noPublish + '<div id="drive-rows"></div></section>';
  const filter = $<HTMLInputElement>("#filter-drive");
  const rows = $("#drive-rows");
  function paint(): void {
    const query = filter.value.trim().toLowerCase();
    const results = view.drive.filter((item) => [item.name, item.login].some((value) => value.toLowerCase().includes(query)));
    if (!results.length) {
      rows.innerHTML = '<p class="empty">' + (query ? "没有符合条件的文件。" : "网盘里还没有文件。") + "</p>";
      return;
    }
    rows.innerHTML = '<div class="table-wrap"><table><thead><tr><th scope="col">名称</th>'
      + (admin ? '<th scope="col">所有者</th>' : "") + '<th scope="col">分享</th><th scope="col">状态</th>'
      + '<th scope="col" class="right">操作</th></tr></thead><tbody>' + results.map((item) =>
        '<tr><td><b class="name">' + html(item.name) + '</b><span class="address">'
        + html((item.kind === "folder" ? "文件夹 · " + item.files + " 个文件 · " : "文件 · ") + bytes(item.size)) + "</span></td>"
        + (admin ? "<td>" + html(item.login) + "</td>" : "") + "<td>" + shareLabel(item) + "</td>"
        + "<td>" + status(item.state, driveStatuses) + '</td><td class="right"><div class="row-actions">' + driveQuickLinks(item)
        + '<button type="button" class="button compact" data-drive-id="' + html(item.id) + '">查看详情</button></div></td></tr>')
        .join("") + "</tbody></table></div>";
    for (const button of rows.querySelectorAll<HTMLButtonElement>("[data-copy-share]")) {
      button.addEventListener("click", () => {
        const item = results.find((entry) => String(entry.id) === button.dataset.copyShare);
        if (item) copyShare(item);
      });
    }
    for (const button of rows.querySelectorAll<HTMLButtonElement>("[data-drive-id]")) {
      button.addEventListener("click", () => {
        const item = results.find((entry) => String(entry.id) === button.dataset.driveId);
        if (item) driveDetails(item);
      });
    }
  }
  filter.addEventListener("input", paint);
  document.querySelector("#drive-add")?.addEventListener("click", () => driveEditor());
  paint();
}

function passwordInput(name = "password", required = false, emptyHint = "留空则持有链接即可下载。"): string {
  return '<div class="field"><label for="drive-password">访问密码' + (required ? "" : "（可选）") + "</label>"
    + '<div class="code-fields"><input id="drive-password" name="' + name + '" autocomplete="off" spellcheck="false" maxlength="'
    + PASSWORD_MAX + '" minlength="' + PASSWORD_MIN + '"' + (required ? " required" : "") + ' aria-describedby="drive-password-help">'
    + '<button type="button" class="button" data-random-code>随机生成</button></div>'
    + '<small id="drive-password-help">' + PASSWORD_MIN + "–" + PASSWORD_MAX
    + " 位。" + (required ? "" : emptyHint) + "所有者和管理员可在管理台查看。</small></div>";
}

function bindRandomCode(root: ParentNode): void {
  const button = root.querySelector<HTMLButtonElement>("[data-random-code]");
  button?.addEventListener("click", () => {
    $<HTMLInputElement>("#drive-password", root).value = randomCode();
  });
}

interface PreparedUpload {
  files: { file: File; path: string }[];
  skipped: number;
  defaultName: string;
}

function prepareDriveFiles(mode: string, files: File[]): PreparedUpload {
  if (!files.length) throw new Error("请选择要上传的文件或文件夹。");
  let skipped = 0;
  let defaultName = files[0]!.name;
  const prepared: { file: File; path: string }[] = [];
  for (const file of files) {
    let path = file.name;
    if (mode === "folder") {
      const parts = file.webkitRelativePath.split("/");
      defaultName = parts[0] || defaultName;
      const relative = parts.slice(1);
      // 跳过 .DS_Store、.git 等隐藏文件和目录。
      if (relative.some((part) => part.startsWith("."))) {
        skipped += 1;
        continue;
      }
      path = relative.join("/");
    } else if (path.startsWith(".")) {
      throw new Error("文件名不能以 . 开头。");
    }
    prepared.push({ file, path });
  }
  if (!prepared.length) throw new Error("所选文件夹中没有可上传的文件。");
  if (prepared.length > MAX_UPLOAD_FILES) throw new Error("一次最多上传 " + MAX_UPLOAD_FILES + " 个文件。");
  const blocked = prepared.filter((entry) => blockedName(entry.path.split("/").pop() ?? ""));
  if (blocked.length) {
    throw new Error("网盘不接收可执行文件或脚本：" + blocked.slice(0, 3).map((entry) => entry.path).join("、")
      + (blocked.length > 3 ? " 等 " + blocked.length + " 个文件" : ""));
  }
  const total = prepared.reduce((sum, entry) => sum + entry.file.size, 0);
  if (total > MAX_UPLOAD_BYTES) throw new Error("每次上传最多 100 MiB，当前为 " + bytes(total) + "。");
  return { files: prepared, skipped, defaultName: [...defaultName].slice(0, 100).join("") };
}

function driveEditor(): void {
  main().innerHTML = '<header class="page-header"><div><h1>上传到网盘</h1></div>'
    + '<button type="button" class="button" id="back-drive">返回</button></header>'
    + '<section class="panel"><form id="drive-editor" class="form">'
    + '<fieldset><legend>上传方式</legend><div class="actions">'
    + '<label class="check"><input name="mode" type="radio" value="file" checked> 单个文件</label>'
    + '<label class="check"><input name="mode" type="radio" value="folder"> 文件夹</label></div></fieldset>'
    + '<label class="field" data-file="file"><span>文件</span><input type="file" name="file_input" required></label>'
    + '<label class="field" data-file="folder" hidden><span>文件夹</span>'
    + '<input type="file" name="folder_input" webkitdirectory multiple disabled>'
    + "<small>保留目录结构，自动跳过以 . 开头的隐藏文件。</small></label>"
    + '<label class="field"><span>显示名称（可选）</span><input name="name" maxlength="100" placeholder="默认使用文件或文件夹名"></label>'
    + '<label class="check"><input name="shared" type="checkbox" checked> 开启分享链接</label>'
    + passwordInput()
    + '<p class="notice">不接收可执行程序、脚本和安装包（如 .exe、.sh、.js、.py、.apk、.dmg）。单次最多 100 MiB、'
    + MAX_UPLOAD_FILES + " 个文件。开启分享后，持有链接（及密码）的人无需登录即可下载。</p>"
    + '<p class="form-error" role="alert" hidden></p>' + progressBlock()
    + '<div class="actions"><button class="button primary" type="submit">上传</button></div></form></section>';
  const form = $<HTMLFormElement>("#drive-editor");
  $("#back-drive").addEventListener("click", () => void navigate("drive"));
  bindModeSwitch(form);
  bindRandomCode(form);
  bindForm(form, async () => {
    const mode = (form.elements.namedItem("mode") as RadioNodeList).value;
    const input = field(form, mode === "file" ? "file_input" : "folder_input");
    const prepared = prepareDriveFiles(mode, Array.from(input.files ?? []));
    const password = field(form, "password").value;
    if (password && (password !== password.trim() || [...password].length < PASSWORD_MIN)) {
      throw new Error("访问密码需为 " + PASSWORD_MIN + "–" + PASSWORD_MAX + " 位，且首尾不能有空格。");
    }
    const body = new FormData();
    body.append("name", field(form, "name").value.trim() || prepared.defaultName);
    body.append("shared", field(form, "shared").checked ? "1" : "0");
    body.append("password", password);
    body.append("mode", mode);
    for (const entry of prepared.files) body.append("files", entry.file, entry.path);
    const wrapper = $("#upload-progress");
    wrapper.hidden = false;
    $("[data-progress-caption]", wrapper).textContent = "正在上传…";
    const progress = $<HTMLProgressElement>("progress", wrapper);
    progress.value = 0;
    const navToken = navigation;
    try {
      const result = await upload<{ item: DriveItem }>("drive", body, progress, "已上传，正在保存…");
      notice("上传完成" + (prepared.skipped ? "，已跳过 " + prepared.skipped + " 个隐藏文件。" : "。"));
      if (navToken === navigation && main().contains(form)) driveDetails(result.item, password || undefined);
    } finally {
      wrapper.hidden = true;
    }
  });
}

/** 访问密码来自服务端的加密副本（item.password）；justSet 用于刚设置后的即时显示。 */
function driveDetails(item: DriveItem, justSet?: string): void {
  const knownPassword = item.password ?? justSet;
  const user = me();
  const admin = user.role === "admin";
  const owner = user.id === item.owner_id && user.can_publish;
  const suspended = item.state === "suspended";
  const url = safePath(item.url, "/link/_share/");
  const qrUrl = safePath(item.qr_url, "/link/_api/");
  const reachable = item.shared && !suspended && Boolean(url);
  const ownerActions = owner && !suspended
    ? '<button type="button" class="button" data-drive-action="rename">修改名称</button>'
      + '<button type="button" class="button" data-drive-action="password">' + (item.protected ? "修改访问密码" : "设置访问密码") + "</button>"
      + (item.protected ? '<button type="button" class="button" data-drive-action="clear-password">取消访问密码</button>' : "")
      + '<button type="button" class="button" data-drive-action="toggle-share">' + (item.shared ? "关闭分享" : "开启分享") + "</button>"
    : "";
  const adminActions = admin
    ? (suspended ? '<button type="button" class="button" data-drive-action="unlock">解除管理员下架</button>'
      : '<button type="button" class="button danger" data-drive-action="suspend">管理员下架</button>') : "";
  const deleteAction = (owner && !suspended) || admin
    ? '<button type="button" class="button danger" data-drive-action="delete">删除</button>' : "";
  const shareBody = reachable
    ? '<div class="share-layout">' + (qrUrl ? '<img class="qr-image" alt="分享二维码" src="' + html(qrUrl) + '">' : "")
      + '<div class="link-box"><code>' + html(url) + "</code>"
      + (knownPassword ? '<p>访问密码：<code id="known-password"></code></p>'
        : item.protected ? '<p class="muted">该访问密码设置于升级前，无法查看。重新设置后即可查看和复制。</p>' : "")
      + '<div class="actions"><a target="_blank" rel="noopener noreferrer" class="button compact" href="' + html(url) + '">打开分享页</a>'
      + '<button type="button" class="button compact" data-drive-action="copy">复制链接</button>'
      + (knownPassword ? '<button type="button" class="button compact" data-drive-action="copy-with-password">复制链接和密码</button>' : "")
      + (qrUrl ? '<a class="button compact" download="share-' + html(item.id) + '-qr.png" href="' + html(qrUrl) + '">下载二维码</a>' : "")
      + "</div>" + (item.protected ? "" : '<p class="muted">未设置访问密码，任何持有链接的人都能下载。</p>') + "</div></div>"
    : '<p class="muted">' + (suspended ? "已被管理员下架，分享链接暂不可用。" : "分享已关闭，只有你和管理员能通过链接打开。")
      + (url ? ' 分享页：<a target="_blank" rel="noopener noreferrer" href="' + html(url) + '">' + html(url) + "</a>" : "") + "</p>";
  main().innerHTML = '<header class="page-header"><div><h1>' + html(item.name) + "</h1><p>" + status(item.state, driveStatuses)
    + "</p></div>" + '<button type="button" class="button" id="back-drive">返回列表</button></header>'
    + '<section class="panel"><div class="section-header"><h2>分享链接</h2></div>' + shareBody + "</section>"
    + '<section class="panel"><div class="section-header"><h2>文件信息</h2></div><dl class="meta-list">'
    + "<dt>类型</dt><dd>" + (item.kind === "folder" ? "文件夹（" + html(item.files) + " 个文件）" : "单个文件") + "</dd>"
    + "<dt>大小</dt><dd>" + html(bytes(item.size)) + "</dd>"
    + "<dt>访问密码</dt><dd>" + (item.protected ? "已设置" : "未设置") + "</dd>"
    + (admin ? "<dt>所有者</dt><dd>" + html(item.login) + "</dd>" : "")
    + "<dt>上传时间</dt><dd>" + html(shanghaiTime(item.created_at)) + "（北京时间）</dd></dl></section>"
    + (ownerActions || adminActions || deleteAction
      ? '<section class="panel"><div class="section-header"><h2>设置</h2></div><div class="actions">'
        + ownerActions + adminActions + deleteAction + "</div></section>" : "");
  if (knownPassword) $("#known-password").textContent = knownPassword;
  $("#back-drive").addEventListener("click", () => void navigate("drive"));
  for (const button of main().querySelectorAll<HTMLButtonElement>("[data-drive-action]")) {
    button.addEventListener("click", () => driveAction(item, button.dataset.driveAction ?? "", knownPassword));
  }
}

function driveAction(item: DriveItem, action: string, knownPassword?: string): void {
  const path = "drive/" + encodeURIComponent(item.id);
  const url = safePath(item.url, "/link/_share/");
  const patch = async (body: Record<string, unknown>, message: string, password?: string) => {
    const result = await api<{ item: DriveItem }>(path, "PATCH", body);
    driveDetails(result.item, password);
    notice(message);
  };
  switch (action) {
    case "copy":
      copyText(url, "链接已复制。");
      return;
    case "copy-with-password":
      copyShare(item, knownPassword);
      return;
    case "rename":
      openDialog("修改名称", '<label class="field"><span>名称</span><input name="name" maxlength="100" required value="'
        + html(item.name) + '"></label>', "保存", async (data) => {
        await patch({ name: String(data.get("name")).trim() }, "名称已更新。", knownPassword);
      });
      return;
    case "password": {
      const dialog = openDialog(item.protected ? "修改访问密码" : "设置访问密码", passwordInput("password", true)
        + "<p class=\"muted\">保存后，之前已输入旧密码的访客需要重新验证。</p>", "保存", async (data) => {
        const password = String(data.get("password"));
        if (password !== password.trim()) throw new Error("访问密码首尾不能有空格。");
        await patch({ password }, "访问密码已更新。", password);
      });
      bindRandomCode(dialog);
      return;
    }
    case "clear-password":
      openDialog("取消访问密码", "<p>取消后，任何持有链接的人都能直接下载。</p>", "取消密码", async () => {
        await patch({ password: null }, "已取消访问密码。");
      }, true);
      return;
    case "toggle-share":
      if (item.shared) {
        openDialog("关闭分享", "<p>关闭后，分享链接将无法打开。重新开启后沿用同一链接。</p>", "关闭分享", async () => {
          await patch({ shared: false }, "分享已关闭。");
        }, true);
      } else {
        void patch({ shared: true }, "分享已开启。").catch((error: Error) => notice(error.message));
      }
      return;
    case "delete":
      openDialog("删除", "<p>将永久删除「" + html(item.name) + "」及其分享链接，无法恢复。</p>", "删除", async () => {
        await api(path, "DELETE");
        notice("已删除。");
        await navigate("drive");
      }, true);
      return;
    case "suspend":
    case "unlock": {
      const [title, text] = action === "suspend"
        ? ["管理员下架", "下架后分享链接立即失效，所有者无法修改或删除。"]
        : ["解除管理员下架", "解除后恢复原有的分享设置。"];
      openDialog(title, "<p>" + text + "</p>", title, async () => {
        const result = await api<{ item: DriveItem }>(path + "/" + action, "POST");
        driveDetails(result.item);
        notice("状态已更新。");
      }, action === "suspend");
      return;
    }
    default:
  }
}

// ---------------------------------------------------------------- 用户

function usersScreen(): void {
  main().innerHTML = '<header class="page-header"><div><h1>用户管理</h1>'
    + '<p class="muted">为已有的壹禾MES 账号配置 HostPages 角色和发布权限。</p></div>'
    + '<button type="button" class="button primary" id="user-add">新建用户</button></header>'
    + '<section class="panel"><div class="table-wrap"><table><thead><tr><th scope="col">账号</th>'
    + '<th scope="col">MES 用户 ID</th><th scope="col">角色</th><th scope="col">发布与上传</th><th scope="col">账号状态</th>'
    + '<th scope="col" class="right">操作</th></tr></thead><tbody>'
    + view.users.map((user) => '<tr><td class="name">' + html(user.login) + "</td><td>"
      + html(user.mes_id) + "</td><td>" + (user.role === "admin" ? "管理员" : "发布用户") + "</td><td>" + (user.can_publish ? "允许" : "禁止")
      + "</td><td>" + status(user.state, userStatuses) + '</td><td class="right">'
      + '<button type="button" class="button compact" data-user-id="' + html(user.id) + '">编辑</button></td></tr>').join("")
    + "</tbody></table></div></section>";
  $("#user-add").addEventListener("click", () => userEditor());
  for (const button of main().querySelectorAll<HTMLButtonElement>("[data-user-id]")) {
    button.addEventListener("click", () => userEditor(view.users.find((user) => String(user.id) === button.dataset.userId)));
  }
}

function loadMesDirectory(dialog: HTMLDialogElement): void {
  const search = $<HTMLInputElement>("#mes-search", dialog);
  const users = $<HTMLSelectElement>("#mes-user", dialog);
  const statusLine = $("#mes-directory-status", dialog);
  const prev = $<HTMLButtonElement>("#mes-prev", dialog);
  const next = $<HTMLButtonElement>("#mes-next", dialog);
  const retry = $<HTMLButtonElement>("#mes-retry", dialog);
  let offset = 0;
  let version = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  async function load(pageOffset = 0): Promise<void> {
    const requested = ++version;
    offset = pageOffset;
    users.disabled = true;
    users.replaceChildren();
    prev.hidden = next.hidden = retry.hidden = true;
    statusLine.textContent = "正在读取壹禾MES 用户…";
    try {
      const query = new URLSearchParams({ q: search.value.trim(), offset: String(offset) });
      const result = await api<{ users: DirectoryUser[]; next_offset: number | null; prev_offset: number | null }>(
        "users/mes-directory?" + query);
      if (!dialog.open || requested !== version) return;
      for (const user of result.users) {
        const option = new Option(user.name + " · " + user.employee_no + (user.granted ? "（已添加）" : ""), String(user.mes_id));
        option.disabled = user.granted;
        users.add(option);
      }
      users.value = "";
      users.disabled = !result.users.some((user) => !user.granted);
      statusLine.textContent = result.users.length ? "请选择一位尚未添加的用户。" : "没有找到符合条件的用户。";
      prev.hidden = result.prev_offset === null;
      prev.onclick = () => void load(result.prev_offset ?? 0);
      next.hidden = result.next_offset === null;
      next.onclick = () => void load(result.next_offset ?? 0);
    } catch (failure) {
      if (!dialog.open || requested !== version) return;
      statusLine.textContent = (failure as Error).message;
      retry.hidden = false;
    }
  }
  retry.addEventListener("click", () => void load(offset));
  search.addEventListener("input", () => {
    clearTimeout(debounce);
    ++version;
    users.disabled = true;
    users.value = "";
    prev.hidden = next.hidden = retry.hidden = true;
    debounce = setTimeout(() => void load(), 220);
  });
  dialog.addEventListener("close", () => clearTimeout(debounce), { once: true });
  void load();
}

function userEditor(user?: User): void {
  const editing = Boolean(user);
  const role = user?.role ?? "publisher";
  const enabled = user?.state !== "disabled";
  const identity = user
    ? '<label class="field"><span>账号</span><input readonly value="' + html(user.login) + '"></label>'
    : '<div class="field"><label for="mes-search">选择壹禾MES 用户</label>'
      + '<input type="search" id="mes-search" maxlength="60" placeholder="搜索姓名或工号" autocomplete="off" autofocus>'
      + '<select id="mes-user" name="mes_id" size="5" aria-label="壹禾MES 用户列表"'
      + ' aria-describedby="mes-directory-status" required disabled></select>'
      + '<small id="mes-directory-status" role="status"></small>'
      + '<div class="actions"><button class="button compact" type="button" id="mes-prev" hidden>上一页</button>'
      + '<button class="button compact" type="button" id="mes-next" hidden>下一页</button>'
      + '<button class="button compact" type="button" id="mes-retry" hidden>重试</button></div></div>';
  const fields = identity
    + '<label class="field"><span>角色</span><select name="role">'
    + '<option value="publisher"' + (role === "publisher" ? " selected" : "") + ">发布用户</option>"
    + '<option value="admin"' + (role === "admin" ? " selected" : "") + ">管理员</option></select></label>"
    + '<label class="check"><input name="can_publish" type="checkbox"'
    + (!user || user.can_publish ? " checked" : "") + "> 允许发布网站和上传网盘文件</label>"
    + (editing ? '<label class="field"><span>账号状态</span><select name="state">'
      + '<option value="active"' + (enabled ? " selected" : "") + ">启用</option>"
      + '<option value="disabled"' + (!enabled ? " selected" : "") + ">停用</option></select></label>" : "");
  const dialog = openDialog(editing ? "编辑用户" : "新建用户", fields, "保存", async (data) => {
    const payload: Record<string, unknown> = { role: data.get("role"), can_publish: data.has("can_publish") };
    if (user) {
      payload.state = data.get("state");
    } else {
      if (!data.get("mes_id")) throw new Error("请先选择一位壹禾MES 用户。");
      payload.mes_id = Number(data.get("mes_id"));
    }
    await api(user ? "users/" + encodeURIComponent(user.id) : "users", user ? "PATCH" : "POST", payload);
    notice(user ? "用户已更新。" : "用户已创建。");
    if (user && String(user.id) === String(me().id)) await openSession(await api<SessionInfo>("session"));
    else await navigate("users");
  });
  if (!editing) loadMesDirectory(dialog);
}

api<SessionInfo>("session").then(openSession).catch((error: Error) => {
  app.removeAttribute("aria-busy");
  app.innerHTML = '<main id="main" class="loading-screen"><p role="alert">' + html(error.message)
    + '</p><a href="/link/">重新加载</a></main>';
});
