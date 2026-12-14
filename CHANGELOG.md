# 更新日志 · Changelog

> 规则：**版本跟着推送走**——大约每周推一次，每次推送发一个新版本（主版本/次版本按改动幅度加，补丁级修 bug 加 patch）。
> 每次推送必须同时更新本文件的中英两段，公开仓的版本要**先脱敏再同步**。
> Cadence: roughly one push per week; the version is bumped **with** the push. Both the Chinese and English sections below are updated together, and the public mirror is desensitized before syncing.

## v0.7.1 — 2026-12-14（CI 热修）

### 中文
- 修 CI 在 Ubuntu 上必挂的两个原因（与本机 Windows 无关）：
  - 备份轮转测试用了 `+08:00` 绝对时刻判断「周一/1 号」，UTC 机器上会错日 → 改成按本地时间构造，任何时区都通过；
  - `doc-numbers-check` 的文档数字过期（README / 评审指南 写 250 个用例、49 个测试文件）→ 更新为 341 / 63。
- 本机补跑 `TZ=UTC` 验证：341/341 通过；`doc-numbers-check` 通过。

### English
- Fixed the two reasons GitHub Actions failed on Ubuntu (unrelated to the Windows dev box):
  - the backup-rotation test used `+08:00` absolute instants to test “Monday / 1st of month”, which lands on the previous day under UTC → now constructs local-time dates and passes in any timezone;
  - `doc-numbers-check` stale counts (README / 评审指南 said 250 tests, 49 test files) → updated to 341 / 63.
- Verified locally with `TZ=UTC`: 341/341 pass; `doc-numbers-check` passes.
## v0.7.0 — 2026-12-14

### 中文

**自动验收与工人恢复**
- 自动验收不再把「验收模型输出无法解析」算成工人不通过：解析器容忍代码块/前后解释/嵌套 JSON，失败重试 1 次，预算 400→1600。
- 验收器不可用时：任务留在 `submitted`，写 `review.unavailable` 事件并置 `needs_human`，不自动通过、也不打回工人。
- 新增「人工认领」通道：`blocked`/`failed` 的任务可由主人侧直接置 `done`（写 `item.recovered` 留痕），用于内核自身故障兜底。

**工人会话可见性**
- 派单建/恢复工人会话后自动 `pin` 到工作区置顶集合（`pinWorkerSessions` 默认开、可关），解决空闲工人从侧栏「未分组」消失的问题。

**账本与调度（按周报分派的 P0 修复）**
- 花费账本：`cost_usage` 从覆盖写改为**累加**，预算闸门读到的数字不再只剩最后一次扫描的增量。
- 去重：`blocked` 不再算「在办」，僵尸单不再吞新单；新增 `msg_id` 幂等键（工具与 HTTP 均支持，重复消息返回 `reused`）。
- 进度判定：有工具调用在飞（开始未返回）就不算死；慢模型（qwen/glm/kimi 等）阈值放宽 ×2；判死事件 payload 记 `lastInFlightTool` / `inFlight`。
- 提示词边界：任务原文、附件、记忆等内容中的 `【…】` 段标记被转义，无法伪造系统段（如 `【完成要求】`、`【工作区】`）。

**面板与守卫**
- `/panel` 与 `secretary_status` 改为**先过滤终态再截断**，不再出现活动任务被历史终态挤出。
- 面板黑板支持直接发 note（`POST /secretary/v1/board`）。
- 守卫命令匹配：修 `crontab` 相关假阳/假阴（只读 `crontab -l` 不再被拦、真正写入会拦）。
- 审批：删除审批键从 `bash/pwsh` 改为 `file.delete`（批准后重试真正生效，once 级用掉即收回）；工人会话不能审批工具申请。

**测试与运维**
- 新增装配层集成测试（首次在进程内拉起 `apply()` 跑通主链路）、P0 回归用例、scheduler 冒烟；单测 306 → 341。
- 新增本地测试环境（VirtualBox + Debian 13 + XFCE，Node 24 + DSH），带本地可视化入口；架构图更新到 v0.6。
- 兼容 DSH 0.3.0-rc.1 / rc.2；实测报告与升级注意项写入文档（0.3 起 API 需要 cookie 鉴权，`?token=` 直连会 401）。

**已知问题**
- 工人会话不会被自动挂到对应工作区分组（`attachSession` 官方只覆盖 GUI/导入/定时任务）；现用 `pin` 缓解，修复排入后续版本。

### English

**Auto review & recovery**
- Auto review no longer blames the worker when the judge output cannot be parsed: the parser tolerates code fences, prose around JSON and nested JSON; one retry; token budget 400 → 1600.
- When the judge is unavailable the task stays `submitted`, records `review.unavailable` and sets `needs_human` — no auto-pass and no bounce-back.
- Owner-side recovery: `blocked`/`failed` tasks can be moved to `done` with an `item.recovered` event.

**Worker session visibility**
- Worker sessions are pinned to the workspace pin set after dispatch/resume (`pinWorkerSessions`, default on, configurable), fixing idle workers disappearing from the sidebar.

**Ledger & scheduling (P0 fixes from the weekly review)**
- Cost ledger now **accumulates** instead of overwriting (`cost_usage`), so the budget gate reads the real figure.
- Dedupe: `blocked` is no longer treated as in-flight, so stale blocked tasks stop swallowing new ones; `msg_id` idempotency for both the tool and HTTP entry (duplicates return `reused`).
- Progress detection: an in-flight tool call (started, not returned) is never judged dead; slow models (qwen/glm/kimi…) get a ×2 threshold; dead-task events carry `lastInFlightTool` / `inFlight`.
- Prompt boundaries: `【…】` section markers inside task text, attachments and memories are escaped, so they cannot forge system sections (e.g. `【完成要求】`).

**Panel & guard**
- `/panel` and `secretary_status` filter terminal states before limiting — active tasks are no longer crowded out by history.
- Panel board can post notes directly (`POST /secretary/v1/board`).
- Guard fixes for `crontab` false positives/negatives.
- Approval: the delete approval key is now `file.delete` (once-level grants are consumed after use); worker sessions cannot approve tool requests.

**Tests & operations**
- Assembly-level integration tests (booting `apply()` in-process), P0 regression tests, scheduler smoke tests; unit tests 306 → 341.
- Added a local test VM (VirtualBox + Debian 13 + XFCE, Node 24 + DSH) with a local visual entry; architecture diagram updated to v0.6.
- Compatible with DSH 0.3.0-rc.1 / rc.2 (compatibility report in docs; API calls from 0.3 need cookie auth, `?token=` returns 401).

**Known issue**
- Worker sessions are still not auto-attached to the matching workspace group (`attachSession` only covers GUI/import/schedules); mitigated by pinning, fix deferred.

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
