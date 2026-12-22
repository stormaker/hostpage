# HostPages 部署手册

部署目标为已有 SSH 配置的 yihe-mes（Ubuntu，/usr/bin/node 版本 ≥ 24）。在项目目录执行：

    ./ops/deploy.sh deploy yihe-mes

脚本流程：

1. 在本地运行 `npm run check`（类型检查、构建、测试），任一步失败即中止。
2. 上传 dist/server.mjs、dist/static 和 ops 文件。服务器上无需 npm install 或编译。
3. 在服务器上发布到 /opt/hostpages/releases/{版本}，切换 current，重启 hostpages.service（监听 127.0.0.1:18746）。
4. 健康检查通过后加载 nginx。

部署和回滚脚本只依赖 bash、node 和 nginx，不需要 Python。业务数据由 hostpages 服务账号写入 /var/lib/hostpages。确需环境变量时，写入服务器的 /etc/hostpages/hostpages.env，权限设为 0600。仓库、部署包和发布日志中都不保存 MES 密码或令牌。

网关只需加两条匹配（/link 和 /link/），见 location.conf。OAuth 回调所在的 HostPages 路径不记访问日志。网盘的密码限流依赖 nginx 设置的 X-Real-IP。

应用启动后，脚本会逐项检查：/link/_health；/link/；/link 应 308；未登录访问站点首页和 index.html 应 401；`/link/_api/share/AAAAAAAAAAAA` 应 404；以及 MES 桌面端、移动端和 API 的健康路由。

## 查看状态

    ssh yihe-mes systemctl status hostpages.service
    ssh yihe-mes journalctl -u hostpages.service --since -10min --no-pager
    curl -fsS https://mes.yhrepeat.com/link/_health
    curl -fsS https://mes.yhrepeat.com/api/v1/health

## 回滚

    ./ops/deploy.sh rollback yihe-mes

回滚会切换到上一个 TypeScript 版本，并恢复当时的 systemd 单元文件和网关片段。以下两种情况脚本会拒绝回滚：

- 目标是已删除的 Python 版本；
- 目标早于 20261221T084243Z-HmvLJLo5（站点尚未关闭匿名访问的版本）。

首个 TypeScript 版本 20261222T010733Z-TNYFg2sn 没有可回滚的前一版本。紧急情况下应修复后重新部署，或按下文从数据备份恢复。

站点内容和数据库保存在独立的数据目录，回滚应用时会保留。涉及不兼容的数据库变更时，先备份，再单独评估数据回滚。

## 数据备份与恢复

切换到 TypeScript 前的完整备份位于 /opt/hostpages/backups/data-20261222T010717Z-pre-typescript：

- hostpages.sqlite：用 VACUUM INTO 生成的一致快照；
- hostpages-files.tar.gz：session.key 和全部站点发布文件。

恢复时先停止 hostpages.service，再还原 /var/lib/hostpages（属主为 hostpages:hostpages），然后启动服务。

## 壹禾MES 用户目录

首次安装或迁移到新服务器时，在壹禾MES PostgreSQL 实例的 yihe_mes 库中，以数据库管理员身份执行 [mes-directory.sql](mes-directory.sql)。HostPages 使用系统账号 hostpages，通过本机 Unix socket 的 peer 验证，以只读方式访问 hostpages_directory.active_users。该视图只公开有效账号的 ID、姓名和工号，服务账号不需要 MES 用户表的访问权限。Unix socket 或数据库名变更时，可在环境文件中配置 HOSTPAGES_MES_DIRECTORY_DSN，支持 libpq 的 key=value 格式和 postgres:// URL。
