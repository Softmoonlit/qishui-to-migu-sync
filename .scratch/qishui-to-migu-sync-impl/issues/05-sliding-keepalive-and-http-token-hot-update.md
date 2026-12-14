# 05: 30 分钟滑动保活与 HTTP 远程热更新

**What to build:** 实现咪咕 `pacmtoken` 24×7 滑动保活与免重启远程热恢复能力。常驻服务按可配置周期（默认 30 分钟）在串行锁内调用 `queryUserInfo` 持续刷新有效期，且任意用户态调用（包括后台分片入单）落盘新 `pacmtoken` 时自动顺延下一次保活计时器；遇明确失效时自动转入挂起态暂停保活，并可通过受鉴权的 `POST /api/v1/admin/migu-token` 远程提交新凭据，经验活通过后原子落盘并立即解除挂起恢复同步服务。

**Blocked by:** 01: 服务骨架、凭据原子持久化与 `/healthz` 启动容错

**Status:** ready-for-agent

> 参考规格：[spec.md](../../qishui-to-migu-sync/spec.md)（第 3.3、5.2、5.3、5.4、8.2 节）

## 验收标准

- [ ] 启动验活成功或状态恢复为 `miguAuth === "ok"` 时，按 `MIGU_KEEPALIVE_INTERVAL_MS`（默认 30 分钟）调度保活定时器；启动验活遇瞬时网络抖动时按保活重试策略短退避重试而不崩溃退出。
- [ ] 进程内任意 `ckfetch` 调用（保活、热更新验活、入单等）捕获非空 `newPacmToken` 并原子落盘成功后，立即重置（顺延）下一次 30 分钟保活定时器。
- [ ] 定时保活在 `AsyncMutex` 锁内调用 `queryUserInfo(currentToken)`：遇瞬时网络/超时/5xx 错误时短退避重试 `2` 次（间隔 `30s`、`2m`），仍为瞬时失败则记录 `WARN` 并等待下一保活周期（不立即判死）；遇上游明确失效业务码则立即中止重试，置 `miguAuth = "expired"`、暂停保活定时器并输出 `ERROR` 日志。
- [ ] `POST /api/v1/admin/migu-token` 复用静态 Bearer 鉴权（`INGEST_TOKEN`），校验 `{ pacmtoken: non-empty trimmed string }`，在 `AsyncMutex` 锁内调用 `queryUserInfo` 验活。
- [ ] 远程热更新验活失败处理：明确无效凭据返回 `400 Bad Request`（`{ "error": "invalid_migu_token", "message": "..." }`），上游瞬时网络/5xx 异常返回 `502 Bad Gateway`（`{ "error": "upstream_unavailable" }`）；两种失败路径均保持原凭据文件与内存态完全不变。
- [ ] 远程热更新验活通过后，取 `res.newPacmToken || input.pacmtoken` 原子写入凭据文件（含 `.bak` 备份），更新内存态为 `miguAuth = "ok"`，解除挂起态并重置 30 分钟保活定时器，返回 `200 OK`（`{ updated: true, miguAuth: "ok", tokenUpdatedAt }`），响应体与日志均严禁回显 `pacmtoken`。
- [ ] 集成测试验证（使用可控时钟/短间隔配置）：滑动续期重置计时器、瞬时失败 2 次退避不判死、明确失效进入挂起暂停保活，以及从挂起态经 `POST /api/v1/admin/migu-token` 提交无效 token 返回 `400` 保持挂起、提交有效 token 返回 `200` 恢复 `GET /healthz` 为 `ok`。
