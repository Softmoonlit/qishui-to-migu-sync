# 敲定双端凭据持久化保活与告警通知方案

Type: grilling
Status: open
Blocked by: 01, 02, 03, 04

## 问题（Question）

结合 [调研汽水音乐推荐流接口与登录态机制](./01-research-qishui-recommendation-and-auth.md)、[调研咪咕音乐登录保活、搜索播放量与歌单写入接口](./02-research-migu-auth-search-and-playlist.md)、[实测汽水账号登录态与个性化推荐接口真实返回](./03-task-verify-qishui-auth-and-live-feeds.md) 与 [实测咪咕账号登录态、Token 刷新与自建歌单读写契约](./04-task-verify-migu-auth-and-playlist-contract.md) 的结论，敲定长期无人值守运行时的凭据管理与**告警通知**策略：

1. **双端凭据持久化与刷新流**：汽水 `sessionid` 与咪咕滚动 `pacmtoken` 的本地配置文件/状态库存储格式、原子写入与备份策略（防止进程中断写坏 Token）、每次同步前的探活步骤，以及凭据过期后人工交互重登的方式（如 CLI 扫码/登录子命令）。
2. **告警通知渠道与触发规则**：具体对接哪一种轻量通知方式（通用 Webhook、Bark、Telegram、飞书、企业微信等）？哪些事件触发告警（登录态失效立即通知、单次上游网络抖动重试后仍失败、还是连续 N 次同步零产出）？是否需要防重复轰炸的静默冷却窗口或每日同步简报？
