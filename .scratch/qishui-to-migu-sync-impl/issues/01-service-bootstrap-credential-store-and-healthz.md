# 01: 服务骨架、凭据原子持久化与 `/healthz` 启动容错

**What to build:** 搭建 24×7 常驻 Node.js（v22+ 原生 ESM）/ TypeScript 严格模式服务的可运行最小闭环。服务启动时先校验运行配置并检查本地咪咕 SDK（`file:../miguMusic-api-enhanced`）构建产物，再从安全权限的本地凭据文件加载咪咕 `pacmtoken`（主文件损坏时自动回退 `.bak`），并在内存串行锁与 15 秒超时保护下通过 `queryUserInfo` 完成启动验活；无论凭据缺失、损坏还是已失效，常驻进程都不崩溃退出，而是进入 `expired` 挂起态并正常对外提供只读 `GET /healthz` 端点与统一的 HTTP 安全护栏，全程输出脱敏结构化日志。

**Blocked by:** None（可立即开始）

**Status:** ready-for-agent

> 参考规格：[spec.md](../../qishui-to-migu-sync/spec.md)（第 1、2、3.1、3.4、5.1、5.2、6.3、7.1 节）· [GLOSSARY.md](../../../GLOSSARY.md)

## 验收标准

- [ ] 工程使用 Node.js `v22+` 原生 ESM 与 TypeScript 严格模式，提供 `check:deps`（校验本地 `../miguMusic-api-enhanced` 构建产物缺失时给出明确构建提示）、`build`、`start`、`dev`、`test` 脚本，并提供覆盖全部环境变量的 `.env.example`。
- [ ] 配置层使用 `zod` 校验必填项（`INGEST_TOKEN`、`MIGU_TARGET_PLAYLIST_ID`）与可选项默认值（`HOST=127.0.0.1`、`PORT=3456`、`CREDENTIALS_PATH`、`MIGU_KEEPALIVE_INTERVAL_MS=1800000` 且 `< 7200000`、`UPSTREAM_TIMEOUT_MS=15000`、`LOG_LEVEL=info`、`LOG_FORMAT=json`）；配置缺失或非法时直接明确报错退出。
- [ ] 结构化日志支持 `json`（固定 `{ ts, level, event, ...fields }`）与 `pretty` 格式，`INFO`/`DEBUG` 输出至 `stdout`、`WARN`/`ERROR` 输出至 `stderr`；对键名包含 `token`、`pacmtoken`、`authorization`、`cookie`、`password`、`secret` 的字段统一替换为 `"[REDACTED]"`，日志中绝不出现明文 `pacmtoken` 或 `INGEST_TOKEN`。
- [ ] 本地凭据存储遵循 `0700` 父目录与 `0600` 文件权限，写入采用「有效旧文件先备份为 `.bak` → 同目录临时文件写入并 `fsync` → 原子 `rename` 替换主文件」流程并记录自身写入的 `mtimeMs`；加载时若主文件损坏自动记录 `WARN` 并回退读取 `.bak`，两者均缺失或损坏时返回 `null` 且不抛致命异常。
- [ ] 咪咕上游调用全部收口于单一薄适配层（业务层禁止直接导入 `migu-api-enhanced` 且禁止调用 `getOpNum`、`searchSongPC`、`getPlaylistSong`、`checkToken`、`matchPlaylist`）；所有上游调用施加 15 秒超时保护与明确错误分类（瞬时网络/超时/429/5xx/`199999` vs 明确登录态失效），所有用户态 `ckfetch` 调用经同一内存串行互斥锁（`AsyncMutex`）串行执行，捕获非空 `newPacmToken` 后在锁内立即原子落盘且空值绝不覆写现有凭据。
- [ ] 服务启动时按 `miguAuth: "ok" | "expired"` 两态机执行启动验活：凭据缺失、损坏或 `queryUserInfo` 明确返回失效时，置 `miguAuth = "expired"` 并记录日志，继续监听 HTTP 服务而不崩溃；验活成功则置 `miguAuth = "ok"` 并更新 `tokenUpdatedAt`。
- [ ] 原生 `node:http` 服务具备通用请求护栏：带 Body 请求按流式字节累计限制最大 1 MB（超限立即中止并返回 `413` `{ "error": "payload_too_large" }`），受保护端点鉴权工具使用 `crypto.timingSafeEqual` 校验静态 Bearer Token（失败返回 `401` `{ "error": "unauthorized" }`），非法 JSON / 校验失败返回 `400` `{ "error": "invalid_request", "message": "..." }`，未知路由/方法返回 JSON 格式 `404` / `405`。
- [ ] 只读无鉴权 `GET /healthz` 返回 `200 OK` 及 `{ status, miguAuth, tokenUpdatedAt, lastSyncAt }`（`miguAuth === "ok"` 时 `status` 为 `"ok"`，否则为 `"degraded"`；未落盘或未同步时时间戳为 `null`）。
- [ ] 具备零外网依赖的单元与集成测试，覆盖凭据权限与 `.bak` 损坏回退、`AsyncMutex` 并发防旧 Token 覆写、日志脱敏、HTTP 通用护栏（`400`/`401`/`404`/`405`/`413`）以及缺凭据启动后 `GET /healthz` 返回 `degraded`/`expired`。
