# 汇编最终实现规格说明书（Spec）与验收准则

Type: task
Status: resolved
Assignee: wayfinder-agent
Blocked by: 05, 06, 07, 08

## 问题（Question）

全部前置调研、实测验证与交互决策工单均已闭环（[敲定汽水推荐源选型与端-云接入采集策略](./05-grilling-qishui-recommendation-source.md)、[敲定核心歌名归一化与咪咕曲库匹配算法](./06-grilling-catalog-matching-rules.md)、[敲定咪咕凭据持久化保活、接入鉴权与告警通知方案](./07-grilling-auth-lifecycle-and-alerting.md)、[敲定常驻服务装配、咪咕限流重试与并发运行规格](./08-grilling-runtime-assembly-and-rate-limiting.md)）。

本工单作为路线图的收尾任务（AFK），将上述全部已定决策、领域词汇（[GLOSSARY.md](../../../GLOSSARY.md)）、架构决策记录（[ADR-0001](../../../docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md)）与 Windows 侧交接契约（[windows-collector-handoff.md](../windows-collector-handoff.md)）整合汇编为一份零歧义、可直接用于编码落地的实现规格说明书 `.scratch/qishui-to-migu-sync/spec.md`，内容须覆盖：

1. 系统架构、目录结构、模块边界与 `../miguMusic-api-enhanced` 适配层契约；
2. HTTP API 完整契约（请求/响应 Schema、状态码、鉴权、限流与防空转哈希语义）；
3. 核心歌名/歌手归一化与咪咕曲库匹配算法精确流程与边界用例；
4. 咪咕 `pacmtoken` 持久化原子写、30 分钟保活、内存互斥锁、挂起态与 CLI/HTTP 热恢复流程；
5. 后台「1 在途 + 1 最新待跑槽位」队列、节流退避、20 首分片入单、结构化日志与 15 秒优雅停机；
6. 环境变量清单、`systemd` unit 部署模板，以及端到端与单元测试验收准则。

## 结论（Answer）

已将路线图全部调研、实测与决策工单（01~08）、[GLOSSARY.md](../../../GLOSSARY.md)、[ADR-0001](../../../docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md) 及 [windows-collector-handoff.md](../windows-collector-handoff.md) 整合汇编为最终实现规格说明书：[spec.md](../spec.md)。

核心覆盖内容如下：
1. **架构与 SDK 适配层**：明确端-云分离拓扑、Node `v22+` / `pnpm` / TypeScript ESM 工程装配、`src/` 模块边界，以及 `src/migu/client.ts` 对 `file:../miguMusic-api-enhanced` 的唯一适配契约（含实测响应类型修正、禁用接口清单、15 秒超时、内存串行锁与错误分类）。
2. **HTTP API 契约**：完整定义 `POST /api/v1/ingest/tracks`、`POST /api/v1/admin/migu-token` 与只读 `GET /healthz` 的 `zod` Schema、状态码（`202`/`200`/`400`/`401`/`413`/`503`）、恒定时间 Bearer 鉴权、1 MB 请求体护栏与防空转哈希语义。
3. **核心歌名归一化与曲库匹配算法**：固化括号/连字符版本词剥离、歌手名归一化、中文播放量 `playNumDesc` 解析、单步 `searchSong` + 批量 `checkCanListen` 硬过滤（保留 VIP、剔除伴奏/灰歌）、同名候选池防跑偏与三层择优规则及边界用例表。
4. **凭据持久化、保活与热恢复**：固化 `credentials.json`（`0600`）`.tmp`→`fsync`→`rename` 原子写与 `.bak` 回退、启动缺凭据不崩溃直入挂起态、30 分钟 `queryUserInfo` 保活 + `AsyncMutex` 串行锁、HTTP/CLI 双通道验活热更新与文件变更自动热重载。
5. **后台队列、节流重试与优雅停机**：固化「1 在途 + 1 最新待跑槽位」与防空转哈希更新时机、并发度 1 + `400ms±100ms` 节流与重试、20 首分片（片间 `500ms`）入单、脱敏单行 JSON/pretty 日志及最长 15 秒宽限等待在途 `ckfetch`/落盘的优雅停机。
6. **部署与验收**：提供完整 `.env` 变量清单、`deploy/qishui-migu-sync.service` `systemd` unit 模板、首次上线步骤以及单元/集成/端到端实网冒烟验收准则。

路线图全部 9 项工单均已关闭，已达成路线图终点（Destination），可直接进入编码实现阶段。
