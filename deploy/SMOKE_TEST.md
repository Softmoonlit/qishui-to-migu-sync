# 远程 Linux 宿主机部署与端到端冒烟验证清单

> 对齐规格说明书 [spec.md](../.scratch/qishui-to-migu-sync/spec.md) 第 7.2、7.3 与 8.3 节。

## 一、首次上线与初始化步骤

1. **构建本地咪咕 SDK**
   ```bash
   cd ../miguMusic-api-enhanced && pnpm install && pnpm run build
   ```
2. **构建并校验本服务**
   ```bash
   cd /home/kilome/projects/1111
   pnpm install
   pnpm run check:deps
   pnpm run build
   ```
3. **准备环境变量文件**
   ```bash
   cp .env.example .env
   chmod 600 .env
   # 编辑 .env 填入 INGEST_TOKEN 与 MIGU_TARGET_PLAYLIST_ID
   ```
4. **初始化咪咕凭据（二选一）**
   - 已有 `pacmtoken`：
     ```bash
     pnpm run cli -- auth set-token
     ```
   - 交互式短信登录：
     ```bash
     pnpm run cli -- auth login-sms
     ```
5. **安装并启动 `systemd` 服务**
   ```bash
   sudo cp deploy/qishui-migu-sync.service /etc/systemd/system/qishui-migu-sync.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now qishui-migu-sync.service
   sudo systemctl status qishui-migu-sync.service
   ```

## 二、端到端冒烟验收清单

- [ ] **健康检查**：执行 `curl -s http://127.0.0.1:3456/healthz`，确认返回 `{"status":"ok","miguAuth":"ok",...}`。
- [ ] **增量同步验收**：推送 3~5 首真实源曲目（包含带 `（DJ版）` 后缀及已存在于目标歌单的曲目）：
  ```bash
  curl -i -X POST http://127.0.0.1:3456/api/v1/ingest/tracks \
    -H "Authorization: Bearer <INGEST_TOKEN>" \
    -H "Content-Type: application/json" \
    -d '{"tracks":[{"title":"春庭雪（DJ阿卓版）","artists":["等什么君"]}]}'
  ```
  - 确认 HTTP 毫秒级返回 `202 Accepted`；
  - 执行 `journalctl -u qishui-migu-sync.service -n 50 --no-pager`，确认记录匹配过程、20 首分片入单、`successNum` 与 `fail2RepeatContentIdList`，且无明文凭据泄漏；
  - 确认咪咕目标歌单增量新增曲目且无重复条目；
  - 确认 `~/.config/qishui-migu-sync/credentials.json` 的 `updatedAt` 已随 `newPacmToken` 自动刷新且权限为 `0600`。
- [ ] **防空转验收**：重复推送相同曲目快照，确认返回 `202 Accepted` 且 `skippedDuplicateBatch: true`，未发起多余曲库检索。
- [ ] **优雅停机验收**：执行 `sudo systemctl stop qishui-migu-sync.service`，确认日志按顺序输出 `shutdown_started` 与 `shutdown_completed`，进程以退出码 `0` 正常退出。
- [ ] **长时保活验收**：持续运行超过 2.5 小时（跨越单次 2 小时 `pacmtoken` TTL），确认 30 分钟定时保活持续成功且 `GET /healthz` 保持 `miguAuth: "ok"`。
