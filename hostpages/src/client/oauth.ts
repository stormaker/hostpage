/** OAuth2 授权确认页：用浏览器中已有的壹禾MES 会话换取一次性授权码。中英双语。 */
import { $ } from "./common.ts";
import { LANG_HEADER, lang, mountLangToggle, onLangChange, translator } from "./i18n.ts";

const t = translator({
  pageTitle: { zh: "HostPages · 壹禾MES 登录", en: "HostPages · Sign in with Yihe MES" },
  headline: { zh: "网页托管与网盘", en: "Web hosting & file sharing" },
  tagline: { zh: "发布 HTML 网页和前端项目，上传文件并通过链接分享。", en: "Publish HTML pages and front-end projects, upload files and share them by link." },
  title: { zh: "使用壹禾MES 登录", en: "Sign in with Yihe MES" },
  intro: { zh: "HostPages 将验证你当前的壹禾MES 登录身份。", en: "HostPages will verify your current Yihe MES sign-in." },
  continue: { zh: "继续登录 HostPages", en: "Continue to HostPages" },
  openMes: { zh: "打开壹禾MES 登录", en: "Open Yihe MES sign-in" },
  backHome: { zh: "返回 HostPages", en: "Back to HostPages" },
  verifying: { zh: "正在验证壹禾MES 会话…", en: "Verifying your Yihe MES session…" },
  needMesLogin: { zh: "请先打开壹禾MES 登录，登录成功后返回此页继续。", en: "Please sign in to Yihe MES first, then come back to this page to continue." },
  failed: { zh: "验证未成功，请重试。", en: "Verification failed. Please try again." },
  unavailable: { zh: "暂时无法验证身份，请刷新后重试。", en: "Unable to verify your identity right now. Please refresh and try again." },
});
type Key = Parameters<typeof t>[0];

const statusText = $<HTMLParagraphElement>("#auth-status");
const continueButton = $<HTMLButtonElement>("#continue-auth");
/** 当前状态提示的文案键；服务端返回的错误原文无法翻译时保存在 serverMessage。 */
let statusKey: Key | null = null;
let serverMessage = "";

function paint(): void {
  document.title = t("pageTitle");
  for (const element of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n as Key);
  }
  statusText.textContent = serverMessage || (statusKey ? t(statusKey) : "");
}

function show(key: Key | null, message = ""): void {
  statusKey = key;
  serverMessage = message;
  paint();
}

continueButton.addEventListener("click", async () => {
  continueButton.disabled = true;
  show("verifying");
  try {
    const token = window.localStorage.getItem("yihe_mes_token");
    if (!token) {
      show("needMesLogin");
      return;
    }
    const response = await fetch("/link/_api/session", { credentials: "same-origin" });
    const { csrf } = await response.json() as { csrf: string };
    const authorization = await fetch(window.location.pathname + window.location.search, {
      method: "POST",
      credentials: "same-origin",
      headers: { Authorization: "Bearer " + token, "X-CSRF-Token": csrf, [LANG_HEADER]: lang() },
    });
    const result = await authorization.json() as { redirect?: string; error?: string };
    if (!authorization.ok || !result.redirect) {
      show(result.error ? null : "failed", result.error ?? "");
      return;
    }
    const next = new URL(result.redirect, location.origin);
    if (next.origin !== location.origin || next.pathname !== "/link/_api/oauth/callback") {
      throw new Error("OAuth callback does not match HostPages");
    }
    location.assign(next.href);
  } catch {
    show("unavailable");
  } finally {
    continueButton.disabled = false;
  }
});

mountLangToggle($<HTMLButtonElement>("#lang-toggle"));
onLangChange(paint);
paint();
