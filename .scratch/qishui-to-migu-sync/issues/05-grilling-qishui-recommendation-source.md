# 敲定汽水推荐源选型与端-云接入采集策略

Type: grilling
Status: resolved
Assignee: wayfinder-agent
Blocked by: 01, 03

## 问题（Question）

基于 [调研汽水音乐推荐流接口与登录态机制](./01-research-qishui-recommendation-and-auth.md) 与 [实测汽水账号登录态与个性化推荐接口真实返回](./03-task-verify-qishui-auth-and-live-feeds.md) 的结果，最终确认汽水侧**推荐源**采集方案、**源曲目**数据结构与服务端接入边界。

## 结论（Answer）

> **架构转向说明（2026-12-14）**：原基于 `qishui-api` 在线电台推荐流（`api.qishui.com` + `sessionid`）的方案因汽水登录态接口彻底不可用已正式废止（详见 [ADR-0001](../../../docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md)）。以下为经多轮确认后正式锁定的最终规格：

### 1. 端-云分离拓扑与职责边界
- **Windows 本机侧（由独立采集脚本承担，不在本服务端仓库实现）**：通过 GUI.for.Clash 计划任务（已实测支持 `Plugins.HttpPost`、`Plugins.ReadFile`、`Plugins.Exec` 与本机 Node `v24.19.0`）读取汽水 PC 客户端本地缓存，直接将**源曲目**列表推送至远程服务端；详细交接规格见 [windows-collector-handoff.md](../windows-collector-handoff.md)。
- **远程 Linux 服务端（本项目）**：24×7 常驻运行，彻底移除 `../qishui-api` 依赖与汽水 `sessionid` 管理，仅负责：
  1. 暴露轻量 HTTP 接收端点收取本机上报的**源曲目**；
  2. 持续保活咪咕 `pacmtoken`；
  3. 异步执行**曲库匹配**、**增量同步**写入咪咕**目标歌单**与**告警通知**。

### 2. HTTP 接收契约与网络暴露
- **接口路径与鉴权**：`POST /api/v1/ingest/tracks`，通过 `Authorization: Bearer <INGEST_TOKEN>` 进行静态 Token 鉴权。
- **极简源曲目契约**：请求体为 `{ "tracks": [{ "title": string, "artists": string[] }] }`，仅需歌名与歌手，不依赖 `sourceTrackId`、专辑或时长。
- **异步受理模式**：服务端校验 Token 与请求体合法性后，立即将批次放入内存队列并返回 `202 Accepted`（毫秒级响应，防止本机计划任务超时），后台按稳妥节奏串行执行咪咕匹配与入单。
- **网络与 TLS 边界**：服务端自身仅监听可配置的纯 HTTP `HOST:PORT`（默认 `127.0.0.1`），公网 HTTPS 反代（Nginx/Caddy）或内网穿透（Tailscale/FRP）由外部部署环境承载。

### 3. 极简处理策略与静默异常边界
- **不设前置过滤与历史账本**：服务端不做标题黑名单过滤、时长校验、单次条数上限截断或跨批次持久化去重库——收到几首就匹配导入几首，重复曲目依赖咪咕 `addSongToMyList` 的原生幂等特性跳过。
- **轻量防空转**：仅执行单次请求批内去重，并在内存中记录「上一次上报列表的哈希值」——若本次上报内容与上次完全相同，返回 `202`（`skippedDuplicateBatch: true`）并跳过重复搜索，不落盘状态文件。
- **空上报与无上报静默**：长时间未收到本机上报或收到空数组 `tracks: []` 均视为正常静默（用户未开机/未听歌），**不触发告警通知**；仅在咪咕登录态失效或批量导入发生真实上游报错时触发告警。
