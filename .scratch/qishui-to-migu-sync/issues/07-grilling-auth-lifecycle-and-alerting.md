# 敲定咪咕凭据持久化保活、接入鉴权与告警通知方案

Type: grilling
Status: resolved
Assignee: wayfinder-agent
Blocked by: 02, 04, 05

## 问题（Question）

结合 [调研咪咕音乐登录保活、搜索播放量与歌单写入接口](./02-research-migu-auth-search-and-playlist.md)、[实测咪咕账号登录态、Token 刷新与自建歌单读写契约](./04-task-verify-migu-auth-and-playlist-contract.md) 与 [敲定汽水推荐源选型与端-云接入采集策略](./05-grilling-qishui-recommendation-source.md)（汽水侧已彻底切换为本地缓存上报，不再维护汽水 `sessionid`）的结论，敲定远程服务端长期 24×7 无人值守运行时的凭据管理与可观测性策略：

1. **咪咕凭据持久化与高频保活流**：咪咕 `pacmtoken` 单次 TTL 仅 2 小时，需敲定定时保活周期（如每 30~60 分钟调一次轻量 `ckfetch` 接口）、本地 `~/.config/qishui-migu-sync/credentials.json`（`0600`）原子写入与备份策略（防止进程中断写坏 Token）、服务端 `INGEST_TOKEN` 配置方式，以及 `pacmtoken` 过期后人工重新注入的方式（如 CLI 子命令或安全管理端点）。
2. **告警通知渠道与触发规则**：是否需要外部主动推送渠道，以及凭据失效时的运行态处理与可观测性策略。

## 结论（Answer）

经两轮交互确认，正式锁定咪咕凭据持久化保活、接入鉴权、热恢复与可观测性规格（同时正式决定**取消外部告警通知推送**，移出项目范围）：

### 1. 咪咕 `pacmtoken` 高频保活与串行防竞态
- **保活周期与探活接口**：常驻进程每 **30 分钟**调用一次最轻量的 `queryUserInfo(pacmtoken)` 滑动续期（单次 2 小时 TTL 内提供 4 次刷新机会）；每次后台**增量同步**调用 `addSongToMyList` 等 `ckfetch` 接口捕获到非空 `newPacmToken` 时，亦立即落盘并顺延下一次保活计时。
- **失败重试与失效判定**：保活请求遇网络/5xx 抖动时短退避重试 2 次（分别间隔 30 秒、2 分钟）；若上游明确返回未登录/失效业务码（非 `000000` 且非瞬时网络错误），则**立即判定登录态失效并中止重试**，服务转入「凭据失效挂起态」（暂停定时保活与入单写入）。
- **并发轮换防竞态**：进程内对所有使用 `pacmtoken` 的咪咕用户态调用（定时保活、`addSongToMyList` 写入、热更新验活）共用一把**轻量内存串行互斥锁**，同一时刻最多 1 个 `ckfetch` 请求在途，从根源杜绝旧响应覆写更新 `newPacmToken` 的竞态。

### 2. 凭据原子持久化与动静配置分离
- **动态凭据安全落盘**：`~/.config/qishui-migu-sync/credentials.json`（父目录 `0700`、文件 `0600`）采用「写同目录 `.tmp`（`0600`）→ `fsync` → `rename` 原子替换」机制；每次覆盖前保留上一有效版本为 `credentials.json.bak`，进程启动读取主文件损坏时自动回退至 `.bak`。
- **静态配置环境变量化**：`INGEST_TOKEN`、**目标歌单** ID（`MIGU_TARGET_PLAYLIST_ID`）、监听 `HOST:PORT` 等静态配置统一通过环境变量（支持 `.env` 文件加载）注入，与高频滚动写入的 `credentials.json` 彻底分离。

### 3. `pacmtoken` 失效后的人工热恢复（CLI + HTTP 双通道）
- **远程 HTTP 热更新端点**：暴露 `POST /api/v1/admin/migu-token`（请求体 `{ "pacmtoken": string }`），鉴权直接复用 `Authorization: Bearer <INGEST_TOKEN>`。服务端写入前必须先调用 `queryUserInfo(pacmtoken)` 验活——通过后将响应带回的最新 `pacmtoken`（若空则用入参值）原子落盘、立即解除挂起态、重启 30 分钟保活定时器并返回 `200`；验活失败则返回 `400` 且保留原凭据文件不动。
- **本地 CLI 子命令**：提供两项子命令：
  1. `auth set-token`：直接传入或粘贴 `pacmtoken`，经 `queryUserInfo` 验活后原子写入 `credentials.json`；
  2. `auth login-sms`：交互式手机号 + 短信验证码流程（`loginPhone.getMsgCode` → `loginPhone.authn` → `getPacmToken`），验活后原子写入 `credentials.json`。
- **进程自动热重载**：常驻服务通过对 `credentials.json` 的 `mtime` 检测（或 `fs.watch`）自动感知 CLI 外部写入并热加载新凭据，若当前处于挂起态则自动解除挂起并重启保活定时器，全程无需重启服务进程。

### 4. 可观测性与取消外部告警通知
- **取消外部告警通知**：不接入任何外部 Webhook / Bark / Telegram / IM 推送渠道（已正式移入路线图「超出范围」）。
- **只读健康检查端点**：提供 `GET /healthz`（不返回任何明文凭据），返回 `{ status, miguAuth: "ok" | "expired", tokenUpdatedAt, lastSyncAt }`，供按需查询服务及咪咕登录态健康度。
- **失效挂起期上报处理**：当服务处于 `miguAuth: "expired"` 挂起态时，收到 `POST /api/v1/ingest/tracks` 直接返回 `503 Service Unavailable`（`{ "error": "migu_auth_expired" }`）并输出 `ERROR` 级别结构化日志，不在内存积压待同步队列（待凭据热恢复后，Windows 侧下一次定时上报自然重新推送完整缓存）。
