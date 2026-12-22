/** HostPages 管理台：网站、网盘和用户管理。中英双语。 */
import { $, bytes, html, shanghaiTime, type ApiError } from "./common.ts";
import { consoleMessages } from "./consoleMessages.ts";
import { LANG_HEADER, bindLangToggles, lang, langToggleHtml, onLangChange, translator } from "./i18n.ts";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES, PASSWORD_MAX, PASSWORD_MIN, blockedName, isJunkPath, isSiteFile } from "../shared/rules.ts";

const t = translator(consoleMessages);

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

type Section = "sites" | "drive" | "access" | "users";

const app = $("#app");
const notification = $("#notification");
const apiRoot = "/link/_api/";
const siteRoot = "/link/";
const view: { user: User | null; csrf: string; section: Section; sites: Site[]; drive: DriveItem[]; users: User[] } = {
  user: null, csrf: "", section: "sites", sites: [], drive: [], users: [],
};
/** 重绘当前界面（切换语言时调用）。编辑表单重绘后，已填写的内容需重新填写。 */
let rerender: (() => void) | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

const siteStatuses = (): Record<string, string> => ({
  draft: t("siteDraft"), live: t("siteLive"), offline: t("siteOffline"), suspended: t("suspendedByAdmin"),
});
const driveStatuses = (): Record<string, string> => ({ active: t("driveActive"), suspended: t("suspendedByAdmin") });
const userStatuses = (): Record<string, string> => ({ active: t("userActive"), disabled: t("userDisabled") });

function me(): User {
  if (!view.user) throw new Error(t("notSignedIn"));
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
  const headers: Record<string, string> = { Accept: "application/json", [LANG_HEADER]: lang() };
  if (method !== "GET") headers["X-CSRF-Token"] = view.csrf;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(apiRoot + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin",
  });
  const data = await response.json().catch(() => null) as (T & ApiError) | null;
  if (!response.ok) throw new Error(data?.error || t("requestFailed", { status: response.status }));
  return (data ?? {}) as T;
}

function upload<T>(path: string, body: FormData, progress: HTMLProgressElement, doneText = t("uploadedPublishing")): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", apiRoot + path);
    request.setRequestHeader("Accept", "application/json");
    request.setRequestHeader("X-CSRF-Token", view.csrf);
    request.setRequestHeader(LANG_HEADER, lang());
    request.responseType = "json";
    request.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable) return;
      progress.value = event.loaded / event.total * 100;
      const caption = $("[data-progress-caption]", progress.parentElement!);
      caption.textContent = event.loaded === event.total ? doneText : t("uploadingPercent", { percent: Math.floor(progress.value) });
    });
    request.addEventListener("load", () => {
      const response = request.response as (T & ApiError) | null;
      if (request.status >= 200 && request.status < 300 && response) resolve(response);
      else reject(new Error(response?.error || t("uploadFailed", { status: request.status })));
    });
    request.addEventListener("error", () => reject(new Error(t("uploadInterrupted"))));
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
    notice(t("copyManually"));
    return;
  }
  navigator.clipboard.writeText(text).then(() => notice(done)).catch(() => notice(t("copyFailed")));
}

function loginScreen(): void {
  rerender = loginScreen;
  const authResult = new URLSearchParams(location.search).get("auth") ?? "";
  const oauthError = authResult === "denied" ? t("authDenied") : authResult === "provider_error" ? t("authProviderError") : "";
  app.innerHTML = '<main id="main" class="login-shell">'
    + '<section class="login-brand"><div class="brand">HostPages</div><h1>' + t("loginHeadline") + "</h1>"
    + "<p>" + t("loginTagline") + "</p></section>"
    + '<section class="login-panel"><div class="login-toolbar">' + langToggleHtml() + "</div>"
    + '<div class="panel"><h2>' + t("loginTitle") + '</h2><div class="form">'
    + (oauthError ? '<p class="form-error" role="alert">' + oauthError + "</p>" : "")
    + '<a class="button primary" href="/link/_api/oauth/start">' + t("loginWithMes") + "</a>"
    + "</div></div></section></main>";
}

function signedInShell(): void {
  const user = me();
  const usersButton = user.role === "admin" ? '<button type="button" data-tab="users">' + t("navUsers") + "</button>" : "";
  const siteLabel = user.role === "admin" ? t("navSitesAdmin") : t("navSitesMine");
  const content = document.querySelector("#main.page");
  app.innerHTML = '<div class="console"><aside class="sidebar"><div class="brand">HostPages</div>'
    + '<nav class="nav" aria-label="' + t("navLabel") + '"><button type="button" data-tab="sites">' + siteLabel + "</button>"
    + '<button type="button" data-tab="drive">' + t("navDrive") + "</button>"
    + '<button type="button" data-tab="access">' + t("navAccess") + "</button>"
    + usersButton + '</nav><div class="sidebar-footer">' + langToggleHtml("side-lang") + "<small>" + html(user.login) + "</small>"
    + '<button type="button" class="side-action" id="sign-out">' + t("signOut") + "</button></div></aside>"
    + '<main id="main" class="page"></main></div>';
  if (content) main().replaceWith(content);
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    button.addEventListener("click", () => void navigate(button.dataset.tab as Section));
  }
  markSection(view.section);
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
  if (section === "access") {
    await accessScreen();
    return;
  }
  const token = ++navigation;
  markSection(section);
  rerender = null;
  main().textContent = t("loading");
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
    rerender = () => void navigate(section);
    main().innerHTML = '<p class="form-error" role="alert">' + html((error as Error).message)
      + '</p><p><button class="button" type="button" id="retry-load">' + t("retry") + "</button></p>";
    $("#retry-load").addEventListener("click", () => void navigate(section));
  }
}

function status(value: string, known: Record<string, string>): string {
  if (!Object.hasOwn(known, value)) return html(value);
  return '<span class="status ' + value + '">' + known[value] + "</span>";
}

/** 复制链接；有密码时一并复制。protectedLink 表示设了密码但明文不可得（升级前设置）。 */
function copyLink(url: string, password: string | null | undefined, protectedLink = false): void {
  copyText(password ? t("copyBody", { url, password }) : url, password ? t("linkAndPasswordCopied")
    : protectedLink ? t("linkCopiedLegacy") : t("linkCopied"));
}

function accessBadge(isProtected: boolean): string {
  return '<span class="badge">' + (isProtected ? t("badgeProtected") : t("badgePublic")) + "</span>";
}

// ---------------------------------------------------------------- 网站

function sitesScreen(): void {
  const user = me();
  const admin = user.role === "admin";
  const query = document.querySelector<HTMLInputElement>("#filter-sites")?.value ?? "";
  rerender = sitesScreen;
  const create = user.can_publish ? '<button class="button primary" id="site-add" type="button">' + t("createSite") + "</button>" : "";
  const noPublish = user.can_publish ? "" : '<p class="notice">' + t("askForPublish") + "</p>";
  main().innerHTML = '<header class="page-header"><div><h1>' + (admin ? t("navSitesAdmin") : t("navSitesMine"))
    + '</h1><p class="muted">' + t("sitesIntro") + "</p></div>" + create
    + '</header><section class="panel"><div class="section-header"><h2>' + t("siteList") + "</h2>"
    + '<input class="filter" id="filter-sites" type="search" aria-label="' + t("searchSites") + '" placeholder="'
    + t("searchSitesPlaceholder") + '">' + "</div>" + noPublish + '<div id="site-rows"></div></section>';
  const filter = $<HTMLInputElement>("#filter-sites");
  filter.value = query;
  const rows = $("#site-rows");
  function paint(): void {
    const query = filter.value.trim().toLowerCase();
    const statuses = siteStatuses();
    const results = view.sites.filter((site) =>
      [site.name, site.slug, site.login].some((value) => String(value ?? "").toLowerCase().includes(query)));
    if (!results.length) {
      rows.innerHTML = '<p class="empty">' + (query ? t("noMatchingSites") : t("noSites")) + "</p>";
      return;
    }
    rows.innerHTML = '<div class="table-wrap"><table><thead><tr><th scope="col">' + t("colSite") + "</th>"
      + (admin ? '<th scope="col">' + t("owner") + "</th>" : "") + '<th scope="col">' + t("status") + "</th>"
      + '<th scope="col" class="right">' + t("actions") + "</th></tr></thead><tbody>" + results.map((site) =>
        '<tr><td><b class="name">' + html(site.name) + '</b><span class="address">' + html(siteRoot + site.slug)
        + "</span></td>" + (admin ? "<td>" + html(site.login) + "</td>" : "")
        + "<td>" + status(site.state, statuses) + (site.state === "live" ? accessBadge(site.protected) : "")
        + '</td><td class="right"><div class="row-actions">' + quickLinks(site)
        + '<button type="button" class="button compact" data-site-id="' + html(site.id) + '">' + t("details") + "</button></div></td></tr>")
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
  return '<a class="button compact" target="_blank" rel="noopener noreferrer" href="' + html(url) + '" aria-label="'
    + html(t("openInNewPage", { name: site.name })) + '">' + t("open") + "</a>"
    + '<button type="button" class="button compact" data-copy-site="' + html(site.id) + '">'
    + (site.password ? t("copyLinkAndPassword") : t("copyLink")) + "</button>";
}

function fileFields(): string {
  return "<fieldset><legend>" + t("uploadMode") + '</legend><div class="actions">'
    + '<label class="check"><input name="mode" type="radio" value="html" checked> ' + t("htmlFile") + "</label>"
    + '<label class="check"><input name="mode" type="radio" value="folder"> ' + t("projectFolder") + "</label>"
    + '<label class="check"><input name="mode" type="radio" value="archive"> ' + t("archiveMode") + "</label></div></fieldset>"
    + '<label class="field" data-file="html"><span>' + t("htmlFile") + "</span>"
    + '<input type="file" name="html_file" accept=".html,.htm,text/html" required>'
    + "<small>" + t("htmlFileHint") + "</small></label>"
    + '<label class="field" data-file="folder" hidden><span>' + t("projectFolder") + "</span>"
    + '<input type="file" name="folder" webkitdirectory multiple disabled>'
    + "<small>" + t("folderHint") + "</small></label>"
    + '<label class="field" data-file="archive" hidden><span>' + t("archiveFile") + "</span>"
    + '<input type="file" name="archive" accept=".zip,.rar,application/zip,application/x-rar-compressed,application/vnd.rar" disabled>'
    + "<small>" + t("archiveHint") + "</small></label>";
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
  return '<div class="field" id="upload-progress" hidden><span data-progress-caption>' + t("uploading") + "</span>"
    + '<progress aria-label="' + t("uploadProgress") + '" max="100" value="0"></progress></div>';
}

function passwordRuleError(): Error {
  return new Error(t("passwordRule", { min: PASSWORD_MIN, max: PASSWORD_MAX }));
}

function siteEditor(site?: Site): void {
  rerender = () => siteEditor(site);
  const updating = Boolean(site);
  main().innerHTML = '<header class="page-header"><div><h1>' + (updating ? t("updateSiteTitle") : t("createSite")) + "</h1></div>"
    + '<button type="button" class="button" id="back-sites">' + t("back") + "</button></header>"
    + '<section class="panel"><form id="site-editor" class="form">'
    + (updating ? '<p class="notice" id="update-site-name"></p>'
      : '<div class="fields split"><label class="field"><span>' + t("siteName") + "</span>"
      + '<input name="name" maxlength="100" placeholder="' + t("siteNamePlaceholder") + '" required></label>'
      + '<div class="field"><label for="site-slug">' + t("shortLink") + '</label><div class="short-link-fields">'
      + '<input id="site-slug" name="slug" readonly placeholder="' + t("generating") + '" aria-describedby="short-link-help">'
      + '<button type="button" class="button" id="new-short-link">' + t("regenerate") + "</button></div>"
      + '<small id="short-link-help">' + t("shortLinkHint") + "</small></div></div>"
      + '<p class="address muted url-preview" aria-live="polite" id="url-preview"></p>')
    + fileFields() + (site ? "" : passwordInput("password", false, t("siteEmptyHint")))
    + '<p class="notice">' + (site ? t("keepPassword") : t("sitePublicNotice")) + t("managersBypass") + "</p>"
    + '<p class="form-error" role="alert" hidden></p>' + progressBlock()
    + '<div class="actions"><button class="button primary" type="submit">' + (updating ? t("publishNewVersion") : t("publishSite"))
    + "</button></div></form></section>";
  const form = $<HTMLFormElement>("#site-editor");
  bindRandomCode(form);
  if (site) $("#update-site-name").textContent = t("updatingSite", { name: site.name });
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
        if (!slug.value) slug.placeholder = t("clickRegenerate");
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
    let localSkipped = 0;
    const mode = (form.elements.namedItem("mode") as RadioNodeList).value;
    const input = field(form, mode === "html" ? "html_file" : mode === "archive" ? "archive" : "folder");
    const files = Array.from(input.files ?? []);
    if (!files.length) throw new Error(t("chooseFiles"));
    if (!site) {
      body.append("name", field(form, "name").value.trim());
      if ($<HTMLButtonElement>("#new-short-link", form).disabled) throw new Error(t("generatingWait"));
      if (!field(form, "slug").value) throw new Error(t("generateFirst"));
      body.append("slug", field(form, "slug").value);
      const password = field(form, "password").value;
      if (password && (password !== password.trim() || [...password].length < PASSWORD_MIN)) throw passwordRuleError();
      body.append("password", password);
    }
    body.append("mode", mode);
    if (mode === "html" || mode === "archive") {
      body.append("files", files[0]!, files[0]!.name);
    } else {
      // 跳过隐藏文件（如 macOS 自动生成的 .DS_Store）和网站不支持的类型，不上传。
      const entries = files.map((file) => ({ file, path: file.webkitRelativePath.split("/").slice(1).join("/") }))
        .filter((entry) => !isJunkPath(entry.path) && isSiteFile(entry.path));
      localSkipped = files.length - entries.length;
      if (!entries.some((entry) => entry.path === "index.html")) throw new Error(t("noIndexHtml"));
      for (const entry of entries) body.append("files", entry.file, entry.path);
    }
    const wrapper = $("#upload-progress");
    wrapper.hidden = false;
    $("[data-progress-caption]", wrapper).textContent = t("uploading");
    const progress = $<HTMLProgressElement>("progress", wrapper);
    progress.value = 0;
    const navToken = navigation;
    try {
      const path = site ? "sites/" + encodeURIComponent(site.id) + "/publish" : "sites";
      const result = await upload<{ site: Site; skipped?: number }>(path, body, progress,
        mode === "archive" ? t("unpacking") : t("uploadedPublishing"));
      const skipped = (result.skipped ?? 0) + localSkipped;
      notice(skipped ? t("publishedSkipped", { count: skipped }) : t("sitePublished"));
      if (navToken === navigation && main().contains(form)) siteDetails(result.site);
    } finally {
      wrapper.hidden = true;
    }
  });
}

function siteDetails(site: Site, files?: SiteFile[]): void {
  rerender = () => siteDetails(site, files);
  const user = me();
  const admin = user.role === "admin";
  const canEdit = user.can_publish && user.id === site.owner_id;
  const url = safePath(site.url);
  const qrUrl = safePath(site.qr_url);
  const live = site.state === "live" && Boolean(url);
  const disabledSite = site.state === "suspended";
  const ownerActions = canEdit && !disabledSite
    ? '<button type="button" class="button" data-site-action="rename">' + t("rename") + "</button>"
      + '<button type="button" class="button" data-site-action="password">' + (site.protected ? t("changePassword") : t("setPassword")) + "</button>"
      + (site.protected ? '<button type="button" class="button" data-site-action="clear-password">' + t("clearPassword") + "</button>" : "")
      + '<button type="button" class="button primary" data-site-action="update">' + t("updateContent") + "</button>"
      + (live ? '<button type="button" class="button danger" data-site-action="unpublish">' + t("unpublish") + "</button>" : "")
      + (site.state === "offline" ? '<button type="button" class="button" data-site-action="republish">' + t("republish") + "</button>" : "")
    : "";
  const adminActions = admin
    ? (disabledSite ? '<button type="button" class="button" data-site-action="unlock">' + t("unlockSuspension") + "</button>"
      : '<button type="button" class="button danger" data-site-action="suspend">' + t("suspend") + "</button>") : "";
  const shareButtons = live
    ? '<a target="_blank" rel="noopener noreferrer" class="button compact" href="' + html(url) + '">' + t("openSite") + "</a>"
      + '<button type="button" class="button compact" data-site-action="copy">'
      + (site.password ? t("copyLinkAndPassword") : t("copyLink")) + "</button>"
      + (qrUrl ? '<a class="button compact" download="' + html(site.slug) + '-qr.png" href="' + html(qrUrl)
        + '">' + t("downloadQr") + "</a>" : "")
      + '<button type="button" class="button compact" data-site-action="activity">' + t("viewActivity") + "</button>" : "";
  main().innerHTML = '<header class="page-header"><div><h1>' + html(site.name)
    + "</h1><p>" + status(site.state, siteStatuses()) + "</p></div>"
    + '<button type="button" class="button" id="back-sites">' + t("backToList") + "</button></header>"
    + '<section class="panel"><div class="section-header"><h2>' + t("accessAddress") + "</h2></div>"
    + (live
      ? '<div class="share-layout">' + (qrUrl ? '<img class="qr-image" alt="' + t("siteQrAlt") + '" src="' + html(qrUrl) + '">' : "")
        + '<div class="link-box"><code>' + html(url) + "</code>"
        + (site.password ? "<p>" + t("passwordLabel") + '<code id="site-password"></code></p>' : "")
        + '<div class="actions">' + shareButtons + "</div>"
        + '<p class="muted">' + (site.password ? t("visitorsNeedPassword")
          : site.protected ? t("legacyPasswordSite") : t("siteNoPassword")) + t("managersNoPassword") + "</p></div></div>"
      : '<p class="muted">' + t("siteNotLive", { path: "<code>" + html(siteRoot + site.slug) + "</code>" }) + "</p>")
    + "</section>"
    + (ownerActions || adminActions
      ? '<section class="panel"><div class="section-header"><h2>' + t("siteSettings") + '</h2></div><div class="actions">'
        + ownerActions + adminActions + "</div></section>" : "")
    + '<section class="panel" id="site-files"></section>';
  if (site.password && live) $("#site-password").textContent = site.password;
  void siteFilesPanel(site, files);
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
    + '<button class="button" type="button" data-close>' + t("cancel") + "</button>"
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

function passwordDialog(isProtected: boolean, save: (password: string) => Promise<void>): void {
  const dialog = openDialog(isProtected ? t("changePassword") : t("setPassword"), passwordInput("password", true)
    + '<p class="muted">' + t("revisitNotice") + "</p>", t("save"), async (data) => {
    const password = String(data.get("password"));
    if (password !== password.trim()) throw new Error(t("noSpaces"));
    await save(password);
    notice(t("passwordUpdated"));
  });
  bindRandomCode(dialog);
}

function siteAction(site: Site, action: string): void {
  const path = "sites/" + encodeURIComponent(site.id);
  if (action === "update") {
    siteEditor(site);
    return;
  }
  if (action === "activity") {
    void accessScreen({ target: "site:" + site.id });
    return;
  }
  if (action === "copy") {
    copyLink(safePath(site.url), site.password, site.protected);
    return;
  }
  if (action === "password") {
    passwordDialog(site.protected, async (password) => {
      siteDetails((await api<{ site: Site }>(path, "PATCH", { password })).site);
    });
    return;
  }
  if (action === "clear-password") {
    openDialog(t("clearPassword"), "<p>" + t("removePasswordSiteText") + "</p>", t("removePasswordButton"), async () => {
      siteDetails((await api<{ site: Site }>(path, "PATCH", { password: null })).site);
      notice(t("passwordRemoved"));
    }, true);
    return;
  }
  if (action === "rename") {
    openDialog(t("renameSite"), '<label class="field"><span>' + t("siteName") + '</span><input name="name" maxlength="100" required value="'
      + html(site.name) + '"></label>', t("save"), async (data) => {
      const result = await api<{ site: Site }>(path, "PATCH", { name: String(data.get("name")).trim() });
      siteDetails(result.site);
      notice(t("nameUpdated"));
    });
    return;
  }
  const prompts: Record<string, [string, string]> = {
    unpublish: [t("unpublishTitle"), t("unpublishText")],
    republish: [t("republish"), t("republishText")],
    suspend: [t("suspend"), t("suspendSiteText")],
    unlock: [t("unlockSuspension"), t("unlockSiteText")],
  };
  const prompt = Object.hasOwn(prompts, action) ? prompts[action] : undefined;
  if (!prompt) return;
  openDialog(prompt[0], "<p>" + prompt[1] + "</p>", prompt[0], async () => {
    const result = await api<{ site: Site }>(path + "/" + action, "POST");
    siteDetails(result.site);
    notice(t("siteStateUpdated"));
  });
}

// ---------------------------------------------------------------- 网站文件管理

interface SiteFile {
  path: string;
  size: number;
}

const TEXT_FILE = /\.(html?|css|m?js|json|txt|svg|webmanifest)$/i;

/** 提交 multipart 表单（带 CSRF 和语言头）。 */
async function apiForm<T>(path: string, body: FormData): Promise<T> {
  const response = await fetch(apiRoot + path, {
    method: "POST", body, credentials: "same-origin",
    headers: { Accept: "application/json", "X-CSRF-Token": view.csrf, [LANG_HEADER]: lang() },
  });
  const data = await response.json().catch(() => null) as (T & ApiError) | null;
  if (!response.ok) throw new Error(data?.error || t("requestFailed", { status: response.status }));
  return data as T;
}

function canEditFiles(site: Site): boolean {
  const user = me();
  return user.role === "admin" || (user.id === site.owner_id && user.can_publish && site.state !== "suspended");
}

/** 渲染文件区；files 为空时向服务端读取。 */
async function siteFilesPanel(site: Site, files?: SiteFile[]): Promise<void> {
  const panel = document.querySelector<HTMLElement>("#site-files");
  if (!panel) return;
  const editable = canEditFiles(site);
  if (!files) {
    panel.innerHTML = '<p class="muted">' + t("loadingFiles") + "</p>";
    try {
      files = (await api<{ files: SiteFile[] }>("sites/" + encodeURIComponent(site.id) + "/files")).files;
    } catch (error) {
      panel.innerHTML = '<p class="form-error" role="alert">' + html((error as Error).message) + "</p>";
      return;
    }
    if (!panel.isConnected) return;
  }
  const list = files;
  const total = list.reduce((sum, file) => sum + file.size, 0);
  panel.innerHTML = '<div class="section-header"><div><h2>' + t("siteFiles") + '</h2><p class="muted">'
    + html(t("siteFilesSummary", { count: list.length, size: bytes(total) })) + "</p></div>"
    + '<div class="actions"><input class="filter" id="filter-site-files" type="search" aria-label="' + t("searchSiteFiles")
    + '" placeholder="' + t("searchSiteFiles") + '">'
    + (editable ? '<button type="button" class="button" data-files-action="new">' + t("newTextFile") + "</button>"
      + '<button type="button" class="button primary" data-files-action="upload">' + t("uploadSiteFiles") + "</button>" : "")
    + "</div></div>"
    + '<p class="muted files-intro">' + (editable ? t("siteFilesIntro") : t("readOnlyFiles")) + "</p>"
    + '<div id="site-file-rows"></div>';
  const filter = $<HTMLInputElement>("#filter-site-files", panel);
  const rows = $("#site-file-rows", panel);
  const base = "sites/" + encodeURIComponent(site.id) + "/files";
  function paint(): void {
    const query = filter.value.trim().toLowerCase();
    const results = list.filter((file) => file.path.toLowerCase().includes(query));
    if (!results.length) {
      rows.innerHTML = '<p class="empty">' + t("noMatchingSiteFiles") + "</p>";
      return;
    }
    rows.innerHTML = '<div class="table-wrap"><table><thead><tr><th scope="col">' + t("colPath") + '</th><th scope="col">' + t("size")
      + '</th><th scope="col" class="right">' + t("actions") + "</th></tr></thead><tbody>"
      + results.map((file) => {
        const index = file.path === "index.html";
        const raw = apiRoot + base + "/raw?" + new URLSearchParams({ path: file.path });
        return '<tr><td class="name"><code class="file-path">' + html(file.path) + "</code>"
          + (index ? '<span class="badge">' + t("homePage") + "</span>" : "") + "</td><td>" + html(bytes(file.size)) + "</td>"
          + '<td class="right"><div class="row-actions">'
          + '<a class="button compact" href="' + html(raw) + '">' + t("download") + "</a>"
          + (editable && TEXT_FILE.test(file.path)
            ? '<button type="button" class="button compact" data-file-action="edit" data-path="' + html(file.path) + '">' + t("editFile") + "</button>" : "")
          + (editable ? '<button type="button" class="button compact" data-file-action="move" data-path="' + html(file.path) + '">'
            + t("moveFile") + "</button>" : "")
          + (editable && !index ? '<button type="button" class="button compact danger" data-file-action="delete" data-path="'
            + html(file.path) + '">' + t("delete") + "</button>" : "")
          + "</div></td></tr>";
      }).join("") + "</tbody></table></div>";
    for (const button of rows.querySelectorAll<HTMLButtonElement>("[data-file-action]")) {
      button.addEventListener("click", () => fileAction(site, list, button.dataset.fileAction ?? "", button.dataset.path ?? ""));
    }
  }
  filter.addEventListener("input", paint);
  for (const button of panel.querySelectorAll<HTMLButtonElement>("[data-files-action]")) {
    button.addEventListener("click", () => fileAction(site, list, button.dataset.filesAction ?? "", ""));
  }
  paint();
}

function folderOptions(files: SiteFile[]): string {
  const folders = new Set<string>();
  for (const file of files) {
    const parts = file.path.split("/").slice(0, -1);
    for (let depth = 1; depth <= parts.length; depth += 1) folders.add(parts.slice(0, depth).join("/"));
  }
  return '<datalist id="site-folders">' + [...folders].sort().map((folder) => '<option value="' + html(folder) + '">').join("") + "</datalist>";
}

/** 修改成功后用服务端返回的站点和文件列表刷新详情页。 */
function afterFileChange(result: { site: Site; files: SiteFile[] }, message: string): void {
  siteDetails(result.site, result.files);
  notice(message);
}

function textEditor(title: string, path: string, content: string, site: Site, files: SiteFile[], creating: boolean): void {
  const dialog = openDialog(title, (creating
    ? '<label class="field"><span>' + t("filePath") + '</span><input name="path" required maxlength="500" list="site-folders" '
      + 'spellcheck="false" placeholder="about.html"><small>' + t("filePathHint") + "</small></label>" + folderOptions(files)
    : "")
    + '<label class="field"><span>' + t("fileContent") + '</span><textarea name="content" class="code-editor" spellcheck="false" '
    + 'rows="22"></textarea></label>', t("saveAndPublish"), async (data) => {
    const target = creating ? String(data.get("path")).trim() : path;
    const result = await api<{ site: Site; files: SiteFile[] }>("sites/" + encodeURIComponent(site.id) + "/files/content", "PUT",
      { path: target, content: String(data.get("content")) });
    afterFileChange(result, t("fileSaved"));
  });
  dialog.classList.add("wide");
  $<HTMLTextAreaElement>("textarea", dialog).value = content;
}

function fileAction(site: Site, files: SiteFile[], action: string, path: string): void {
  const base = "sites/" + encodeURIComponent(site.id) + "/files";
  switch (action) {
    case "upload":
      openDialog(t("uploadSiteFiles"), '<label class="field"><span>' + t("targetFolder") + '</span><input name="dir" maxlength="400" '
        + 'list="site-folders" spellcheck="false" placeholder="/"><small>' + t("targetFolderHint") + "</small></label>"
        + folderOptions(files)
        + '<label class="field"><span>' + t("chooseSiteFiles") + '</span><input type="file" name="files" multiple required></label>',
      t("uploadSiteFiles"), async (data) => {
        const all = data.getAll("files").filter((value): value is File => value instanceof File && value.name !== "");
        const chosen = all.filter((file) => !isJunkPath(file.name));
        if (!chosen.length) throw new Error(t("chooseFiles"));
        const body = new FormData();
        body.append("dir", String(data.get("dir") ?? "").trim());
        for (const file of chosen) body.append("files", file, file.name);
        const result = await apiForm<{ site: Site; files: SiteFile[]; skipped?: number }>(base, body);
        const skipped = (result.skipped ?? 0) + all.length - chosen.length;
        afterFileChange(result, skipped ? t("siteFilesUploadedSkipped", { count: skipped }) : t("siteFilesUploaded"));
      });
      return;
    case "new":
      textEditor(t("newTextFile"), "", "", site, files, true);
      return;
    case "edit":
      void api<{ content: string }>(base + "/content?" + new URLSearchParams({ path }))
        .then((result) => textEditor(t("editFileTitle", { path }), path, result.content, site, files, false))
        .catch((error: Error) => notice(error.message));
      return;
    case "move": {
      const dialog = openDialog(t("moveFileTitle"), '<label class="field"><span>' + t("newPath") + '</span><input name="to" required '
        + 'maxlength="500" list="site-folders" spellcheck="false"><small>' + t("filePathHint") + "</small></label>" + folderOptions(files),
      t("save"), async (data) => {
        const result = await api<{ site: Site; files: SiteFile[] }>(base + "/move", "POST", { from: path, to: String(data.get("to")).trim() });
        afterFileChange(result, t("fileMoved"));
      });
      $<HTMLInputElement>("input[name=to]", dialog).value = path;
      return;
    }
    case "delete":
      openDialog(t("delete"), "<p>" + html(t("deleteFileText", { path })) + "</p>", t("delete"), async () => {
        const result = await api<{ site: Site; files: SiteFile[] }>(base + "?" + new URLSearchParams({ path }), "DELETE");
        afterFileChange(result, t("fileDeleted"));
      }, true);
      return;
    default:
  }
}

// ---------------------------------------------------------------- 网盘

function randomCode(length = 6): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const values = crypto.getRandomValues(new Uint32Array(length));
  return Array.from(values, (value) => alphabet[value % alphabet.length]).join("");
}

function shareLabel(item: DriveItem): string {
  if (item.state !== "active") return '<span class="muted">' + t("notAccessible") + "</span>";
  if (!item.shared) return '<span class="muted">' + t("onlyMe") + "</span>";
  return t("shared") + '<span class="badge">' + (item.protected ? t("badgeProtected") : t("badgePublicLink")) + "</span>";
}

function copyShare(item: DriveItem, password = item.password): void {
  copyLink(safePath(item.url, "/link/_share/"), password, item.protected);
}

/** 分享可访问时，列表中直接提供「打开分享页」和「复制链接（和密码）」。 */
function driveQuickLinks(item: DriveItem): string {
  const url = item.shared && item.state === "active" ? safePath(item.url, "/link/_share/") : "";
  if (!url) return "";
  return '<a class="button compact" target="_blank" rel="noopener noreferrer" href="' + html(url) + '" aria-label="'
    + html(t("openSharePageOf", { name: item.name })) + '">' + t("openSharePage") + "</a>"
    + '<button type="button" class="button compact" data-copy-share="' + html(item.id) + '">'
    + (item.password ? t("copyLinkAndPassword") : t("copyLink")) + "</button>";
}

function driveSummary(item: DriveItem): string {
  return item.kind === "folder" ? t("folderSummary", { count: item.files, size: bytes(item.size) }) : t("fileSummary", { size: bytes(item.size) });
}

function driveScreen(): void {
  const user = me();
  const admin = user.role === "admin";
  const query = document.querySelector<HTMLInputElement>("#filter-drive")?.value ?? "";
  rerender = driveScreen;
  const create = user.can_publish ? '<button class="button primary" id="drive-add" type="button">' + t("uploadFiles") + "</button>" : "";
  const noPublish = user.can_publish ? "" : '<p class="notice">' + t("askForUpload") + "</p>";
  main().innerHTML = '<header class="page-header"><div><h1>' + t("navDrive") + "</h1>"
    + '<p class="muted">' + t("driveIntro") + "</p></div>" + create + "</header>"
    + '<section class="panel"><div class="section-header"><h2>' + (admin ? t("allFiles") : t("myFiles")) + "</h2>"
    + '<input class="filter" id="filter-drive" type="search" aria-label="' + t("searchFiles") + '" placeholder="'
    + t("searchFilesPlaceholder") + '">' + "</div>" + noPublish + '<div id="drive-rows"></div></section>';
  const filter = $<HTMLInputElement>("#filter-drive");
  filter.value = query;
  const rows = $("#drive-rows");
  function paint(): void {
    const query = filter.value.trim().toLowerCase();
    const statuses = driveStatuses();
    const results = view.drive.filter((item) => [item.name, item.login].some((value) => value.toLowerCase().includes(query)));
    if (!results.length) {
      rows.innerHTML = '<p class="empty">' + (query ? t("noMatchingFiles") : t("noFiles")) + "</p>";
      return;
    }
    rows.innerHTML = '<div class="table-wrap"><table><thead><tr><th scope="col">' + t("colName") + "</th>"
      + (admin ? '<th scope="col">' + t("owner") + "</th>" : "") + '<th scope="col">' + t("colShare") + '</th><th scope="col">'
      + t("status") + '</th><th scope="col" class="right">' + t("actions") + "</th></tr></thead><tbody>" + results.map((item) =>
        '<tr><td><b class="name">' + html(item.name) + '</b><span class="address">' + html(driveSummary(item)) + "</span></td>"
        + (admin ? "<td>" + html(item.login) + "</td>" : "") + "<td>" + shareLabel(item) + "</td>"
        + "<td>" + status(item.state, statuses) + '</td><td class="right"><div class="row-actions">' + driveQuickLinks(item)
        + '<button type="button" class="button compact" data-drive-id="' + html(item.id) + '">' + t("details") + "</button></div></td></tr>")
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

function passwordInput(name = "password", required = false, emptyHint = t("driveEmptyHint")): string {
  return '<div class="field"><label for="drive-password">' + t("passwordField") + (required ? "" : t("optional")) + "</label>"
    + '<div class="code-fields"><input id="drive-password" name="' + name + '" autocomplete="off" spellcheck="false" maxlength="'
    + PASSWORD_MAX + '" minlength="' + PASSWORD_MIN + '"' + (required ? " required" : "") + ' aria-describedby="drive-password-help">'
    + '<button type="button" class="button" data-random-code>' + t("randomCode") + "</button></div>"
    + '<small id="drive-password-help">' + t("passwordHint", { min: PASSWORD_MIN, max: PASSWORD_MAX })
    + (required ? "" : emptyHint) + t("managersCanView") + "</small></div>";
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
  if (!files.length) throw new Error(t("chooseUpload"));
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
      throw new Error(t("noDotName"));
    }
    prepared.push({ file, path });
  }
  if (!prepared.length) throw new Error(t("emptyFolder"));
  if (prepared.length > MAX_UPLOAD_FILES) throw new Error(t("tooManyFiles", { count: MAX_UPLOAD_FILES }));
  const blocked = prepared.filter((entry) => blockedName(entry.path.split("/").pop() ?? ""));
  if (blocked.length) {
    throw new Error(t("blockedFiles", { files: blocked.slice(0, 3).map((entry) => entry.path).join(t("listSeparator")) })
      + (blocked.length > 3 ? t("blockedMore", { count: blocked.length }) : ""));
  }
  const total = prepared.reduce((sum, entry) => sum + entry.file.size, 0);
  if (total > MAX_UPLOAD_BYTES) throw new Error(t("tooLarge", { size: bytes(total) }));
  return { files: prepared, skipped, defaultName: [...defaultName].slice(0, 100).join("") };
}

function driveEditor(): void {
  rerender = driveEditor;
  main().innerHTML = '<header class="page-header"><div><h1>' + t("uploadToDrive") + "</h1></div>"
    + '<button type="button" class="button" id="back-drive">' + t("back") + "</button></header>"
    + '<section class="panel"><form id="drive-editor" class="form">'
    + "<fieldset><legend>" + t("uploadMode") + '</legend><div class="actions">'
    + '<label class="check"><input name="mode" type="radio" value="file" checked> ' + t("singleFile") + "</label>"
    + '<label class="check"><input name="mode" type="radio" value="folder"> ' + t("folder") + "</label></div></fieldset>"
    + '<label class="field" data-file="file"><span>' + t("file") + '</span><input type="file" name="file_input" required></label>'
    + '<label class="field" data-file="folder" hidden><span>' + t("folder") + "</span>"
    + '<input type="file" name="folder_input" webkitdirectory multiple disabled>'
    + "<small>" + t("folderStructureHint") + "</small></label>"
    + '<label class="field"><span>' + t("displayName") + '</span><input name="name" maxlength="100" placeholder="'
    + t("displayNamePlaceholder") + '"></label>'
    + '<label class="check"><input name="shared" type="checkbox" checked> ' + t("enableShare") + "</label>"
    + passwordInput()
    + '<p class="notice">' + t("driveRules", { count: MAX_UPLOAD_FILES }) + "</p>"
    + '<p class="form-error" role="alert" hidden></p>' + progressBlock()
    + '<div class="actions"><button class="button primary" type="submit">' + t("upload") + "</button></div></form></section>";
  const form = $<HTMLFormElement>("#drive-editor");
  $("#back-drive").addEventListener("click", () => void navigate("drive"));
  bindModeSwitch(form);
  bindRandomCode(form);
  bindForm(form, async () => {
    const mode = (form.elements.namedItem("mode") as RadioNodeList).value;
    const input = field(form, mode === "file" ? "file_input" : "folder_input");
    const prepared = prepareDriveFiles(mode, Array.from(input.files ?? []));
    const password = field(form, "password").value;
    if (password && (password !== password.trim() || [...password].length < PASSWORD_MIN)) throw passwordRuleError();
    const body = new FormData();
    body.append("name", field(form, "name").value.trim() || prepared.defaultName);
    body.append("shared", field(form, "shared").checked ? "1" : "0");
    body.append("password", password);
    body.append("mode", mode);
    for (const entry of prepared.files) body.append("files", entry.file, entry.path);
    const wrapper = $("#upload-progress");
    wrapper.hidden = false;
    $("[data-progress-caption]", wrapper).textContent = t("uploading");
    const progress = $<HTMLProgressElement>("progress", wrapper);
    progress.value = 0;
    const navToken = navigation;
    try {
      const result = await upload<{ item: DriveItem }>("drive", body, progress, t("uploadedSaving"));
      notice(prepared.skipped ? t("uploadDoneSkipped", { count: prepared.skipped }) : t("uploadDone"));
      if (navToken === navigation && main().contains(form)) driveDetails(result.item, password || undefined);
    } finally {
      wrapper.hidden = true;
    }
  });
}

/** 访问密码来自服务端的加密副本（item.password）；justSet 用于刚设置后的即时显示。 */
function driveDetails(item: DriveItem, justSet?: string): void {
  rerender = () => driveDetails(item, justSet);
  const knownPassword = item.password ?? justSet;
  const user = me();
  const admin = user.role === "admin";
  const owner = user.id === item.owner_id && user.can_publish;
  const suspended = item.state === "suspended";
  const url = safePath(item.url, "/link/_share/");
  const qrUrl = safePath(item.qr_url, "/link/_api/");
  const reachable = item.shared && !suspended && Boolean(url);
  const ownerActions = owner && !suspended
    ? '<button type="button" class="button" data-drive-action="rename">' + t("rename") + "</button>"
      + '<button type="button" class="button" data-drive-action="password">' + (item.protected ? t("changePassword") : t("setPassword")) + "</button>"
      + (item.protected ? '<button type="button" class="button" data-drive-action="clear-password">' + t("clearPassword") + "</button>" : "")
      + '<button type="button" class="button" data-drive-action="toggle-share">' + (item.shared ? t("toggleShareOff") : t("toggleShareOn")) + "</button>"
    : "";
  const adminActions = admin
    ? (suspended ? '<button type="button" class="button" data-drive-action="unlock">' + t("unlockSuspension") + "</button>"
      : '<button type="button" class="button danger" data-drive-action="suspend">' + t("suspend") + "</button>") : "";
  const deleteAction = (owner && !suspended) || admin
    ? '<button type="button" class="button danger" data-drive-action="delete">' + t("delete") + "</button>" : "";
  const shareBody = reachable
    ? '<div class="share-layout">' + (qrUrl ? '<img class="qr-image" alt="' + t("shareQrAlt") + '" src="' + html(qrUrl) + '">' : "")
      + '<div class="link-box"><code>' + html(url) + "</code>"
      + (knownPassword ? "<p>" + t("passwordLabel") + '<code id="known-password"></code></p>'
        : item.protected ? '<p class="muted">' + t("legacyPasswordDrive") + "</p>" : "")
      + '<div class="actions"><a target="_blank" rel="noopener noreferrer" class="button compact" href="' + html(url) + '">'
      + t("openSharePage") + "</a>"
      + '<button type="button" class="button compact" data-drive-action="copy">' + t("copyLink") + "</button>"
      + (knownPassword ? '<button type="button" class="button compact" data-drive-action="copy-with-password">'
        + t("copyLinkAndPassword") + "</button>" : "")
      + (qrUrl ? '<a class="button compact" download="share-' + html(item.id) + '-qr.png" href="' + html(qrUrl) + '">'
        + t("downloadQr") + "</a>" : "")
      + '<button type="button" class="button compact" data-drive-action="activity">' + t("viewActivity") + "</button>"
      + "</div>" + (item.protected ? "" : '<p class="muted">' + t("driveNoPassword") + "</p>") + "</div></div>"
    : '<p class="muted">' + (suspended ? t("driveSuspended") : t("driveShareOff"))
      + (url ? t("sharePageLabel") + '<a target="_blank" rel="noopener noreferrer" href="' + html(url) + '">' + html(url) + "</a>" : "")
      + "</p>";
  main().innerHTML = '<header class="page-header"><div><h1>' + html(item.name) + "</h1><p>" + status(item.state, driveStatuses())
    + "</p></div>" + '<button type="button" class="button" id="back-drive">' + t("backToList") + "</button></header>"
    + '<section class="panel"><div class="section-header"><h2>' + t("shareLink") + "</h2></div>" + shareBody + "</section>"
    + '<section class="panel"><div class="section-header"><h2>' + t("fileInfo") + '</h2></div><dl class="meta-list">'
    + "<dt>" + t("type") + "</dt><dd>" + (item.kind === "folder" ? t("folderWithCount", { count: item.files }) : t("singleFile")) + "</dd>"
    + "<dt>" + t("size") + "</dt><dd>" + html(bytes(item.size)) + "</dd>"
    + "<dt>" + t("passwordField") + "</dt><dd>" + (item.protected ? t("passwordSet") : t("passwordNotSet")) + "</dd>"
    + (admin ? "<dt>" + t("owner") + "</dt><dd>" + html(item.login) + "</dd>" : "")
    + "<dt>" + t("uploadedAt") + "</dt><dd>" + html(t("beijingTime", { time: shanghaiTime(item.created_at) })) + "</dd></dl></section>"
    + (ownerActions || adminActions || deleteAction
      ? '<section class="panel"><div class="section-header"><h2>' + t("settings") + '</h2></div><div class="actions">'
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
      copyText(url, t("linkCopied"));
      return;
    case "copy-with-password":
      copyShare(item, knownPassword);
      return;
    case "activity":
      void accessScreen({ target: "drive:" + item.id });
      return;
    case "rename":
      openDialog(t("renameTitle"), '<label class="field"><span>' + t("colName") + '</span><input name="name" maxlength="100" required value="'
        + html(item.name) + '"></label>', t("save"), async (data) => {
        await patch({ name: String(data.get("name")).trim() }, t("nameUpdated"), knownPassword);
      });
      return;
    case "password":
      passwordDialog(item.protected, async (password) => {
        const result = await api<{ item: DriveItem }>(path, "PATCH", { password });
        driveDetails(result.item, password);
      });
      return;
    case "clear-password":
      openDialog(t("clearPassword"), "<p>" + t("removePasswordDriveText") + "</p>", t("removePasswordButton"), async () => {
        await patch({ password: null }, t("passwordRemoved"));
      }, true);
      return;
    case "toggle-share":
      if (item.shared) {
        openDialog(t("shareOffTitle"), "<p>" + t("shareOffText") + "</p>", t("shareOffTitle"), async () => {
          await patch({ shared: false }, t("shareClosed"));
        }, true);
      } else {
        void patch({ shared: true }, t("shareOpened")).catch((error: Error) => notice(error.message));
      }
      return;
    case "delete":
      openDialog(t("delete"), "<p>" + html(t("deleteText", { name: item.name })) + "</p>", t("delete"), async () => {
        await api(path, "DELETE");
        notice(t("deleted"));
        await navigate("drive");
      }, true);
      return;
    case "suspend":
    case "unlock": {
      const [title, text] = action === "suspend"
        ? [t("suspend"), t("suspendDriveText")]
        : [t("unlockSuspension"), t("unlockDriveText")];
      openDialog(title, "<p>" + text + "</p>", title, async () => {
        const result = await api<{ item: DriveItem }>(path + "/" + action, "POST");
        driveDetails(result.item);
        notice(t("stateUpdated"));
      }, action === "suspend");
      return;
    }
    default:
  }
}

// ---------------------------------------------------------------- 访问记录

type AccessKind = "site_view" | "site_locked" | "site_unlock" | "site_unlock_failed" | "share_view" | "share_locked"
  | "share_unlock" | "share_unlock_failed" | "share_download" | "share_archive";

interface AccessRecord {
  id: number;
  created: number;
  kind: AccessKind;
  path: string | null;
  ip: string | null;
  referer: string | null;
  user: string | null;
  internal: boolean;
  agent: { browser: string; device: string; bot: boolean };
  target: { type: "site" | "drive"; id: number | null; name: string; slug: string | null };
}

interface AccessResult {
  summary: { total: number; views: number; visitors: number; downloads: number; failed: number };
  daily: { day: string; count: number }[];
  records: AccessRecord[];
  next_before: string | null;
  retention_days: number;
}

interface AccessFilters {
  days: number;
  group: string;
  target: string;
  q: string;
  internal: boolean;
}

const accessFilters: AccessFilters = { days: 7, group: "", target: "", q: "", internal: false };
const RANGES = [1, 7, 30, 90, 180];

function accessQuery(extra: Record<string, string> = {}): string {
  const query = new URLSearchParams({ days: String(accessFilters.days), ...extra });
  if (accessFilters.group) query.set("group", accessFilters.group);
  if (accessFilters.target) query.set("target", accessFilters.target);
  if (accessFilters.q) query.set("q", accessFilters.q);
  if (accessFilters.internal) query.set("internal", "1");
  return query.toString();
}

function compact(value: number): string {
  return new Intl.NumberFormat(lang() === "zh" ? "zh-CN" : "en-US", { notation: value >= 10000 ? "compact" : "standard" }).format(value);
}

function beijingTime(seconds: number): string {
  return new Date((seconds + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19);
}

/** 打开访问记录页；preset 用于从网站或网盘详情页直接筛选某个对象。 */
async function accessScreen(preset?: Partial<AccessFilters>): Promise<void> {
  if (preset) Object.assign(accessFilters, { group: "", q: "" }, preset);
  markSection("access");
  rerender = () => void accessScreen();
  const token = ++navigation;
  // 对象筛选需要网站和网盘列表。
  if (!view.sites.length || !view.drive.length) {
    try {
      const [sites, drive] = await Promise.all([api<{ sites: Site[] }>("sites"), api<{ items: DriveItem[] }>("drive")]);
      view.sites = sites.sites;
      view.drive = drive.items;
    } catch {
      // 列表读取失败不影响查看记录。
    }
    if (token !== navigation) return;
  }
  const admin = me().role === "admin";
  const option = (value: string, label: string, selected: string) =>
    '<option value="' + html(value) + '"' + (value === selected ? " selected" : "") + ">" + html(label) + "</option>";
  const targetOptions = option("", t("targetAll"), accessFilters.target)
    + (view.sites.length ? '<optgroup label="' + t("targetSites") + '">'
      + view.sites.map((site) => option("site:" + site.id, site.name + " · /link/" + site.slug, accessFilters.target)).join("") + "</optgroup>" : "")
    + (view.drive.length ? '<optgroup label="' + t("targetDrive") + '">'
      + view.drive.map((item) => option("drive:" + item.id, item.name, accessFilters.target)).join("") + "</optgroup>" : "");
  main().innerHTML = '<header class="page-header"><div><h1>' + t("navAccess") + '</h1><p class="muted" id="access-intro"></p></div>'
    + '<a class="button" id="access-export" href="#">' + t("exportExcel") + "</a></header>"
    + '<section class="panel access-filters"><div class="filter-row">'
    + '<label class="field"><span>' + t("rangeLabel") + '</span><select name="days">'
    + RANGES.map((days) => option(String(days), days === 1 ? t("rangeToday") : t("rangeDays", { days }), String(accessFilters.days))).join("")
    + "</select></label>"
    + '<label class="field"><span>' + t("groupLabel") + '</span><select name="group">'
    + option("", t("groupAll"), accessFilters.group) + option("views", t("groupViews"), accessFilters.group)
    + option("downloads", t("groupDownloads"), accessFilters.group) + option("passwords", t("groupPasswords"), accessFilters.group)
    + "</select></label>"
    + '<label class="field wide"><span>' + t("targetLabel") + '</span><select name="target">' + targetOptions + "</select></label>"
    + '<label class="field wide"><span>' + t("accessSearch") + '</span><input type="search" name="q" maxlength="100" value="'
    + html(accessFilters.q) + '"></label>'
    + '<label class="check"><input type="checkbox" name="internal"' + (accessFilters.internal ? " checked" : "") + "> "
    + t("includeInternal") + "</label></div></section>"
    + '<div id="access-body"><p class="muted">' + t("loading") + "</p></div>";
  const filtersPanel = $(".access-filters");
  let debounce: ReturnType<typeof setTimeout> | undefined;
  filtersPanel.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    if (target.name === "days") accessFilters.days = Number(target.value);
    if (target.name === "group") accessFilters.group = target.value;
    if (target.name === "target") accessFilters.target = target.value;
    if (target.name === "internal") accessFilters.internal = (target as HTMLInputElement).checked;
    if (target.name !== "q") void loadAccess(token);
  });
  $<HTMLInputElement>("input[name=q]", filtersPanel).addEventListener("input", (event) => {
    clearTimeout(debounce);
    accessFilters.q = (event.target as HTMLInputElement).value.trim();
    debounce = setTimeout(() => void loadAccess(token), 300);
  });
  $("#access-intro").textContent = admin ? t("accessIntro", { days: 180 }) : t("accessIntroMine", { days: 180 });
  await loadAccess(token);
}

async function loadAccess(token: number): Promise<void> {
  const body = document.querySelector<HTMLElement>("#access-body");
  if (!body) return;
  $<HTMLAnchorElement>("#access-export").href = apiRoot + "access.xlsx?" + accessQuery() + "&lang=" + lang();
  let result: AccessResult;
  try {
    result = await api<AccessResult>("access?" + accessQuery());
  } catch (error) {
    if (token === navigation) body.innerHTML = '<p class="form-error" role="alert">' + html((error as Error).message) + "</p>";
    return;
  }
  if (token !== navigation || !body.isConnected) return;
  const tiles: [string, number][] = [[t("statViews"), result.summary.views], [t("statVisitors"), result.summary.visitors],
    [t("statDownloads"), result.summary.downloads], [t("statFailed"), result.summary.failed]];
  body.innerHTML = '<section class="kpi-row">' + tiles.map(([label, value]) =>
    '<div class="panel stat-tile"><span class="stat-label">' + html(label) + '</span><span class="stat-value">'
    + html(compact(value)) + "</span></div>").join("") + "</section>"
    + '<section class="panel"><div class="section-header"><h2>' + t("dailyTitle") + "</h2></div>" + dailyChart(result.daily) + "</section>"
    + '<section class="panel"><div id="access-rows"></div><div class="actions access-more"></div></section>';
  sizeDailyBars(body);
  bindDailyTooltip(body);
  const rows = $("#access-rows", body);
  const more = $(".access-more", body);
  const records: AccessRecord[] = [];
  const paint = (page: AccessResult) => {
    records.push(...page.records);
    rows.innerHTML = records.length ? accessTable(records) : '<p class="empty">' + t("noRecords") + "</p>";
    more.innerHTML = page.next_before ? '<button type="button" class="button">' + t("loadMore") + "</button>" : "";
    more.querySelector("button")?.addEventListener("click", async (event) => {
      (event.currentTarget as HTMLButtonElement).disabled = true;
      try {
        const next = await api<AccessResult>("access?" + accessQuery({ before: String(page.next_before) }));
        if (token === navigation) paint(next);
      } catch (error) {
        notice((error as Error).message);
      }
    });
  };
  paint(result);
}

/** 每日记录数：单一序列柱状图（一种颜色、无图例），悬停显示数值，并附屏幕阅读器可读的表格。 */
function dailyChart(daily: { day: string; count: number }[]): string {
  const counts = new Map(daily.map((entry) => [entry.day, entry.count]));
  const days: string[] = [];
  const today = new Date(Date.now() + 8 * 3600_000);
  const span = Math.max(1, accessFilters.days);
  for (let offset = span - 1; offset >= 0; offset -= 1) {
    days.push(new Date(today.getTime() - offset * 86400_000).toISOString().slice(0, 10));
  }
  const max = Math.max(1, ...days.map((day) => counts.get(day) ?? 0));
  // 管理台的 CSP 禁止内联 style 属性：柱宽由 flex 平分，柱高在插入后由 sizeDailyBars 设置。
  const bars = days.map((day) => {
    const count = counts.get(day) ?? 0;
    const height = count ? Math.max(2, (count / max) * 100) : 0;
    return '<div class="day-bar" data-tip="' + html(t("dailyTooltip", { day, count })) + '"><span data-height="'
      + height.toFixed(2) + '"></span></div>';
  }).join("");
  const labels = [days[0]!, days[Math.floor(days.length / 2)]!, days.at(-1)!].filter((day, index, list) => list.indexOf(day) === index);
  return '<div class="daily-chart" role="img" aria-label="' + html(t("dailyTitle")) + '">'
    + '<div class="daily-axis"><span>' + html(compact(max)) + "</span><span>0</span></div>"
    + '<div class="daily-plot"><div class="daily-grid"></div>' + bars + '<div class="chart-tip" hidden></div></div>'
    + '<div class="daily-labels">' + labels.map((day) => "<span>" + html(day.slice(5)) + "</span>").join("") + "</div></div>"
    + '<table class="visually-hidden"><caption>' + t("dailyTable") + '</caption><thead><tr><th scope="col">' + t("colDay")
    + '</th><th scope="col">' + t("colCount") + "</th></tr></thead><tbody>"
    + days.map((day) => "<tr><td>" + day + "</td><td>" + (counts.get(day) ?? 0) + "</td></tr>").join("") + "</tbody></table>";
}

function sizeDailyBars(root: HTMLElement): void {
  for (const bar of root.querySelectorAll<HTMLElement>(".day-bar span")) bar.style.height = (bar.dataset.height ?? "0") + "%";
}

function bindDailyTooltip(root: HTMLElement): void {
  const plot = root.querySelector<HTMLElement>(".daily-plot");
  const tip = root.querySelector<HTMLElement>(".chart-tip");
  if (!plot || !tip) return;
  plot.addEventListener("pointermove", (event) => {
    const bar = (event.target as Element).closest<HTMLElement>(".day-bar");
    for (const active of plot.querySelectorAll(".day-bar.active")) if (active !== bar) active.classList.remove("active");
    if (!bar) {
      tip.hidden = true;
      return;
    }
    bar.classList.add("active");
    tip.textContent = bar.dataset.tip ?? "";
    tip.hidden = false;
    const box = plot.getBoundingClientRect();
    const x = Math.min(Math.max(event.clientX - box.left, 60), box.width - 60);
    tip.style.left = x + "px";
  });
  plot.addEventListener("pointerleave", () => {
    tip.hidden = true;
    for (const active of plot.querySelectorAll(".day-bar.active")) active.classList.remove("active");
  });
}

function accessTable(records: AccessRecord[]): string {
  return '<div class="table-wrap"><table class="access-table"><thead><tr><th scope="col">' + t("colTime") + '</th><th scope="col">'
    + t("colAction") + '</th><th scope="col">' + t("colItem") + '</th><th scope="col">' + t("colDetail") + '</th><th scope="col">'
    + t("colVisitor") + '</th><th scope="col">' + t("colDevice") + '</th><th scope="col">' + t("colReferer") + '</th><th scope="col">'
    + t("colUser") + "</th></tr></thead><tbody>"
    + records.map((record) => "<tr><td class=\"nowrap\">" + html(beijingTime(record.created)) + "</td><td>"
      + html(t(("kind_" + record.kind) as "kind_site_view")) + "</td><td>" + html(record.target.name)
      + (record.target.slug ? '<span class="address">/link/' + html(record.target.slug) + "</span>" : "") + "</td>"
      + '<td class="name">' + html(record.path ?? "") + "</td><td><code>" + html(record.ip ?? "-") + "</code></td><td>"
      + html(record.agent.browser + " · " + record.agent.device) + (record.agent.bot ? '<span class="badge">' + t("botBadge") + "</span>" : "")
      + "</td><td>" + html(record.referer === "(self)" ? t("refererSelf") : record.referer ?? "-") + "</td><td>"
      + html(record.user ?? "-") + (record.internal ? '<span class="badge">' + t("internalBadge") + "</span>" : "") + "</td></tr>").join("")
    + "</tbody></table></div>";
}

// ---------------------------------------------------------------- 用户

function usersScreen(): void {
  rerender = usersScreen;
  const statuses = userStatuses();
  main().innerHTML = '<header class="page-header"><div><h1>' + t("navUsers") + "</h1>"
    + '<p class="muted">' + t("usersIntro") + "</p></div>"
    + '<button type="button" class="button primary" id="user-add">' + t("newUser") + "</button></header>"
    + '<section class="panel"><div class="table-wrap"><table><thead><tr><th scope="col">' + t("account") + "</th>"
    + '<th scope="col">' + t("mesUserId") + '</th><th scope="col">' + t("role") + '</th><th scope="col">' + t("publishAndUpload")
    + '</th><th scope="col">' + t("accountStatus") + '</th><th scope="col" class="right">' + t("actions") + "</th></tr></thead><tbody>"
    + view.users.map((user) => '<tr><td class="name">' + html(user.login) + "</td><td>"
      + html(user.mes_id) + "</td><td>" + (user.role === "admin" ? t("roleAdmin") : t("rolePublisher")) + "</td><td>"
      + (user.can_publish ? t("allowed") : t("denied")) + "</td><td>" + status(user.state, statuses) + '</td><td class="right">'
      + '<button type="button" class="button compact" data-user-id="' + html(user.id) + '">' + t("edit") + "</button></td></tr>").join("")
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
    statusLine.textContent = t("readingMes");
    try {
      const query = new URLSearchParams({ q: search.value.trim(), offset: String(offset) });
      const result = await api<{ users: DirectoryUser[]; next_offset: number | null; prev_offset: number | null }>(
        "users/mes-directory?" + query);
      if (!dialog.open || requested !== version) return;
      for (const user of result.users) {
        const option = new Option(user.name + " · " + user.employee_no + (user.granted ? t("alreadyAdded") : ""), String(user.mes_id));
        option.disabled = user.granted;
        users.add(option);
      }
      users.value = "";
      users.disabled = !result.users.some((user) => !user.granted);
      statusLine.textContent = result.users.length ? t("pickUser") : t("noUsersFound");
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
    ? '<label class="field"><span>' + t("account") + '</span><input readonly value="' + html(user.login) + '"></label>'
    : '<div class="field"><label for="mes-search">' + t("chooseMesUser") + "</label>"
      + '<input type="search" id="mes-search" maxlength="60" placeholder="' + t("searchUserPlaceholder") + '" autocomplete="off" autofocus>'
      + '<select id="mes-user" name="mes_id" size="5" aria-label="' + t("mesUserList") + '"'
      + ' aria-describedby="mes-directory-status" required disabled></select>'
      + '<small id="mes-directory-status" role="status"></small>'
      + '<div class="actions"><button class="button compact" type="button" id="mes-prev" hidden>' + t("previousPage") + "</button>"
      + '<button class="button compact" type="button" id="mes-next" hidden>' + t("nextPage") + "</button>"
      + '<button class="button compact" type="button" id="mes-retry" hidden>' + t("retry") + "</button></div></div>";
  const fields = identity
    + '<label class="field"><span>' + t("role") + '</span><select name="role">'
    + '<option value="publisher"' + (role === "publisher" ? " selected" : "") + ">" + t("rolePublisher") + "</option>"
    + '<option value="admin"' + (role === "admin" ? " selected" : "") + ">" + t("roleAdmin") + "</option></select></label>"
    + '<label class="check"><input name="can_publish" type="checkbox"'
    + (!user || user.can_publish ? " checked" : "") + "> " + t("allowPublish") + "</label>"
    + (editing ? '<label class="field"><span>' + t("accountStatus") + '</span><select name="state">'
      + '<option value="active"' + (enabled ? " selected" : "") + ">" + t("userActive") + "</option>"
      + '<option value="disabled"' + (!enabled ? " selected" : "") + ">" + t("userDisabled") + "</option></select></label>" : "");
  const dialog = openDialog(editing ? t("editUser") : t("newUser"), fields, t("save"), async (data) => {
    const payload: Record<string, unknown> = { role: data.get("role"), can_publish: data.has("can_publish") };
    if (user) {
      payload.state = data.get("state");
    } else {
      if (!data.get("mes_id")) throw new Error(t("pickMesUserFirst"));
      payload.mes_id = Number(data.get("mes_id"));
    }
    await api(user ? "users/" + encodeURIComponent(user.id) : "users", user ? "PATCH" : "POST", payload);
    notice(user ? t("userUpdated") : t("userCreated"));
    if (user && String(user.id) === String(me().id)) await openSession(await api<SessionInfo>("session"));
    else await navigate("users");
  });
  if (!editing) loadMesDirectory(dialog);
}

// ---------------------------------------------------------------- 启动

bindLangToggles();
onLangChange(() => {
  notification.hidden = true;
  if (view.user) signedInShell();
  rerender?.();
});

api<SessionInfo>("session").then(openSession).catch((error: Error) => {
  app.removeAttribute("aria-busy");
  app.innerHTML = '<main id="main" class="loading-screen"><p role="alert">' + html(error.message)
    + '</p><a href="/link/">' + t("reload") + "</a></main>";
});
