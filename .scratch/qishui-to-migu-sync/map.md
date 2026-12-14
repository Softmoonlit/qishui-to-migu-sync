# 汽水→咪咕定时歌单同步路线图

Label: `wayfinder:map`

## 终点（Destination）

产出一份经过真实账号接口实测验证、零歧义的「汽水→咪咕定时歌单同步程序」实现规格说明书（Spec），使后续开发无需再做任何架构、接口或业务策略猜测即可在当前仓库直接编码落地。

## 备注（Notes）

- **领域词汇**：所有工单与讨论统一遵循根目录 [GLOSSARY.md](../../GLOSSARY.md) 的术语定义；每次会话若浮现新概念或修正边界，须同步更新词汇表。
- **必读技能**：推进任意交互类工单时须加载 `grilling` 与 `domain-modeling`；推进调研工单时须加载 `research`；涉及模块边界设计时参考 `codebase-design`。
- **工作模式**：遵循 Wayfinder 默认「规划优先（Plan, don't do）」原则——本路线图产出决策与最终 Spec，不直接交付业务代码（为支撑决策所必需的只读实测/冒烟脚本除外）。
- **已锁定的全局约束与偏好**：
  1. **技术栈与集成方式**：采用 Node.js / TypeScript（本机 Node `v22+` / `pnpm`），采用端-云分离架构（见 [ADR-0001](../../docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md)）：远程 Linux 服务端单进程内直接复用本地 `../miguMusic-api-enhanced`（SDK 模块）并暴露轻量 HTTP 上报接口，接收 Windows 本机脚本从汽水客户端本地缓存采集的**源曲目**；已彻底移除 `../qishui-api` 在线依赖。
  2. **宿主运行环境**：部署于具备本地持久磁盘的 Linux（或 Docker 容器）环境，可直接在本地持久化滚动更新的凭据与同步状态。
  3. **目标歌单语义**：固定导入到用户指定的唯一一个咪咕**目标歌单**，每次执行**增量同步**（追加新曲目并去重，保留全部历史曲目）。
  4. **曲库匹配倾向**：采取基于**核心歌名**的宽松匹配策略——将如 `稻香（dj版）`、`稻香（Live版）` 等剥离版本后缀后统一以**核心歌名**入单；优先匹配原歌手，若无匹配歌手则兜底选取播放量最高的候选曲目。
  5. **可观测性边界**：不接入外部告警推送；服务端通过结构化日志与只读 `GET /healthz` 端点暴露运行状态与咪咕登录态健康度。

## 已定决策（Decisions so far）

<!-- 已解决工单的一行摘要索引；详细论证与证据仅保存在对应工单中 -->

- [调研汽水音乐推荐流接口与登录态机制](./issues/01-research-qishui-recommendation-and-auth.md)：`radioTracks` 与 `playlistDetail` 无需 App 上下文即可一次返回完整曲目元数据（`/daily/mix` 缺 App 上下文报 `1000006`）；直调 `QishuiClient` 推荐接口必须通过第二个参数 `context.cookie` 传入 `sessionid`，且无自动续期机制。
- [调研咪咕音乐登录保活、搜索播放量与歌单写入接口](./issues/02-research-migu-auth-search-and-playlist.md)：登录需先拿 ST `token` 再调 `getPacmToken` 换取 `pacmtoken` 并靠 `ckfetch` 非空 `newPacmToken` 滑动续期；`getOpNum` 写死了歌单类型不可查单曲播放量（应基于搜索结果的 `playNumDesc`/默认序与 `checkCanListen`）；歌单写入与去重统一对齐 18 位 `contentId`，引入 SDK 前须先构建 `dist/`。
- [实测汽水账号登录态与个性化推荐接口真实返回](./issues/03-task-verify-qishui-auth-and-live-feeds.md)：汽水在线登录态接口最终确认彻底不可用（扫码 `1049`、网页 Cookie `1000016`、PC `sessionid` 极易风控失效），已按 [ADR-0001](../../docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md) 废止在线拉取；本工单保留脱敏曲目标题/歌手样本（供工单 06）与 `~/.config/qishui-migu-sync/credentials.json`（`0600`）凭据路径约定。
- [敲定汽水推荐源选型与端-云接入采集策略](./issues/05-grilling-qishui-recommendation-source.md)：锁定端-云分离方案——Windows 本机通过 GUI.for.Clash 计划任务读取汽水客户端本地缓存并 POST 至 `POST /api/v1/ingest/tracks`（Bearer Token 鉴权，极简载荷 `{ tracks: [{ title, artists }] }`，异步返回 `202 Accepted`）；服务端仅监听纯 HTTP（TLS 外置），不做标题黑名单/时长过滤/持久化历史库（仅批内去重 + 纯内存上次列表哈希防空转），空上报与无上报均静默不告警；Windows 侧交接规格见 [windows-collector-handoff.md](./windows-collector-handoff.md)。
- [实测咪咕账号登录态、Token 刷新与自建歌单读写契约](./issues/04-task-verify-migu-auth-and-playlist-contract.md)：`ckfetch` 每次普通调用均下发新 `newPacmToken`（单次 TTL 仅 2 小时，须高频保活并立即落盘）；`getPlaylistSong` 无登录态无法读取自建歌单，须改用带 `pacmtoken` 的 `getUserLikeList` 分页读取；`addSongToMyList` 对重复 `contentId` 自动幂等忽略并支持混合批量部分成功（经 `fail2RepeatContentIdList` 报告）；顺带查明 `searchSongPC` 返回裸数组且 `searchSong` 稳定提供 `playNumDesc`，凭据存入 `~/.config/qishui-migu-sync/credentials.json`（`0600`）。
- [敲定核心歌名归一化与咪咕曲库匹配算法](./issues/06-grilling-catalog-matching-rules.md)：保持结构化 JSON `{ tracks: [{ title, artists }] }`，歌名与歌手名统一去成对括号（歌名额外按词表剥离 `- 版本词`，不设极短歌名限制，伴奏源曲目照常匹配原曲）；每首固定单步调 `searchSong(核心歌名, 1)`，硬剔除伴奏/彩铃并通过单次批量 `checkCanListen` 剔除 `canListen: false && limitLength: false` 无版权灰歌（保留 VIP）；优先在归一化同名候选池内按「歌手命中 → 原生正版优先 → `playNumDesc` 最高（搜索序兜底）」择优，无同名候选时退化取过滤后第 1 条。
- [敲定咪咕凭据持久化保活、接入鉴权与告警通知方案](./issues/07-grilling-auth-lifecycle-and-alerting.md)：每 30 分钟调 `queryUserInfo` 保活（网络抖动短重试 2 次，明确失效立即挂起），全部咪咕用户态调用共用内存串行锁防 Token 轮换竞态；`credentials.json` 走 `.tmp`→`fsync`→`rename` 原子写 + `.bak` 备份，静态配置走 `.env` 动静分离；支持 `POST /api/v1/admin/migu-token`（复用 `INGEST_TOKEN`）与 CLI（`set-token` / `login-sms`）验活热注入及文件变更自动热重载；取消外部告警通知，仅提供 `GET /healthz` 查询状态，失效挂起期上报返回 `503`。
- [敲定常驻服务装配、咪咕限流重试与并发运行规格](./issues/08-grilling-runtime-assembly-and-rate-limiting.md)：以 `file:../miguMusic-api-enhanced` + `src/migu/client.ts` 薄适配层集成，`tsc` 编译 `dist/`、`node:http` + `zod` 承载 3 个端点（1 MB 请求体上限、15s 上游超时，启动缺凭据不崩溃而进挂起态）；后台串行（并发 1，每首 400ms±100ms 抖动，单曲重试 2 次）匹配，每片 20 首（片间 500ms）入单，采用「1 在途 + 1 最新待跑槽位」并在正常完成后更新防空转哈希；以 Linux `systemd` 为主部署形态，输出单行 JSON 日志（支持 `pretty`）及 15 秒宽限等待在途 `ckfetch`/落盘的优雅停机。
- [汇编最终实现规格说明书（Spec）与验收准则](./issues/09-task-assemble-final-implementation-spec.md)：已完成全部前置调研、实测与决策整合，产出零歧义的最终实现规格说明书 [spec.md](./spec.md)（涵盖架构与 SDK 适配、HTTP 契约、匹配算法、凭据保活热恢复、队列节流优雅停机、`systemd` 部署模板及三层验收准则），路线图全部工单闭环。

## 待细化迷雾（Not yet specified）

（已清空：所有前置技术与业务决策均已闭环。）

## 超出范围（Out of scope）

- **外部告警通知（Webhook / IM / 推送）**：用户明确决定不需要主动外部告警推送，仅保留本地结构化日志与只读 `GET /healthz` 状态查询。

- **汽水加密音频下载、AES 本地解密、音频转码与咪咕云盘上传**：仅通过**曲库匹配**将咪咕曲库已有曲目加入**目标歌单**，匹配失败仅记录跳过状态，绝不触碰音频二进制流与云盘上传。
- **独立部署或改造上游两套 HTTP API 微服务，以及无状态 Serverless 托管**：本程序以本地模块直调方式运行在有持久磁盘的 Linux/容器环境，不将远程数据库/KV 与 Serverless 适配纳入范围。
- **清空覆盖目标歌单或双向同步**：仅单向增量追加至咪咕**目标歌单**，不自动删除歌单内任何已有歌曲，也不向汽水回写任何状态。
