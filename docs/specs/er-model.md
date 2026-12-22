# HostPages · 持久化模型

## 实体与关系

| 表 | 关键字段与约束 |
| --- | --- |
| users | id 主键，normalized_login 唯一，role 限 admin/publisher，state 限 invited/active/disabled，can_publish 布尔 |
| invitations | id 主键，user_id 外键，token_hash 唯一，expires_at、used_at。消费时以未过期、未使用为条件原子更新 |
| sessions | token_hash 主键，user_id 外键，expires_at、revoked_at |
| sites | id 主键，owner_id 外键，slug 唯一，name，state 限 draft/live/offline/suspended，epoch 非负，active_release_id 可空。组合外键 (id, active_release_id) 指向本网站的完整版本 |
| verified_releases | (site_id, id) 联合主键，site_id 外键，artifact_key 唯一，manifest_hash，bytes，file_count，created_at。内容验证和持久化后才登记 |
| publish_jobs | id 主键，site_id、actor_id 外键，expected_epoch，state，lease_until，lease_token 非负，idempotency_key，content_hash，reserved_bytes，error_code。UNIQUE(actor_id, idempotency_key)。活动状态 receiving/queued/processing 以 site_id 建部分唯一索引 |
| storage_reservations | id 主键，job_id 外键，lease_token 可空，kind 限接收或候选，bytes 非负，path_key 唯一，state 限 held/cleanup。一次任务的接收文件或每个独立候选目录均有对应额度记录 |
| storage_budget | 单行预算账本，used_bytes、reserved_bytes、limit_bytes 非负，CHECK(used_bytes + reserved_bytes <= limit_bytes) |
| audit_events | id 主键，actor_id，target_kind，target_id，action，created_at，结果和原因。仅由服务端追加 |

一个用户拥有多个站点。一个站点拥有多个任务和版本，同时最多有一个在途任务及一个公开版本。live 必须有活动版本，draft 无活动版本。offline/suspended 可保留上一活动版本用于恢复。

## L1 约束和服务端守卫

| 对应规则 | 数据层约束 |
| --- | --- |
| INV-01 | 规范化 slug 的 UNIQUE 与格式 CHECK。阻止修改已有 slug 或物理删除站点记录，地址不会被重新分配 |
| INV-02 | 审计写入与账户变更同事务。权限更新或停用后取消在途任务。数据库触发器阻止移除最后一位启用管理员。活动版本指针切换的触发器校验站点所有者、当前授权、处理中的任务及对应世代，后台的写操作另外校验请求角色及资源归属 |
| INV-03 | 活动版本组合外键与 live 非空约束。任务幂等唯一键和活动任务部分唯一索引。上线事务以当前租约令牌、任务状态和世代为条件比较后更新 |
| INV-04 | 状态转换触发器禁止 suspended 直接切到 live。离开 suspended 只能转 offline，且变更状态时世代递增。解除与上线分别校验操作者 |
| INV-06 | 版本 bytes 和 file_count 都受 CHECK 限制，全局预算受单行 CHECK 限制。预算上限同时覆盖候选文件与已保存文件。接收前保留空间、删除确认后释放，和任务状态同事务记录，恢复时对账 |

上线事务先插入通过校验的版本记录，然后更新站点与任务。在权限触发器需要将版本和任务绑定时，版本记录包含发布任务 ID，组合外键确保任务同站点。重新上线已有版本只变更状态和世代，同样复查当前授权。

## 查询及索引

- 我的站点以 (owner_id, updated_at DESC, id) 分页。全站管理以 (state, updated_at DESC, id) 支持状态筛选。列表查询按需联结所有者和当前活动版本，使用活动任务的部分唯一索引联结任务状态，避免逐站查询。
- 路由以 slug 唯一索引查询，再按组合主键定位版本。公开请求不扫描上传记录。
- 工作进程按 (state, lease_until, id) 查排队和租约到期任务。站点任务历史按 (site_id, created_at DESC, id) 分页。
- 用户查找使用唯一登录索引。会话和邀请以 token_hash 直接定位。审计使用 (target_kind, target_id, created_at DESC, id)。
