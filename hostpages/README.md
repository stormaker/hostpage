# HostPages

HostPages 独立运行在壹禾MES 服务器上，提供静态网页托管和网盘两项功能。管理入口为 https://mes.yhrepeat.com/link/。系统用 TypeScript 编写，运行于 Node.js 24，基于 Hono 和内置的 node:sqlite。数据库与文件存放在 /var/lib/hostpages，归 hostpages 服务账号所有。

## 登录与授权

打开管理入口，点击「使用壹禾MES 登录」。登录确认页会验证当前浏览器已有的 MES 会话。如果还没登录，点击「打开壹禾MES 登录」，在 MES 页面登录后回到确认页继续。用户身份由壹禾MES 校验，账号启停、角色和发布权限由 HostPages 自己管理。

首个通过验证的有效 MES 管理员会自动成为 HostPages 管理员。之后由管理员在「用户管理 → 新建用户」中，按姓名或工号选择仍在启用的壹禾MES 账号，并分配角色和发布权限；已授权的账号在列表中编辑。「发布权限」同时控制网站发布和网盘上传。HostPages 的本地会话最长一小时；MES 登录令牌只用于验证当次身份，不写入 HostPages 数据库。停用账号后，该账号的会话立即失效。

OAuth2 适配器使用一个固定注册的 HostPages 客户端。授权码和访问令牌都是短时随机值，授权码一次性消费；交换时校验 state、精确回调地址和 S256 PKCE，并以机密客户端身份完成。MES 登录接口由既有系统提供。[OAuth2 安全最佳实践](https://www.rfc-editor.org/rfc/rfc9700.html)

## 网站托管

- 可上传单个 HTML，或已构建好、根目录含 index.html 的静态文件夹。文件夹内建议使用站点相对路径引用资源；Vite 构建可将 base 配置为 ./。上传文件夹时，隐藏文件（如 macOS 自动生成的 .DS_Store、.git 目录）和网站不支持的文件类型会被自动跳过，发布后提示跳过的数量。
- 也可以上传 zip 或 rar 压缩包，服务端解压为网站目录（创建网站和更新内容都支持）：
  - index.html 可以在压缩包根目录，也可以在一层或多层文件夹里（如 dist/index.html），以最浅的 index.html 所在文件夹为网站根目录，前提是所有保留的文件都在这个文件夹内。
  - 自动跳过目录项、符号链接、隐藏文件（含 __MACOSX、.DS_Store）和网站不支持的文件类型，发布后提示跳过的数量。
  - 拒绝路径穿越（../）、绝对路径、加密或分卷压缩包、无法识别的格式（按文件头判断，不看扩展名）。
  - 压缩包本身和解压后的内容各不超过 100 MiB、2000 个文件；按实际解出的字节计数，可防压缩炸弹。
  - zip 中未标记 UTF-8 的文件名，若不是合法 UTF-8 则按 GBK 解码（Windows 中文环境压缩的包）。
  - zip 由 yauzl 解析；rar 由 node-unrar-js（官方 unrar 编译的 WebAssembly）解析，构建时 unrar.wasm 随 server.mjs 一起部署。
- 新建站点时自动生成区分大小写的 8 位标识，由大小写字母、数字和 URL 免转义符号（-、_、~）组成，发布前可以换一个。显示名称和内容版本可以修改，slug 以及已有的链接和二维码保持不变。
- 已发布站点通过 /link/{slug}/ 访问，不带尾斜杠的地址会跳转到规范地址。可以为站点设置访问密码（创建时或在详情页设置）：
  - 未设密码：任何人持有链接即可直接打开，无需登录。
  - 设了密码：访客先看到密码页，输对后在本浏览器会话中可以访问；修改密码后需要重新输入。错误次数按 IP 每 10 分钟限 10 次，按单个站点限 100 次。
  - 站点所有者和管理员登录后免密。密码的保存方式与网盘相同（scrypt 哈希加 AES-256-GCM 加密副本），所有者和管理员可在管理台查看和「复制链接和密码」。
  - 已下线或被管理员下架的站点对所有人返回 404。
- 发布成功后可复制链接、下载二维码 PNG、更新内容和下线。更新失败时保留当前线上版本。
- 上传的页面在独立的浏览器沙箱中执行，可以加载自己站点目录下的 CSS、图片和脚本，适合自包含的静态包。依赖外部 CDN、跨站请求、Service Worker 或服务器运行时的应用需要调整打包方式。沙箱会阻止上传的页面访问同域的后台和其他站点接口。[CSP sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox)

### 网站文件管理

网站详情页的「文件」区可以直接调整站点内容，不必重新上传整个站点：

- 查看文件列表、按路径搜索、下载单个文件。
- 上传文件到指定文件夹（可新建文件夹，同名文件会被覆盖）。
- 在线编辑或新建文本文件（.html、.css、.js、.json、.txt、.svg 等，UTF-8，最大 900 KiB）。
- 重命名或移动、删除文件。首页 index.html 不能删除；移走首页会导致校验失败，修改会被拒绝。
- 每次修改都复制当前版本生成新版本，校验通过（根目录有非空 index.html、文件数和大小不超限）后在事务中切换上线，地址和访问密码不变；失败时线上内容不变。
- 权限：管理员可以管理任何站点的文件，包括已被下架的站点；所有者需要有发布权限，站点被管理员下架后不能修改，但仍可查看。

## 网盘

- 可上传单个文件或整个文件夹（保留目录结构），每次最多 100 MiB、2000 个文件。网站和网盘共用 HOSTPAGES_STORAGE_BYTES 存储配额，默认 2 GiB。
- 不接收可执行文件：按扩展名拦截程序、脚本、安装包和快捷方式（如 .exe .msi .sh .ps1 .js .py .jar .apk .dmg .deb .lnk），同时检查文件头（PE、ELF、Mach-O 和 `#!` 脚本）。规则见 src/shared/rules.ts，前后端共用。
- 分享链接为 /link/_share/{12 位随机码}，可以随时开启或关闭，链接本身不变。开启分享后，持有链接的人无需登录 MES 即可查看和下载；所有者和管理员免密。
- 访问密码可选，4–64 位。访客输入的密码只与 scrypt 哈希比对。另存一份 AES-256-GCM 加密副本（密钥由 session.key 派生），仅供所有者和管理员在管理台查看和「复制链接和密码」。2026-12-22 之前设置的密码只有哈希，需要重新设置一次才能查看。修改或取消密码后，之前验证过的访客需要重新输入。密码错误次数按 IP 限制为每 10 分钟 10 次，按单个分享限制为 100 次。
- 网盘列表中可分享的条目直接提供「打开分享页」和「复制链接和密码」（网站列表同样提供「打开」和「复制链接和密码」）。
- 文件夹支持逐个下载和打包下载（ZIP）。下载一律以附件形式返回 application/octet-stream，浏览器不会直接渲染或执行。
- 管理员可以下架或删除任意网盘内容。下架后分享立即失效，所有者无法修改或删除。

## 文件安全扫描

所有上传（网站发布、网站文件管理、网盘）在切换上线前都要经过 src/server/scanner.ts 的内置规则扫描。规则按文件内容判断，不只看扩展名：

| 规则 | 网站 | 网盘 |
| --- | --- | --- |
| EICAR 病毒测试文件 | 拦截 | 拦截 |
| 可执行程序文件头（PE、ELF、Mach-O、Java class），不论扩展名 | 拦截 | 拦截 |
| 文件名含方向控制字符（U+202E 等，可把 .exe 伪装成 .txt） | 拦截 | 拦截 |
| `#!` 脚本 | — | 拦截 |
| Office 宏（OOXML 的 vbaProject.bin；OLE 文档的 VBA 工程） | — | 拦截 |
| PDF 含 /JavaScript、/JS、/Launch、/EmbeddedFile、/RichMedia（含 #xx 转义和 FlateDecode 压缩流） | — | 拦截 |
| 压缩包（zip、rar、tar、tar.gz，嵌套一层）内含可执行文件或脚本、加密压缩包；无法检查的 7z、cab 等 | — | 拦截 |
| 光盘和磁盘镜像（iso、img、vhd、vhdx、vmdk、dmg） | — | 拦截 |
| HTML、SVG 中的脚本、事件处理器、javascript: 链接、iframe、自动跳转 | 允许（在沙箱中运行） | 拦截 |

- 被拦截时整次上传不生效，提示具体文件和原因；同时写入审计日志（action 为 `scan_blocked:<site|drive>:<原因>`）和服务日志。
- 内置规则识别高风险类型，不识别具体病毒特征。需要病毒特征库时可在服务器上安装 ClamAV（clamav-daemon），然后在 /etc/hostpages/hostpages.env 中设置 `HOSTPAGES_CLAMD_SOCKET=/run/clamav/clamd.ctl`（或 `HOSTPAGES_CLAMD_HOST` 和 `HOSTPAGES_CLAMD_PORT`），重启服务即可。每个文件会再经 clamd 扫描；clamd 不可用时上传返回 503（失败即关闭）。ClamAV 常驻内存约 1～1.5 GB，目前未安装。
- 扫描现有数据（只读，只输出报告，有发现时退出码为 1）：`ssh yihe-mes node /opt/hostpages/current/scan.mjs /var/lib/hostpages`

## 中英双语

管理台、MES 登录确认页、网盘分享页和网站访问密码页都支持中文和英文。切换按钮是地球图标：管理台在侧边栏底部，其余页面在右上角。

- 默认跟随浏览器语言（中文浏览器显示中文，其余显示英文）。手动切换后，选择保存在浏览器 localStorage 的 hostpages-lang 中，所有页面共用。
- 前端每次请求都带 X-HostPages-Lang 头，服务端按它返回中文或英文的错误提示（对照表在 src/server/messages.ts）。对外接口的错误还附带 code 字段，供分享页和密码页使用。
- 新增服务端提示时，要在 messages.ts 里补上英文；测试会检查所有固定提示都有英文版。
- 前端文案：管理台在 src/client/consoleMessages.ts，对外页面在 share.ts、siteLock.ts 和 oauth.ts。
- 文件名、网站名称、用户名和网页内容按原样显示，不翻译。在编辑表单里切换语言时，表单会重新加载，已填写的内容需要重新填写。

## 运行约束

- 由单个 Node 进程处理请求（hostpages.service，监听 127.0.0.1:18746）。上传以流式写盘，不会整体读入内存。
- 版本提交先同步写盘、再在数据库事务中切换。服务重启时中断的上传需要重新提交。发布和网盘上传共用一把进程内锁，并发上传时返回 409，由客户端重试。
- 部署、回滚和运维命令见 [部署手册](ops/README.md)。

## 目录

    src/server/   Hono 服务端（app.ts 负责装配，sites、drive、users、oauth 等模块分别实现各项功能）
    src/client/   管理台、OAuth 确认页和分享页的前端代码
    src/shared/   前后端共用规则
    static/       HTML 和 CSS
    test/         node:test 测试
    ops/          systemd、nginx 和发布脚本

## 本地验证

    npm install
    npm run check        # tsc 类型检查 + 构建 + 测试
    npm run build        # 生成 dist/server.mjs（单文件，含全部依赖）和 dist/static

测试会替换 MES 身份查询和用户目录，覆盖 OAuth2 回调、PKCE、授权码重放拒绝、用户权限、站点公开访问与访问密码、文件夹发布、二维码，以及网盘的密码、限流、可执行文件拦截、分享开关、管理员下架和 ZIP 下载。

本地运行：`cd dist && HOSTPAGES_DATA=/tmp/hp HOSTPAGES_ORIGIN=http://localhost:18746 node server.mjs`。会话 Cookie 带 Secure 属性，本地只能通过 localhost 访问。

## 历史

2026-12-22 由 Python（Flask + gunicorn）迁移到 TypeScript，数据库表和接口保持兼容。旧代码归档在 ../archive/hostpages-python-20261222.tar.gz。生产环境中的 Python 版本已全部删除，不能回滚到 Python 版。
