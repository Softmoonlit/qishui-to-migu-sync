# 06: 本地恢复 CLI 与凭据文件自动热重载

**What to build:** 打通第二条免重启热恢复通道：提供本地人工恢复 CLI 命令（支持手工粘贴 `pacmtoken` 与交互式短信验证码登录两种方式，验活后原子写入凭据文件），并让常驻服务自动监听凭据文件变更，识别外部 CLI 写入的新凭据后在串行锁内验活，无需重启进程即可自动更新内存凭据、解除挂起态并重启 30 分钟保活定时器。

**Blocked by:** 05: 30 分钟滑动保活与 HTTP 远程热更新

**Status:** ready-for-agent

> 参考规格：[spec.md](../../qishui-to-migu-sync/spec.md)（第 2.2、2.4、5.4、7.3、8.2 节）

## 验收标准

- [ ] 扩展咪咕薄适配层提供 CLI 独占方法：`getPacmToken(stToken)` 以及来自 `migu-api-enhanced/login` 的 `loginPhone.getMsgCode(phone)` 与 `loginPhone.authn(phone, msgCode)`（均受 15 秒超时保护）。
- [ ] 提供可通过 `pnpm run cli -- <args>` 执行的本地 CLI，实现 `auth set-token [--token <value>]`：支持命令行参数或交互式/stdin 隐藏输入 `pacmtoken`，调用 `queryUserInfo` 验活通过后将 `newPacmToken || input` 原子写入 `CREDENTIALS_PATH`（`0700`/`0600` + `.bak`），输出脱敏成功提示；验活失败时不覆写旧凭据并以非零退出码结束。
- [ ] 实现 `auth login-sms` 交互式短信登录流程：提示输入手机号 → 调用 `loginPhone.getMsgCode` → 提示输入短信验证码 → 调用 `loginPhone.authn` 提取 ST `token` → 调用 `getPacmToken` 换取 `pacmToken` → 调用 `queryUserInfo` 验活 → 原子写入凭据文件并输出脱敏成功提示（全过程不在终端或日志打印明文 `pacmtoken`）。
- [ ] 常驻进程对凭据文件所在目录启用 `fs.watch`，同时叠加每 `10` 秒一次的 `stat.mtimeMs` 兜底轮询，防止原子 `rename` 或特定 Linux 文件系统丢失监听事件。
- [ ] 文件变更检测逻辑精确忽略本进程自身写入导致的 `mtimeMs` 变化，仅当读取到与内存当前值不同的有效 `pacmtoken` 时，在 `AsyncMutex` 锁内调用 `queryUserInfo` 验活；验活通过后更新内存凭据（若返回非空 `newPacmToken` 再原子落盘）、置 `miguAuth = "ok"`、若原处于挂起态则解除挂起并重启 30 分钟保活定时器，输出 `INFO` 日志 `auth_reloaded_from_file`。
- [ ] 文件外部写入的凭据验活失败或文件损坏时，记录告警/错误日志而不破坏当前服务可用性或导致进程崩溃。
- [ ] 具备覆盖 CLI 命令逻辑（Mock 上游与输入流）与文件自动热重载的集成测试：模拟服务处于 `expired` 挂起态时外部进程原子写入新凭据文件，验证常驻进程免重启自动恢复 `GET /healthz` 为 `ok` 并记录 `auth_reloaded_from_file`。
