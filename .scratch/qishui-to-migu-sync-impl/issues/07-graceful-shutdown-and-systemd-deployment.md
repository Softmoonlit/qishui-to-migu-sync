# 07: 优雅停机与 Linux `systemd` 生产部署装配

**What to build:** 完成常驻服务的生产级生命周期收尾与宿主机部署交付：在收到 `SIGTERM` 或 `SIGINT` 时幂等执行优雅停机，确保停止接收新请求、清理定时保活与文件监听、在曲目/分片边界有序中止后台同步，并给予最长 15 秒宽限等待正在持锁执行的 `ckfetch` 与凭据原子落盘安全完成，避免半截写盘或新 Token 丢失；同时交付可直接部署于远程 Linux 宿主机的 `systemd` unit 模板与端到端冒烟验证清单。

**Blocked by:** 04: 有界队列防空转、节流重试与同步中途失效保护, 06: 本地恢复 CLI 与凭据文件自动热重载

**Status:** ready-for-agent

> 参考规格：[spec.md](../../qishui-to-migu-sync/spec.md)（第 6.4、7.2、7.3、8.2、8.3 节）

## 验收标准

- [ ] 进程注册 `SIGTERM` 与 `SIGINT` 处理器且严格防重入（重复信号不触发二次清理流程），首次收到信号即标记 `shuttingDown = true` 并输出 `INFO` 日志 `shutdown_started`。
- [ ] 停机按规格顺序执行：关闭 HTTP 监听停止接收新连接 → 停止 30 分钟保活定时器与凭据文件监听器（含 10 秒轮询定时器）→ 清空 `pendingBatch = null` 并通知在途同步 Worker 在当前曲目或分片边界停止。
- [ ] 等待当前在途的 `AsyncMutex` 持锁任务（在途 `ckfetch` 调用及随后的凭据文件原子落盘）完成，最长宽限 `15` 秒：宽限期内全部完成则输出 `INFO` 日志 `shutdown_completed` 并以退出码 `0` 退出；超时则输出 `WARN` 日志 `shutdown_timeout_forced` 并以退出码 `1` 强制退出。
- [ ] 集成测试验证真实优雅停机时序：模拟在途 `ckfetch` 耗时约 1 秒且携带 `newPacmToken` 尚未落盘时向进程触发停机信号，确认服务等待该次原子落盘完成后再以退出码 `0` 退出，且磁盘凭据文件已更新为新 Token；同时验证宽限超时分支以退出码 `1` 退出。
- [ ] 交付 Linux `systemd` unit 模板（`deploy/qishui-migu-sync.service`），对齐规格第 7.2 节关键项：`After/Wants=network-online.target`、`EnvironmentFile`、`ExecStartPre` 执行依赖校验脚本、`ExecStart` 启动编译产物、`Restart=on-failure`、`RestartSec=5`、`TimeoutStopSec=20`（大于应用内 15 秒宽限）、`KillSignal=SIGTERM`、日志输出至 `journal`。
- [ ] 全量自动化单元测试与集成测试（`pnpm test`）及构建校验（`pnpm run check:deps && pnpm run build`）全部通过，零明文敏感凭据泄漏。
