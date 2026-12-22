/** OAuth2 授权确认页：用浏览器中已有的壹禾MES 会话换取一次性授权码。 */
import { $ } from "./common.ts";

const statusText = $<HTMLParagraphElement>("#auth-status");
const continueButton = $<HTMLButtonElement>("#continue-auth");

continueButton.addEventListener("click", async () => {
  continueButton.disabled = true;
  statusText.textContent = "正在验证壹禾MES 会话…";
  try {
    const token = window.localStorage.getItem("yihe_mes_token");
    if (!token) {
      statusText.textContent = "请先打开壹禾MES 登录，登录成功后返回此页继续。";
      return;
    }
    const response = await fetch("/link/_api/session", { credentials: "same-origin" });
    const { csrf } = await response.json() as { csrf: string };
    const authorization = await fetch(window.location.pathname + window.location.search, {
      method: "POST",
      credentials: "same-origin",
      headers: { Authorization: "Bearer " + token, "X-CSRF-Token": csrf },
    });
    const result = await authorization.json() as { redirect?: string; error?: string };
    if (!authorization.ok || !result.redirect) {
      statusText.textContent = result.error || "验证未成功，请重试。";
      return;
    }
    const next = new URL(result.redirect, location.origin);
    if (next.origin !== location.origin || next.pathname !== "/link/_api/oauth/callback") {
      throw new Error("OAuth callback does not match HostPages");
    }
    location.assign(next.href);
  } catch {
    statusText.textContent = "暂时无法验证身份，请刷新后重试。";
  } finally {
    continueButton.disabled = false;
  }
});
