# 敲定常驻服务装配、咪咕限流重试与并发运行规格

Type: grilling
Status: resolved
Assignee: wayfinder-agent
Blocked by: 06, 07

## 问题（Question）

前置业务策略已全部闭环（[敲定汽水推荐源选型与端-云接入采集策略](./05-grilling-qishui-recommendation-source.md)、[敲定核心歌名归一化与咪咕曲库匹配算法](./06-grilling-catalog-matching-rules.md)、[敲定咪咕凭据持久化保活、接入鉴权与告警通知方案](./07-grilling-auth-lifecycle-and-alerting.md)）。本工单敲定远程 Linux 24×7 常驻服务在工程落地前的最后一组运行时与部署规格：

1. **项目装配与 `../miguMusic-api-enhanced` 集成方式**：TypeScript/ESM（Node `v22+` / `pnpm`）仓库如何稳妥引入本地 `../miguMusic-api-enhanced`（如 `file:../miguMusic-api-enhanced` 或路径封装，处理 `dist/` 构建前置依赖与类型修正），以及 HTTP 框架选型（Node 原生 `http` 还是轻量框架如 Hono/Fastify）。
2. **后台异步队列、咪咕请求节流与重试退避**：单次 `POST /api/v1/ingest/tracks` 返回 `202` 后，后台异步批次的曲目匹配（`searchSong` + `checkCanListen`）并发度、单首间隔/限流退避策略、单次 `addSongToMyList` 批量写入分片大小，以及连续收到多次上报时的内存排队/合并策略。
3. **部署形态、日志与优雅退出**：目标运行形态偏好（`systemd` 还是 Docker 容器，或两者配置模板均提供）、日志输出格式（JSON/纯文本至 stdout）以及收到 `SIGTERM`/`SIGINT` 时的优雅停机行为（等待在途 `ckfetch` 落盘完成再退出）。

## 结论（Answer）

经两轮交互确认，正式锁定常驻服务工程装配、咪咕限流重试、队列并发语义、部署形态与优雅停机规格：

### 1. 项目装配、依赖集成与构建入口
- **本地 SDK 集成**：在 `package.json` 中以 `"migu-api-enhanced": "file:../miguMusic-api-enhanced"` 引入本地 ESM 包（Node `v22+` / `pnpm`），并在启动与依赖检查脚本（`check:deps`）中校验 `../miguMusic-api-enhanced/dist/` 已构建。
- **薄适配层封装**：所有咪咕 SDK 调用统一收敛在 `src/migu/client.ts` 中，集中承载 `pacmtoken` 内存串行互斥锁、非空 `newPacmToken` 立即原子落盘，以及修正实测发现的响应结构/类型差异（如 `getUserMyList` 顶层 `list`、`addSongToMyList` 字符串 `successNum`）。
- **构建与运行入口**：使用 `tsc` 将 TypeScript（ESM）编译至 `dist/`，生产常驻服务直接运行 `node dist/index.js`（开发态可用 `tsx`）；本地人工恢复 CLI 入口为 `node dist/cli.js auth set-token | login-sms`（支持 `pnpm cli ...`）。

### 2. HTTP 服务与基础请求护栏
- **零框架 HTTP 监听**：直接使用 Node.js 原生 `node:http` 承载 3 个轻量 JSON 端点（`POST /api/v1/ingest/tracks`、`POST /api/v1/admin/migu-token`、`GET /healthz`），搭配 `zod` 校验请求载荷与环境变量配置。
- **请求体与上游超时保护**：HTTP 服务设单次请求体上限 **1 MB**（超限返回 `413 Payload Too Large`）；所有对咪咕上游的 HTTP 调用统一设单次请求超时 **15 秒**。
- **启动凭据容错**：服务启动时若 `credentials.json` 不存在、主文件与 `.bak` 均损坏，或首次 `queryUserInfo` 验活即判定失效，**不崩溃退出**（避免触发 `systemd` 重启风暴），而是保持 HTTP 监听存活并直接进入 `miguAuth: "expired"` 挂起态，等待通过 `POST /api/v1/admin/migu-token` 或 CLI 热注入凭据后自动恢复。

### 3. 后台曲库匹配、节流重试与入单队列语义
- **曲库匹配并发与节流**：后台批次对**源曲目**采用**严格串行（并发度 = 1）**逐首执行 `searchSong(核心歌名, 1)` + `checkCanListen(contentIds)`，每首处理完成后固定休眠 **400ms（±100ms 随机抖动）**。单首遇网络超时、HTTP 5xx 或 429 时指数退避重试 **2 次**（间隔 1s、3s），仍失败则记录 `WARN` 日志并跳过该首，不中断整批其余曲目。
- **批量入单分片**：整批匹配收集并批内去重 18 位 `contentId` 后，按每片 **20 首**分片调用 `addSongToMyList`（片间间隔 **500ms**），共用 `pacmtoken` 内存串行锁。单片遇瞬时网络/5xx 错误重试 **2 次**（间隔 2s、5s）；若上游明确返回未登录/失效业务码，立即中止剩余分片并转入 `miguAuth: "expired"` 挂起态。
- **连续上报排队（1 在途 + 1 最新待跑槽位）**：由于 Windows 采集侧每次上报全量本地缓存快照，后台最多维持 **1 个在途批次 + 1 个最新待跑槽位**；在途期间收到新上报时直接覆盖旧待跑槽位并同样返回 `202 Accepted`。
- **防空转哈希更新时机**：收到上报时同时比对「上次**正常完成**的批次哈希」与「当前在途/待跑批次哈希」，命中则返回 `202`（`skippedDuplicateBatch: true`）；仅当批次正常跑完（未因凭据失效中止）才更新「上次完成哈希」。若因 `migu_auth_expired` 中途中止，则不更新该哈希并清空待跑槽位，确保凭据恢复后下次推送同一快照能完整补跑。

### 4. 部署形态、结构化日志与优雅停机
- **主部署形态**：以 Linux **`systemd` 常驻服务**为主运行形态（`Restart=on-failure`），直接复用宿主机 Node `v22+`、本地 `../miguMusic-api-enhanced` 与 `~/.config/qishui-migu-sync/credentials.json`，在最终 Spec 中提供完整 `systemd` unit 模板与安装指引（暂不引入 Docker 跨目录打包复杂度）。
- **结构化日志**：默认向 `stdout`/`stderr` 输出**单行 JSON 结构化日志**（含 `ts`、`level`、`event`、`batchId`、`durationMs` 等字段），支持 `LOG_FORMAT=pretty` 切换人类可读调试格式；严格脱敏，永不输出 `pacmtoken` 与 `INGEST_TOKEN` 明文。
- **优雅停机（`SIGTERM` / `SIGINT`）**：收到停机信号后立即关闭 HTTP 监听、停止 30 分钟保活定时器、不再拉起待跑槽位的新批次；若当前存在在途 `ckfetch` 调用或 `credentials.json` 原子落盘，则**等待其完成再退出**（最长宽限 **15 秒**，超时记录 `WARN` 并强制退出），确保不丢失刚轮换出的 `newPacmToken`。
