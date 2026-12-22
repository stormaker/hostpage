# HostPages 项目启动

2026-12-10 · V0.1 设计评审稿

HostPages 是面向授权发布者的静态网页托管和网盘服务。管理员配置用户和权限，发布者上传单个 HTML 或一个静态项目文件夹，访客通过 HTTPS 地址或二维码打开已发布站点。

| 文档 | 内容 |
| --- | --- |
| [Phase 1 产品设计](dashboard/phase1.md) | 需求来源、角色权限、发布流程和业务验收 |
| [业务不变量](specs/invariants.md) | 发布、权限、地址及二维码的业务规则 |
| [Phase 2 架构评审](dashboard/phase2.md) | 部署拓扑、接口、页面交互、并发和故障恢复 |
| [数据模型](specs/er-model.md) | 数据表、索引、外键及状态约束 |
| [验证计划](specs/verification-plan.md) | 不变量到硬约束、验证层和验收证据的映射 |

本轮交付设计稿。Phase 1 的产品默认值和 Phase 2 的工程选型均供评审，当前阶段门禁未通过，Sprint 范围与排期依赖评审结论和环境核查。

需求以用户给出的三项功能为准，技术背景见[原网页 Markdown](../kcb8z0-原文提取.md)。

## 实施记录

2026-12-10 已按用户确认的同域路径和 MES 会话接入发布。现行路径、OAuth2 流程和上传约束见[实施说明](../hostpages/README.md)，部署及验收证据见[生产发布记录](reports/hostpages-deployment.md)。

2026-12-22 服务改用 TypeScript（Node.js 24、Hono、node:sqlite），并新增网盘模式（上传非可执行文件和文件夹，可设访问密码和分享链接）。生产环境的 Python 版本已删除，旧代码归档在 [archive](../archive/hostpages-python-20261222.tar.gz)。
