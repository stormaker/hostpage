/** 对外页面（分享页、网站密码页）的中英双语。默认跟随浏览器语言，用户切换后记住选择。 */

export type Lang = "zh" | "en";
export type Messages = Record<string, { zh: string; en: string }>;

const STORAGE_KEY = "hostpages-lang";
const listeners = new Set<(lang: Lang) => void>();

function detect(): Lang {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "zh" || stored === "en") return stored;
  } catch {
    // 隐私模式等情况下 localStorage 不可用，按浏览器语言处理。
  }
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
  return preferred.some((value) => value?.toLowerCase().startsWith("zh")) ? "zh" : "en";
}

let current: Lang = detect();

function apply(lang: Lang): void {
  document.documentElement.lang = lang === "zh" ? "zh-Hans" : "en";
}
apply(current);

export function lang(): Lang {
  return current;
}

export function setLang(next: Lang): void {
  if (next === current) return;
  current = next;
  apply(next);
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 忽略：仅本次页面生效。
  }
  for (const listener of listeners) listener(next);
}

export function onLangChange(listener: (lang: Lang) => void): void {
  listeners.add(listener);
}

/** 生成翻译函数；{name} 形式的占位符按 params 替换（不做 HTML 转义，调用方负责）。 */
export function translator<M extends Messages>(messages: M) {
  return (key: keyof M & string, params: Record<string, string | number> = {}): string =>
    messages[key]![current].replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ""));
}

const common = translator({
  switchTo: { zh: "Switch to English", en: "切换到中文" },
  target: { zh: "EN", en: "中文" },
  requestFailed: { zh: "请求失败（{status}）", en: "Request failed ({status})" },
  network: { zh: "网络连接失败，请检查网络后重试。", en: "Network error. Please check your connection and try again." },
  share_not_found: { zh: "分享不存在或已取消。", en: "This share does not exist or is no longer available." },
  site_not_found: { zh: "网页不存在或已下线。", en: "This page does not exist or is no longer available." },
  password_required: { zh: "请先输入访问密码。", en: "Please enter the password first." },
  password_incorrect: { zh: "访问密码不正确。", en: "Incorrect password." },
  too_many_attempts: { zh: "密码错误次数过多，请 10 分钟后再试。", en: "Too many incorrect attempts. Please try again in 10 minutes." },
  file_not_found: { zh: "文件不存在。", en: "File not found." },
});

const ERROR_CODES = new Set(["share_not_found", "site_not_found", "password_required", "password_incorrect",
  "too_many_attempts", "file_not_found"]);

/** 接口错误：保存错误代码，显示时按当前语言翻译。 */
export class ApiFailure extends Error {
  readonly code: string | undefined;
  readonly status: number;
  constructor(status: number, code?: string, message?: string) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.code = code;
  }

  localized(): string {
    if (this.code && ERROR_CODES.has(this.code)) return common(this.code as "file_not_found");
    if (this.status === 0) return common("network");
    return common("requestFailed", { status: this.status });
  }
}

export function errorText(failure: unknown): string {
  return failure instanceof ApiFailure ? failure.localized() : common("network");
}

/** 请求头：告诉服务端用哪种语言返回提示。 */
export const LANG_HEADER = "X-HostPages-Lang";

export async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    const headers = new Headers(init.headers);
    headers.set(LANG_HEADER, current);
    response = await fetch(url, { credentials: "same-origin", ...init, headers });
  } catch {
    throw new ApiFailure(0);
  }
  const data = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (!response.ok) throw new ApiFailure(response.status, data?.code, data?.error);
  return data as T;
}

const GLOBE = '<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" '
  + 'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/>'
  + '<path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>';

/** 把按钮渲染为语言切换图标（显示目标语言），点击即切换。 */
export function mountLangToggle(button: HTMLButtonElement): void {
  const paint = () => {
    button.innerHTML = GLOBE + '<span class="lang-label">' + common("target") + "</span>";
    button.setAttribute("aria-label", common("switchTo"));
    button.title = common("switchTo");
  };
  button.addEventListener("click", () => setLang(current === "zh" ? "en" : "zh"));
  onLangChange(paint);
  paint();
  button.hidden = false;
}

/** 管理台等整页重绘的界面使用：返回切换按钮 HTML，点击由 bindLangToggles 统一处理。 */
export function langToggleHtml(extraClass = ""): string {
  return '<button type="button" class="lang-toggle ' + extraClass + '" data-lang-toggle aria-label="' + common("switchTo")
    + '" title="' + common("switchTo") + '">' + GLOBE + '<span class="lang-label">' + common("target") + "</span></button>";
}

let delegated = false;
export function bindLangToggles(): void {
  if (delegated) return;
  delegated = true;
  document.addEventListener("click", (event) => {
    if ((event.target as Element | null)?.closest?.("[data-lang-toggle]")) setLang(current === "zh" ? "en" : "zh");
  });
}
