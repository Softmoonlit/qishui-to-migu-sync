# 03: 源曲目上报入口与 20 首分片增量同步主链路

**What to build:** 打通本服务的端到端核心业务主链路：通过受鉴权的 `POST /api/v1/ingest/tracks` 接收 Windows 本机采集脚本上报的**源曲目**列表，校验请求并在挂起态时直接拦截，对合法非空批次在批内去重后毫秒级返回 `202 Accepted`，同时在后台异步串行完成每首**源曲目**的**曲库匹配**、批内 `contentId` 去重以及按 20 首分片在串行锁内调用 `addSongToMyList` 追加至咪咕**目标歌单**，最终输出批次汇总日志并更新 `/healthz` 的 `lastSyncAt`。

**Blocked by:** 01: 服务骨架、凭据原子持久化与 `/healthz` 启动容错, 02: 核心歌名归一化与咪咕曲库匹配引擎

**Status:** ready-for-agent

> 参考规格：[spec.md](../../qishui-to-migu-sync/spec.md)（第 2.4、3.2、3.4、6.2、8.2 节）· [GLOSSARY.md](../../../GLOSSARY.md)

## 验收标准

- [ ] 扩展咪咕薄适配层在 `AsyncMutex` 锁内提供 `addSongToMyList(playlistId, contentIds)`：调用前过滤空串并禁止传入空字符串或尾部逗号；将实测字符串形式的 `successNum` 统一转为 `number`；识别并返回上游幂等跳过的 `fail2RepeatContentIdList`；捕获非空 `newPacmToken` 后在锁内立即原子落盘并通知续期回调。
- [ ] `POST /api/v1/ingest/tracks` 强制要求静态 Bearer 鉴权（`INGEST_TOKEN`），请求体通过 `zod` 校验 `{ tracks: [{ title: non-empty trimmed string, artists: trimmed string[] }] }`（不设数组长度上限、不做标题黑名单或时长过滤），超 1 MB 返回 `413`、校验失败返回 `400`。
- [ ] 当服务处于 `miguAuth === "expired"` 挂起态时，`POST /api/v1/ingest/tracks` 不入队，输出 `ERROR` 级别结构化日志并立即返回 `503 Service Unavailable`（`{ "error": "migu_auth_expired" }`）。
- [ ] 当 `tracks` 为空数组时，静默返回 `202 Accepted`（`receivedCount: 0`、`skippedDuplicateBatch: false`），不启动后台任务也不触发告警。
- [ ] 非空批次先按规范化 `title` + `artists` 执行批内去重（保留首次出现顺序），生成格式为 `YYYYMMDD-HHmmss-<4位随机十六进制>` 的 `batchId`，不等待后台匹配即毫秒级返回 `202 Accepted`（含 `accepted: true`、`batchId`、原始 `receivedCount`、`skippedDuplicateBatch: false`）。
- [ ] 后台同步执行器以并发度 `1` 串行对去重后的**源曲目**执行**曲库匹配**；收集全部匹配成功的 18 位 `contentId` 按首次出现顺序做批内去重；若去重结果为空则直接标记批次正常完成。
- [ ] 已匹配的去重 `contentId` 按每片最多 `20` 首切片，依次在 `AsyncMutex` 锁内调用 `addSongToMyList` 追加写入 `MIGU_TARGET_PLAYLIST_ID`（**增量同步**，不清空已有曲目）。
- [ ] 批次正常完成后更新内存 `lastSyncAt`（ISO-8601 UTC，可经 `GET /healthz` 读取）并输出单条 `INFO` 级别 `batch_completed` 汇总日志，包含 `batchId`、`totalTracks`、`matchedCount`、`unmatchedCount`、`uniqueContentIds`、`addedCount`、`repeatSkippedCount`、`durationMs`。
- [ ] 具备使用 Mock 咪咕适配层与真实本地 HTTP 服务的集成测试，验证鉴权/护栏/挂起态 `503`/空数组 `202`，以及构造 45 首已匹配去重曲目按 `20 + 20 + 5` 三片调用 `addSongToMyList` 且正确统计 `addedCount`、`repeatSkippedCount` 与 `lastSyncAt`。
