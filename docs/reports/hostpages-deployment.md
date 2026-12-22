# HostPages 生产发布记录

2026-12-10 · 壹禾MES · 版本 20261210T050952Z-oDPY8aGA

## 部署结果

- 控制台 https://mes.yhrepeat.com/link/，公网规范站点路径 /link/{slug}/，无尾斜杠时跳转至规范路径。
- hostpages.service 已启动并启用自启动，监听 127.0.0.1:18746。版本位于 /opt/hostpages，状态位于 /var/lib/hostpages。Nginx 仅加 /link 相关位置。
- 第一次 Nginx 重载后探针打到旧工作进程，收到 404，发布自动回滚。加入有界重试后重新发布成功。重新验证 Nginx 配置语法通过。

## 验证证据

| 范围 | 实际结果 |
| --- | --- |
| 生产公网 | 控制台和健康检查 200，匿名站点管理 401，未知公开站点 404，OAuth 起点 302 |
| MES 回归 | 桌面首页、移动端入口及 API 健康检查均 200 |
| 生产浏览器 | 打开控制台、进入壹禾MES 授权页，正常提示尚未登录 MES。该浏览器没有可用于验收的 MES 会话 |
| 本地测试 | 5 项通过，含代码交换、PKCE 与 replay、撤权、上传、下架、PNG 和失败保留旧内容。浏览器使用模拟 MES 身份访问实际 HostPages 服务，验证登录回调、目录上传及沙箱内脚本 |
| 待实际用户验证 | 首个真实 MES 管理员登录、生产样本发布、微信真机扫码 |

需要验证生产账号时，在已登录 MES 的浏览器打开 HostPages，首次成功验证的 MES 管理员取得 HostPages 管理员角色。代码和操作者说明见[HostPages README](../../hostpages/README.md)。

## 2026-12-22 迁移到 TypeScript 并新增网盘

版本 20261222T010733Z-TNYFg2sn。服务由 Python（Flask + gunicorn）改为 Node.js 24（Hono + node:sqlite），数据库表和接口保持兼容，同时上线网盘模式（文件和文件夹上传、可执行文件拦截、访问密码、分享链接）。

| 范围 | 实际结果 |
| --- | --- |
| 发布前备份 | /opt/hostpages/backups/data-20261222T010717Z-pre-typescript：数据库 VACUUM INTO 快照（integrity_check ok，2 个用户、33 个站点、32 个上线、33 个发布版本），以及 session.key 和全部发布文件的打包 |
| 本地测试 | 类型检查通过，17 项测试通过（原 8 项迁移，另加站点、安全头和网盘测试）。用 Python 版生成的数据库验证 TS 版可直接登录并下发原有站点。在浏览器中用模拟的 MES 身份完成网盘上传、设置密码、访客解锁和下载 |
| 生产进程 | hostpages.service 处于 active，监听 127.0.0.1:18746 的是 node 进程，发布目录仅含 server.mjs 和 static |
| 生产路由 | /link/_health、/link/、静态资源 200；/link 308；未登录访问站点与网盘接口 401；未知分享 404；OAuth 起点 302 |
| 匿名访问 | 32 个上线站点，每个检查 GET 首页、GET index.html（带 Range）和 HEAD 无尾斜杠地址，共 96 次请求，全部 401 |
| MES 回归 | /、/m/、/api/v1/health 均 200 |
| 清理 Python | 删除 7 个 Python 发布目录（含 venv）及其配置快照，以及 /var/lib/hostpages/.gunicorn。部署和回滚脚本不再调用 python3。回滚脚本拒绝回滚到 Python 版。本地 Python 代码归档为 archive/hostpages-python-20261222.tar.gz |
| 待实际用户验证 | 真实 MES 账号重新登录（会话 Cookie 已更换，所有人需重新登录一次）、真实 MES 用户目录（PostgreSQL）搜索、生产网盘上传与分享 |

现行说明见 [HostPages README](../../hostpages/README.md) 和 [部署手册](../../hostpages/ops/README.md)。

## 2026-12-22 网站改为默认公开，可设访问密码

版本 20261222T012308Z-iAIUJtv4。按业务要求，未设置访问密码的网站任何人持有链接即可打开，无需登录；设了密码的网站需要访客输入密码；所有者和管理员登录后免密。HostPages 是对外分享的应用，业务决定**取消 2026-12-21 安全评审中“仅登录访问”的限制**，回到 Phase 1 设计的凭链接公开访问。上线时 32 个已发布站点均没有密码，已全部公开访问。站点内容仍在 CSP 沙箱中运行，管理接口仍需登录。

| 范围 | 实际结果 |
| --- | --- |
| 发布前备份 | /opt/hostpages/backups/data-20261222T012304Z-pre-public-sites |
| 数据库 | sites 表新增 password_hash 和 password_secret 两列，新增 site_failures 表，启动时自动迁移 |
| 本地测试 | 19 项通过，覆盖公开访问、密码页、解锁、沙箱资源凭证、修改与取消密码、更新内容后密码保留、错误次数限制、退出登录后不再免密 |
| 浏览器 | 本地模拟 MES 身份：创建带密码的站点；列表和详情页显示密码与「复制链接和密码」；访客输错密码有提示，输对后页面打开。所有者和访客在沙箱页面中的样式表与图片均加载成功 |
| 生产 | 32 个上线站点匿名访问全部 200，响应仍带 sandbox CSP；不存在的站点 404；/link/_api/sites 未登录 401；密码页脚本 200；服务日志无错误 |

如需限制某个站点，请由所有者在详情页设置访问密码，或下线该站点。

## 2026-12-22 访问记录导出改为 Excel

版本 20261222T035404Z-kGdpee70。管理台「访问记录」的导出由 CSV 改为 Excel（.xlsx），接口由 /link/_api/access.csv 改为 /link/_api/access.xlsx，按当前筛选条件和界面语言导出，最多 5 万条。无数据库变更。

| 范围 | 实际结果 |
| --- | --- |
| 本地测试 | 38 项通过；导出测试解析 xlsx，校验行数、中英表头、日期单元格，以及以 = 开头的网站名仍为文本 |
| 兼容性 | 用 openpyxl、LibreOffice 和 Microsoft Excel 打开生成的文件：无修复提示，时间按北京时间显示，表头冻结并带筛选，以 = 开头的内容 has formula = false |
| 生产 | 未登录访问 access.xlsx 返回 401，旧的 access.csv 返回 404；服务日志无错误 |
