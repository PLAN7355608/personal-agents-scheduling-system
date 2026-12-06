# 更新日志 · Changelog

> 规则：**版本跟着推送走**——大约每周推一次，每次推送发一个新版本（主版本/次版本按改动幅度加，补丁级修 bug 加 patch）。
> 每次推送必须同时更新本文件的中英两段，公开仓的版本要**先脱敏再同步**。
> Cadence: roughly one push per week; the version is bumped **with** the push. Both the Chinese and English sections below are updated together, and the public mirror is desensitized before syncing.

## v0.6.0 — 2026-12-06

### 中文

**灾备与账本**
- 异地备份：内核每周自动触发一次（先打码、可选 AES-256-GCM），落测试环境并回读大小核对；推送类动作一律等人工确认。
- 账本保留：任务终态 7 天后明细聚合为 `item.trace.rollup`；修复了「聚合时误删 `item.metrics`」——那会让投影重建永久丢指标。
- 花费账本：按 `provider/model` 分模型记单价，并改为按会话水位线记增量（此前同一会话的每一单都按整条会话累计计费）。

**工人与验收**
- 修复：带验收清单的任务永远提交不上（工人没有任何工具能勾验收项，导致反复重试到 failed）。
- 验收改为只能由主人侧发起，工人会话不能自己判自己过。
- 人工指导（你在工人会话里直接说的话）按会话去重记录，续作产物只扫工人真正动过的目录，不再把隔壁项目文件登记成产物。

**调度与护栏**
- 去重：卡死超过 24 小时的 blocked 任务不再挡住新单；命令行与 HTTP 两个入口共用一套去重（`force` 可绕过），复用时写账本事件。
- 护栏：查询失败时改为 fail-closed（默认拒绝），查不到绑定但会话预设是工人时仍按工人处理。
- 计划任务：`cooldown` 落库、`after_task` 真正接线、一次性计划触发后置 `expired`、`maxPerDay` 达上限不再把「跳过」记成「触发」。
- outbox：抢单租约、失败退避、终态写事件；`GET /outbox` 默认只读，适配器传 `?lease=1` 才拿租约。

**产物与面板**
- 产物入库前做 `stat` + 流式 sha256，路径按任务工作区解析，文件缺失写 `file.missing`。
- 面板：token 口径改为含缓存的总量；请求/视图失败时顶部红字可关闭提示。
- 面板发帖后端补上 `POST /secretary/v1/board`。

**记忆**
- 检索：清洗语法字符、切词、短语 AND，失败退化为分词 LIKE；FTS 换 `trigram` 分词（旧库幂等重建），中文终于能搜到。
- `forget` 加 `ESCAPE`，拒绝纯通配符（此前 `forget('_')` 会清空全部记忆）。

**运维**
- 办公机部署脚本：一把梭（备份插件与库 → 换代码 → 重启 → 校验 → 失败自动回滚），保留本机配置。
- `vm-ssh` 增加握手重试（办公机网卡启动期会卡 banner exchange）。
- 新增模型小评测工具（修 bug / 安全审计 / 写简报三类任务 × 多模型），并按结论重排工人模型分工。

### English

**Disaster recovery & ledger**
- Offsite backups: the kernel triggers one weekly (scrubbed, optionally AES-256-GCM), lands it on the lab host and verifies the remote byte count; any push-like action still waits for human confirmation.
- Ledger retention: task details roll up into `item.trace.rollup` after 7 days. Fixed the rollup deleting `item.metrics`, which permanently broke projection rebuilds.
- Cost ledger: per-model prices keyed by `provider/model`, and usage is now recorded as a per-session delta (previously every task in a session was billed the whole session total).

**Workers & review**
- Fixed tasks with an acceptance checklist never being submittable (workers had no tool to tick items, so they retried until they failed).
- Review can only be initiated by the owner side; a worker session can no longer approve itself.
- Manual guidance typed directly into a worker session is recorded once per session; continuation artifacts only scan directories the worker actually touched.

**Scheduling & guardrails**
- Dedupe: a blocked task older than 24h no longer blocks new work; CLI and HTTP entries share one dedupe path (`force` bypasses it) and reuse writes a ledger event.
- Guardrails now fail closed by default; a session that resolves to the worker preset is treated as a worker even when its binding row is missing.
- Schedules: `cooldown` is persisted, `after_task` is wired, one-shot schedules become `expired`, and hitting `maxPerDay` no longer records a skip as a firing.
- Outbox: claim leases, failure backoff, events on terminal state; `GET /outbox` is read-only unless an adapter passes `?lease=1`.

**Artifacts & panel**
- Artifacts are `stat`-ed and hashed (streaming sha256) before insertion; paths resolve against the task workspace and missing files emit `file.missing`.
- Panel: token totals now include cache traffic; failed requests/views raise a dismissible red banner.
- Added the missing `POST /secretary/v1/board` backend for panel posting.

**Memory**
- Retrieval: syntax characters are stripped, queries are tokenized, phrases are AND-ed, with a tokenized LIKE fallback; the FTS table moved to `trigram` (idempotent rebuild), so Chinese finally matches.
- `forget` now uses `ESCAPE` and rejects bare wildcards (previously `forget('_')` wiped every memory).

**Operations**
- One-shot deployment script for the office machine (back up plugin and DB → swap code → restart → verify → auto rollback), preserving that machine's local config.
- `vm-ssh` retries the handshake (the office machine's NIC can stall at banner exchange during boot).
- Added a small model benchmark (bug-fix / security-audit / brief-writing tasks × several models) and re-assigned worker models based on the results.

## v0.5.0 — 2026-11-29（基线 / baseline）

- 黑板治理（保鲜期、同 key 替代、容量上限）、进度判死（心跳/事件驱动）、账本打码、每日备份 + 恢复演练。
- Board governance (TTL, same-key supersede, capacity caps), progress-based dead-task detection, write-time ledger scrubbing, daily backups with restore drills.
