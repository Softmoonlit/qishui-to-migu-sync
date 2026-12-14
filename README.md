# qishui-to-migu-sync

汽水音乐→咪咕音乐 24×7 定时增量歌单同步常驻服务（Node.js / TypeScript）。

## 功能概述

- **受鉴权曲目接收**：提供 `POST /api/v1/ingest/tracks`（Bearer Token + 1 MB 请求体护栏），接收本机采集脚本上报的**源曲目**列表，毫秒级异步返回 `202 Accepted`。
- **核心歌名归一化与曲库匹配**：自动剥离括号及版本修饰尾缀、过滤伴奏/铃声与无版权灰歌（保留 VIP 试听曲目），在同名候选池内按「歌手命中 → 原生正版优先 → 中文播放量最高 → 搜索默认序」三层择优。
- **增量同步与防空转**：有界「1 在途 + 1 最新待跑槽位」队列 + 规范化 SHA-256 防空转哈希；按 20 首分片增量写入指定咪咕**目标歌单**，保留全部历史曲目。
- **24×7 滑动保活与双通道热恢复**：默认 30 分钟 `queryUserInfo` 滑动续期并在串行锁内原子落盘 `credentials.json`（`0600` + `.bak` 回退）；支持 `POST /api/v1/admin/migu-token` 远程热更新与本地 CLI（`auth set-token` / `auth login-sms`）+ 文件变更自动热重载。
- **可观测与优雅停机**：只读 `GET /healthz`、脱敏结构化日志、`SIGTERM`/`SIGINT` 15 秒宽限优雅停机与 Linux `systemd` 部署模板。

## 快速开始

详细部署与冒烟验收步骤见 [deploy/SMOKE_TEST.md](./deploy/SMOKE_TEST.md)。

```bash
# 1. 构建同级目录的咪咕 SDK
cd ../miguMusic-api-enhanced && pnpm install && pnpm run build

# 2. 构建并测试本服务
cd ../qishui-to-migu-sync
pnpm install
pnpm run check:deps
pnpm run build
pnpm test
```

## 参考文档

- 领域词汇表：[GLOSSARY.md](./GLOSSARY.md)
- 架构决策记录：[docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md](./docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md)
- 部署与冒烟清单：[deploy/SMOKE_TEST.md](./deploy/SMOKE_TEST.md)
