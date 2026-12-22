/** 设了访问密码的网站：访客输入密码后重新载入页面。中英双语。 */
import { $, html } from "./common.ts";
import { errorText, mountLangToggle, onLangChange, requestJson, translator } from "./i18n.ts";

const t = translator({
  pageTitle: { zh: "HostPages · 需要访问密码", en: "HostPages · Password required" },
  docTitle: { zh: "{name} · 需要访问密码", en: "{name} · Password required" },
  opening: { zh: "正在打开…", en: "Opening…" },
  hint: { zh: "此网页设置了访问密码，请输入后查看。", en: "This page is password protected. Enter the password to view it." },
  password: { zh: "访问密码", en: "Password" },
  open: { zh: "打开网页", en: "Open page" },
  failedTitle: { zh: "无法打开网页", en: "Unable to open this page" },
});

const shell = $("#share");
const panel = $("#lock-panel");
const rawSlug = location.pathname.split("/")[2] ?? "";
const endpoint = "/link/_api/site-access/" + rawSlug;
let info: { name: string; locked: boolean; csrf: string } | null = null;
let failure: unknown = null;

function render(): void {
  document.title = info ? t("docTitle", { name: info.name }) : t("pageTitle");
  if (failure) {
    panel.innerHTML = '<h1 class="share-title">' + t("failedTitle") + '</h1><p class="muted">' + html(errorText(failure)) + "</p>";
    return;
  }
  if (!info) {
    panel.innerHTML = '<p class="muted">' + t("opening") + "</p>";
    return;
  }
  const typed = document.querySelector<HTMLInputElement>("#unlock-form input[name=password]")?.value ?? "";
  const shownError = document.querySelector<HTMLElement>("#unlock-form .form-error:not([hidden])") ? lastError : null;
  panel.innerHTML = '<h1 class="share-title">' + html(info.name) + "</h1>"
    + '<p class="muted">' + t("hint") + "</p>"
    + '<form class="form lock-form" id="unlock-form"><label class="field"><span>' + t("password") + "</span>"
    + '<input name="password" type="password" autocomplete="off" required maxlength="64" autofocus></label>'
    + '<p class="form-error" role="alert" hidden></p>'
    + '<div class="actions"><button class="button primary" type="submit">' + t("open") + "</button></div></form>";
  const form = $<HTMLFormElement>("#unlock-form");
  const input = form.elements.namedItem("password") as HTMLInputElement;
  const error = $(".form-error", form);
  input.value = typed;
  if (shownError) {
    error.textContent = errorText(shownError);
    error.hidden = false;
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $<HTMLButtonElement>('[type="submit"]', form);
    button.disabled = true;
    error.hidden = true;
    try {
      await requestJson(endpoint, {
        method: "POST", body: JSON.stringify({ password: input.value }),
        headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": info!.csrf },
      });
      location.reload();
    } catch (reason) {
      lastError = reason;
      error.textContent = errorText(reason);
      error.hidden = false;
      button.disabled = false;
    }
  });
}

let lastError: unknown = null;

async function load(): Promise<void> {
  try {
    info = await requestJson(endpoint, { headers: { Accept: "application/json" } });
    if (!info!.locked) {
      location.reload();
      return;
    }
  } catch (reason) {
    failure = reason;
  }
  render();
  shell.removeAttribute("aria-busy");
}

mountLangToggle($<HTMLButtonElement>("#lang-toggle"));
onLangChange(render);
render();
void load();
