# 汽水→咪咕定时歌单同步服务实现规格说明书（Spec）

> **文档状态**：定稿（基于路线图 [map.md](./map.md) 全部调研、实测与交互决策工单汇编）  
> **关联文档**：[GLOSSARY.md](../../GLOSSARY.md) · [ADR-0001](../../docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md)

---

## 1. 概述与范围

### 1.1 系统目标

构建一个部署于远程 Linux 宿主机（具备本地持久磁盘）的 24×7 常驻 Node.js/TypeScript 服务：

1. 通过受鉴权的轻量 HTTP 接口接收 Windows 本机采集脚本从**推荐源**上报的**源曲目**列表；
2. 持续保活咪咕音乐 `pacmtoken`（单次 TTL 2 小时，通过高频 `ckfetch` 滑动续期并原子持久化）；
3. 后台异步对每首**源曲目**执行**核心歌名**归一化与**曲库匹配**；
4. 将匹配到的可听 18 位 `contentId` 分片执行**增量同步**，追加写入用户指定的唯一咪咕**目标歌单**。

### 1.2 领域词汇约定

代码命名、日志事件与文档须严格遵循 [GLOSSARY.md](../../GLOSSARY.md)：

| 术语 | 精确含义 | 避免使用 |
| --- | --- | --- |
| **推荐源（Recommendation Source）** | 用户本机汽水音乐桌面客户端的个性化推荐缓存，为采集起点 | 源歌单、汽水列表、在线推荐接口 |
| **源曲目（Source Track）** | 从**推荐源**采集到的单首待同步元数据（`title` + `artists`） | 原始音频、汽水文件 |
| **核心歌名（Core Title）** | 从**源曲目**标题剥离版本修饰标注后得到的基础歌名，用作主检索词 | 原始标题、清洗字符串 |
| **目标歌单（Target Playlist）** | 用户在咪咕音乐中指定的唯一自建歌单（`MIGU_TARGET_PLAYLIST_ID`） | 导出歌单、咪咕列表 |
| **曲库匹配（Catalog Match）** | 依据**核心歌名**与歌手在咪咕正版曲库中定位可入单 18 位 `contentId` 的过程 | 音频搬运、下载导入 |
| **增量同步（Incremental Sync）** | 仅将未归档曲目追加至**目标歌单**，保留全部历史曲目 | 镜像同步、覆盖刷新 |

### 1.3 超出范围（Out of Scope）

以下能力明确**不实现**：

- **外部告警通知**：不接入 Webhook / Bark / Telegram / 邮件 / IM 等主动推送渠道，仅提供本地结构化日志与只读 `GET /healthz`。
- **汽水在线接口与登录态**：彻底移除 `../qishui-api` 依赖，不拉取汽水在线接口、不维护汽水 `sessionid`；Windows 本机缓存采集脚本不在本服务端仓库实现。
- **音频下载、解密、转码与云盘上传**：仅做咪咕正版曲库匹配入单，匹配失败仅记录跳过。
- **独立 API 微服务与无状态 Serverless 部署**：不独立部署 `miguMusic-api-enhanced` HTTP 服务，不引入外部数据库/KV，不提供 Docker 跨目录打包（以宿主机 `systemd` 为主部署形态）。
- **清空覆盖目标歌单或双向同步**：仅单向增量追加，不自动删除目标歌单已有曲目。

---

## 2. 系统架构、目录结构与模块边界

### 2.1 端-云分离架构与数据流

```mermaid
flowchart LR
    subgraph Win["Windows 本机（独立采集脚本）"]
        Cache["汽水客户端本地缓存（推荐源）"] --> Collector["GUI.for.Clash 计划任务"]
    end

    subgraph Linux["远程 Linux 常驻服务（本项目）"]
        HTTP["node:http 服务\nPOST /api/v1/ingest/tracks\nPOST /api/v1/admin/migu-token\nGET /healthz"]
        Queue["内存队列\n1 在途 + 1 最新待跑槽位\n防空转哈希"]
        Matcher["曲库匹配引擎\n核心歌名归一化 + 单步检索\n硬过滤 + 三层择优"]
        MiguClient["MiguClient 薄适配层\n内存串行锁 + 15s 超时\nnewPacmToken 原子落盘"]
        KeepAlive["30 分钟保活定时器\n+ 文件热重载监听"]
        CredStore["~/.config/qishui-migu-sync/\ncredentials.json (0600)\n+ .bak 原子写"]
        CLI["本地恢复 CLI\nauth set-token / login-sms"]
    end

    Collector -->|"HTTPS（外置反代）\nBearer INGEST_TOKEN"| HTTP
    HTTP -->|"202 Accepted"| Collector
    HTTP --> Queue
    Queue --> Matcher
    Matcher --> MiguClient
    KeepAlive --> MiguClient
    MiguClient <--> CredStore
    CLI --> MiguClient
    CLI --> CredStore
    MiguClient -->|"本地 ESM SDK\nfile:../miguMusic-api-enhanced"| MiguAPI["咪咕音乐上游接口"]
```

### 2.2 技术栈与项目装配

- **运行时与包管理**：Node.js `v22+`（原生 ESM，`"type": "module"`）、`pnpm`、TypeScript 严格模式。
- **核心生产依赖**：
  - `"migu-api-enhanced": "file:../miguMusic-api-enhanced"`（本地已构建的 ESM SDK）；
  - `"zod"`（HTTP 请求体与环境变量校验）；
  - 无 Web 框架（直接使用 Node 原生 `node:http`）；
  - 环境变量加载可使用 Node `v22` 原生 `--env-file` 或轻量 `dotenv`（确保与 `systemd` `EnvironmentFile` 兼容）。
- **构建与脚本约定**（`package.json`）：
  - `pnpm run check:deps`：校验 `../miguMusic-api-enhanced/dist/index.mjs`（及 `dist/login/index.mjs`）存在，缺失时输出明确错误并提示先在 `../miguMusic-api-enhanced` 执行 `pnpm install && pnpm run build`；
  - `pnpm run build`：执行 `tsc` 编译至 `dist/`；
  - `pnpm run start`：执行 `node dist/index.js`；
  - `pnpm run dev`：使用 `tsx` 启动开发态；
  - `pnpm run cli -- <args>`：执行 `node dist/cli.js <args>`（支持 `auth set-token`、`auth login-sms`）；
  - `pnpm test`：运行单元与集成测试（推荐 `node:test` 或 `vitest`）。

### 2.3 推荐目录结构与模块边界

```text
.
├── package.json
├── tsconfig.json
├── .env.example
├── scripts/
│   └── check-deps.mjs           # 校验 ../miguMusic-api-enhanced/dist/ 存在性
├── deploy/
│   └── qishui-migu-sync.service # Linux systemd unit 模板
├── src/
│   ├── index.ts                 # 常驻服务装配入口、信号处理与 15s 优雅停机
│   ├── cli.ts                   # 本地人工恢复 CLI（auth set-token / login-sms）
│   ├── config.ts                # zod 环境变量解析与校验
│   ├── logger.ts                # 单行 JSON / pretty 结构化日志与脱敏过滤器
│   ├── domain/
│   │   └── types.ts             # SourceTrack、Batch、MatchResult、AuthState 等领域类型
│   ├── auth/
│   │   ├── credential-store.ts  # credentials.json (0600) 原子写、.bak 备份与回退读取
│   │   ├── async-mutex.ts       # 轻量内存串行互斥锁（防 pacmtoken 并发轮换竞态）
│   │   └── keepalive.ts         # 30 分钟保活调度、挂起态状态机与文件变更热重载
│   ├── migu/
│   │   └── client.ts            # ../miguMusic-api-enhanced 唯一薄适配层（超时/锁/落盘/类型修正）
│   ├── matching/
│   │   ├── normalize.ts         # 核心歌名提取、歌手名归一化、中文播放量解析
│   │   └── matcher.ts           # 单步检索、硬过滤、同名候选池划分与三层择优
│   ├── sync/
│   │   ├── hash.ts              # 批次防空转规范化哈希计算
│   │   ├── queue.ts             # 「1 在途 + 1 最新待跑槽位」调度与防空转拦截
│   │   └── worker.ts            # 串行匹配节流重试 + 20 首分片入单执行器
│   └── http/
│       └── server.ts            # node:http 服务、1MB 护栏、鉴权与 3 个端点路由
└── tests/
    ├── unit/                    # 归一化、匹配算法、原子写、互斥锁、队列哈希等单测
    └── integration/             # HTTP 端点、热恢复、挂起态、优雅停机集成测试
```

### 2.4 `../miguMusic-api-enhanced` 薄适配层契约（`src/migu/client.ts`）

业务代码**严禁**直接导入 `migu-api-enhanced`，必须全部经由 `src/migu/client.ts` 调用。

#### 允许调用的 SDK 方法与导入路径

| SDK 导入路径 | 方法签名 | 用途 | 是否走 `ckfetch` 串行锁 |
| --- | --- | --- | --- |
| `migu-api-enhanced` | `queryUserInfo(pacmtoken: string)` | 30 分钟保活、启动验活、热更新验活 | **是** |
| `migu-api-enhanced` | `addSongToMyList(pacmtoken: string, playlistId: string, contentIds: string)` | 20 首分片增量入单（逗号分隔 18 位 `contentId`） | **是** |
| `migu-api-enhanced` | `searchSong(text: string, page?: number)` | 曲库匹配单步检索（固定 `page = 1`） | 否（公开只读） |
| `migu-api-enhanced` | `checkCanListen(contentIds: string)` | 批量可听性/无版权灰歌校验（逗号分隔 18 位 `contentId`） | 否（公开只读） |
| `migu-api-enhanced` | `getPacmToken(token: string)` | CLI 短信登录后用 ST `token` 换取初始 `pacmtoken` | 否（CLI 独占） |
| `migu-api-enhanced/login` | `loginPhone.getMsgCode(phone)` / `loginPhone.authn(phone, msgCode)` | CLI `auth login-sms` 交互式登录 | 否（CLI 独占） |
| `migu-api-enhanced` | `getUserMyList(pacmtoken, queryType, page, size)` / `getUserLikeList(playlistId, page, size, pacmtoken, userId)` | 仅按需辅助排障/查询自建歌单（非常规同步必需） | **是** |

> **导入与传参陷阱**：
> - 包名无 `@` scope（为 `migu-api-enhanced` 与 `migu-api-enhanced/login`），仅支持命名导入，无 `createClient`。
> - 切勿对传给 `searchSong` 等方法的查询词做手动 `encodeURIComponent`，SDK 内部 `axios` 会自动编码。
> - 调用 `addSongToMyList` 前必须过滤空串，禁止传入空字符串或尾部逗号。

#### 显式禁用清单（实测已证伪）

- **禁止调用 `getOpNum`**：源码写死 `resourceType=2021`（歌单类型），不可用于查单曲播放量。
- **禁止调用 `searchSongPC`**：实网返回裸数组 `SongItem[]`（忽略 `size`），与 SDK 类型声明失配。
- **禁止调用 `getPlaylistSong` 读取自建歌单**：无登录态实测返回空或 `199999` 系统繁忙。
- **禁止用 `checkToken` 或 `getPacmToken` 做保活刷新**：`checkToken` 走 `h5fetch` 丢弃 `Set-Cookie`，`getPacmToken` 仅消费一次性 ST `token`。
- **禁止调用 `matchPlaylist`**：无任何证据表明支持汽水链接。

#### 实测数据结构与类型修正

`src/migu/client.ts` 须在适配层内部对上游实测响应做安全窄化与类型转换：

1. **`queryUserInfo(pacmtoken)`**：
   - 返回 `{ data: { code: string, info?: string, userInfoItem?: unknown }, newPacmToken?: string }`；
   - 成功判定：`String(data?.code) === '000000'`。
2. **`addSongToMyList(pacmtoken, playlistId, contentIds)`**：
   - 返回 `{ data: { code: string, info?: string, data?: { musicListId: string, successNum: string | number, fail2LocalCheckContentIdList?: string[], fail2RepeatContentIdList?: string[] } }, newPacmToken?: string }`；
   - `successNum` 实测为**字符串**（如 `"1"`、`"0"`），适配层统一转为 `number`；
   - 重复 `contentId` 上游自动幂等跳过且返回 `code: "000000"`，重复列表位于 `fail2RepeatContentIdList`。
3. **`searchSong(text, 1)`**：
   - 返回 `{ code: string, data?: { items?: Array<{ song?: MiguSearchSong }> } }`；
   - 每首候选位于 `items[i].song`，关键字段：`contentId`（18 位）、`songName`、`singerList: Array<{ name: string }>`、`playNumDesc?: string`、`showTags?: string[]`。
4. **`checkCanListen(contentIds)`**：
   - 返回 `{ code: string, info?: string, data?: { canListenRespItemList?: Array<{ contentId: string, canListen: boolean, limitLength: boolean }> } }`。
5. **`getUserMyList(pacmtoken, 0, 1, 20)`**（若使用）：
   - 实测 `list` 与 `totalCount` 位于 `res.data` **顶层**（非 `res.data.data`）。

#### 统一超时、串行锁、Token 落盘与错误分类

- **单次上游超时**：所有咪咕调用统一施加 **15 秒**超时保护（`Promise.race` + 定时器清理，超时抛出可识别的 `UpstreamTimeoutError`）。
- **串行锁与 `newPacmToken` 落盘**：所有用户态 `ckfetch` 调用必须在 `AsyncMutex` 锁内串行执行；只要响应中 `Boolean(res.newPacmToken)` 为真（非空字符串），**立即在锁内**调用 `CredentialStore.saveAtomically(res.newPacmToken)` 落盘并触发 `onTokenRotated()` 顺延 30 分钟保活计时器；若 `newPacmToken` 为空/未返回，绝不覆写现有 `pacmtoken`。
- **错误分类规则**：
  - **瞬时错误（可重试）**：网络错误（`ECONNRESET` / `ETIMEDOUT` / `ENOTFOUND` / `EAI_AGAIN`）、15s 超时、HTTP `429` 或 `5xx`、上游明确的系统繁忙码（如 `199999`）。
  - **明确登录态失效（不可重试，立即挂起）**：对用户态 `ckfetch` 接口，HTTP 返回 `401`/`403`，或 HTTP 200 但 `data.code !== '000000'` 且非上述瞬时繁忙码（例如 `290001`、`850001`、`850003` 或 `info` 含未登录/登录超时）。

---

## 3. HTTP API 完整契约

### 3.1 通用规范与基础护栏

- **协议与监听**：纯 HTTP，监听 `HOST:PORT`（默认 `127.0.0.1:3456`）；公网 HTTPS 反代或内网穿透由外部部署环境提供。
- **请求体上限**：所有带 Body 的请求限制最大 **1 MB**（`1048576` 字节），按流式累计字节数拦截；超限立即中止读取并返回 `413 Payload Too Large`：
  ```json
  { "error": "payload_too_large" }
  ```
- **静态 Bearer 鉴权**：受保护端点要求请求头 `Authorization: Bearer <INGEST_TOKEN>`，比对须使用 `crypto.timingSafeEqual` 防止时序侧信道；缺失、格式错误或值不匹配返回 `401 Unauthorized`：
  ```json
  { "error": "unauthorized" }
  ```
- **JSON 解析错误与校验失败**：非法 JSON 或 `zod` 校验失败返回 `400 Bad Request`：
  ```json
  { "error": "invalid_request", "message": "<简要可读错误说明>" }
  ```
- **未知路由 / 不支持的方法**：返回 `404 Not Found` / `405 Method Not Allowed`（JSON 格式）。

### 3.2 `POST /api/v1/ingest/tracks`（接收源曲目上报）

- **鉴权**：必填 `Authorization: Bearer <INGEST_TOKEN>`。
- **Request Body Schema（`zod`）**：
  ```ts
  const TrackSchema = z.object({
    title: z.string().trim().min(1),
    artists: z.array(z.string().trim()),
  });

  const IngestRequestSchema = z.object({
    tracks: z.array(TrackSchema),
  });
  ```
  > 注：不设 `tracks` 数组条数上限，不做标题黑名单与时长过滤。
- **挂起态拦截**：若当前服务处于 `miguAuth === "expired"` 挂起态，**不入队、不更新防空转哈希**，输出 `ERROR` 级别结构化日志并立即返回 `503 Service Unavailable`：
  ```json
  { "error": "migu_auth_expired" }
  ```
- **空数组处理**：若 `tracks.length === 0`，静默返回 `202 Accepted`（`receivedCount: 0`, `skippedDuplicateBatch: false`），不入后台队列、不触发告警、不覆盖上次完成哈希。
- **批内去重与防空转哈希**：
  1. 对 `tracks` 做批内去重（保留首次出现顺序，去重键为规范化后的 `title` + 排序/规范化后的 `artists`）；
  2. 计算去重后曲目集合的规范化 SHA-256 哈希 `batchHash`（具体见 6.1 节）；
  3. 若 `batchHash` 命中「上次**正常完成**的批次哈希」或「当前在途批次哈希」或「当前待跑槽位批次哈希」，则不入队，直接返回 `202 Accepted` 且 `skippedDuplicateBatch: true`；
  4. 否则生成 `batchId`（格式 `YYYYMMDD-HHmmss-<4位随机十六进制>`，如 `20261214-204700-a1b2`），投递至「1 在途 + 1 最新待跑槽位」队列，毫秒级返回 `202 Accepted`。
- **成功响应（`202 Accepted`）**：
  ```json
  {
    "accepted": true,
    "batchId": "20261214-204700-a1b2",
    "receivedCount": 12,
    "skippedDuplicateBatch": false
  }
  ```
  > `receivedCount` 为本次请求接收到的原始 `tracks.length`。

### 3.3 `POST /api/v1/admin/migu-token`（远程热更新咪咕凭据）

- **鉴权**：必填 `Authorization: Bearer <INGEST_TOKEN>`（直接复用接入鉴权 Token）。
- **Request Body Schema（`zod`）**：
  ```ts
  const UpdateMiguTokenSchema = z.object({
    pacmtoken: z.string().trim().min(1),
  });
  ```
- **处理流程**：
  1. 在 `AsyncMutex` 锁内调用 `queryUserInfo(input.pacmtoken)` 验活；
  2. 若验活失败（业务码非 `000000` 或上游鉴权失败），**保留原凭据文件与内存态不变**，返回 `400 Bad Request`：
     ```json
     { "error": "invalid_migu_token", "message": "<上游 info 或失败原因>" }
     ```
  3. 若验活遇上游网络/5xx 瞬时异常，返回 `502 Bad Gateway`（`{ "error": "upstream_unavailable" }`），原凭据不变；
  4. 若验活成功：取 `effectiveToken = res.newPacmToken || input.pacmtoken`，原子写入 `credentials.json`（先备份 `.bak`），更新内存态为 `miguAuth: "ok"`，解除挂起态并重置 30 分钟保活定时器，返回 `200 OK`（**严禁在响应体或日志中回显 `pacmtoken`**）：
     ```json
     {
       "updated": true,
       "miguAuth": "ok",
       "tokenUpdatedAt": "2026-12-14T13:00:00.000Z"
     }
     ```

### 3.4 `GET /healthz`（只读健康检查）

- **鉴权**：无需鉴权（只读状态，不暴露任何敏感凭据或曲目内容）。
- **响应（`200 OK`）**：
  ```json
  {
    "status": "ok",
    "miguAuth": "ok",
    "tokenUpdatedAt": "2026-12-14T13:00:00.000Z",
    "lastSyncAt": "2026-12-14T13:05:12.345Z"
  }
  ```
  - `miguAuth`：`"ok"`（凭据有效）或 `"expired"`（缺失/损坏/已失效，处于挂起态）；
  - `status`：当 `miguAuth === "ok"` 时为 `"ok"`，当 `miguAuth === "expired"` 时为 `"degraded"`；
  - `tokenUpdatedAt`：最近一次有效 `pacmtoken` 落盘的 ISO-8601 UTC 时间戳，从未成功落盘时为 `null`；
  - `lastSyncAt`：最近一次非空同步批次正常完成的 ISO-8601 UTC 时间戳，尚未完成过同步时为 `null`。

---

## 4. 核心歌名归一化与咪咕曲库匹配算法

### 4.1 核心歌名提取规则（`extractCoreTitle(rawTitle)`）

输入为**源曲目**的 `title`（或咪咕候选的 `songName`），按以下顺序严格执行：

1. **首尾空白清理**：`const trimmed = rawTitle.trim()`。
2. **剥离成对括号及其内容**：
   - 循环或全局移除以下四种成对括号（非贪婪匹配）：
     - 半角圆括号：`(...)`
     - 全角圆括号：`（...）`
     - 半角方括号：`[...]`
     - 全角方括号：`【...】`
   - 清理多余连续空格并执行 `trim()`。
   - **空串回退保护**：若移除括号后结果为空（例如整首标题本身被括号包裹），则回退保留 `trimmed`。
3. **条件剥离连字符版本尾缀**：
   - 检查是否存在 ` - <suffix>` 或 ` — <suffix>`（连字符两侧允许空白，取最后一个连字符分隔段）；
   - **仅当** `<suffix>`（大小写不敏感）命中版本修饰词表之一时，剥离该 ` - <suffix>` 段：
     ```text
     DJ, Remix, Live, 伴奏, 翻唱, Cover, Edit, Mix, Version, Commentary
     ```
     （词表按子串/单词匹配，如 `Dj Lil Taj Remix` 命中 `DJ`/`Remix`，`Live版` 命中 `Live`）；
   - 剥离后执行 `trim()`；若剥离后为空则回退至第 2 步结果。
4. **明确不做的限制**：
   - **不做**多空格乱码尾缀清洗（Windows 采集侧已提供结构化字段）；
   - **不设**极短歌名（单字/双字）拦截；
   - **不跳过**源曲目本身为伴奏、纯音乐或解说的条目，照常提取**核心歌名**并匹配原唱正版歌曲。

### 4.2 歌手名归一化规则（`normalizeArtists(artists)`）

1. 将输入的 `artists: string[]` 每一项按分隔符 `&`、`/`、`、` 拆分为扁平数组；
2. 对每个歌手名依次执行：
   - 去除成对括号及其内容：`(...)`、`（...）`、`[...]`、`【...】`（例如 `烟(许佳豪)` → `烟`；若去括号后为空则回退原串）；
   - 转为小写（`toLowerCase()`）并移除所有空白字符；
3. 过滤空字符串以及占位歌手名 `未知艺人`；
4. 去重后返回 `string[]`。若结果为空数组，视为**无有效歌手**。

> 对咪咕候选的 `singerList[].name` 应用**完全相同**的归一化函数。

### 4.3 中文播放量解析规则（`parsePlayNumDesc(desc)`）

解析 `searchSong` 返回的 `playNumDesc`（如 `"5.0亿"`、`"1.6万"`、`"7367"`）：

1. 去除空白与千分位逗号 `,`；
2. 匹配正则 `/^(\d+(?:\.\d+)?)\s*(亿|万)?$/`：
   - 单位为 `亿`：`parseFloat(num) * 1e8`；
   - 单位为 `万`：`parseFloat(num) * 1e4`；
   - 无单位：`parseFloat(num)`；
3. 缺失、空串或不匹配正则时返回 `null`（排序时按低于任意有效数值处理，并列时保留搜索默认序）。

### 4.4 单步检索、硬过滤与三层择优流程

对每首**源曲目**执行以下确定性流程：

1. **提取检索词**：`coreTitle = extractCoreTitle(track.title)`；`sourceArtists = normalizeArtists(track.artists)`。
2. **单步检索**：固定调用一次 `searchSong(coreTitle, 1)`（单页 20 条，不做二次补搜）。若结果为空，记录 `unmatched`（原因 `empty_search`）并跳过。
3. **硬过滤阶段 A（伴奏/铃声剔除）**：
   - 遍历原始顺序候选（保留原始索引 `searchIndex` 用于最终兜底）；
   - 剔除 `contentId` 缺失/非法（非 18 位非空串）的条目；
   - 剔除 `songName` 包含以下任一关键词的候选（大小写不敏感）：
     ```text
     伴奏, 消音, 铃声, 彩铃, 纯音乐版
     ```
   - 若过滤后为空，记录 `unmatched`（原因 `filtered_accompaniment`）并跳过。
4. **硬过滤阶段 B（批量可听性校验）**：
   - 将阶段 A 剩余候选的 `contentId` 去重后合并为单次 `checkCanListen(contentIds.join(','))` 请求；
   - 按 `canListenRespItemList` 建立 `contentId -> { canListen, limitLength }` 映射；
   - **剔除规则**：明确返回 `canListen === false && limitLength === false` 的无版权灰歌一律剔除；
   - **保留规则**：`canListen === true` 或 `canListen === false && limitLength === true`（试听受限/VIP 曲目）均保留；
   - 若接口漏返回某条 `contentId` 的条目，保守视为不可听并剔除。若过滤后为空，记录 `unmatched`（原因 `no_copyright`）并跳过。
5. **同名候选池划分（防跑偏）**：
   - 定义比对键函数 `normKey(s) = extractCoreTitle(s).toLowerCase().replace(/\s+/g, '')`；
   - `targetKey = normKey(coreTitle)`；
   - 筛选满足 `normKey(candidate.songName) === targetKey` 的候选组成**同名候选池（`exactPool`）**；
   - **降级分支**：若 `exactPool` 为空，**不执行最高播放量兜底**（防止关联热歌劫持），直接取通过硬过滤的搜索结果第 1 条（最小 `searchIndex`）作为最终入单曲目并结束匹配。
6. **同名候选池三层择优**：
   - **第一层（歌手命中）**：
     - 若 `sourceArtists.length > 0`，在 `exactPool` 中筛选 `candidateArtists` 与 `sourceArtists` 存在非空交集的候选组成 `artistMatchedPool`；
     - 若 `artistMatchedPool.length > 0`，工作池收缩为 `artistMatchedPool`；否则（无命中或源曲目无有效歌手）保留完整 `exactPool`。
   - **第二层（版本纯净度优先）**：
     - 判定候选为「衍生版」当且仅当其原始 `songName`（大小写不敏感）包含以下任一词：
       ```text
       DJ, Live, Remix, 翻唱, 版
       ```
     - 若当前工作池中同时存在「原生正版（非衍生版）」与「衍生版」，则优先收缩至原生正版子集；否则保持当前工作池。
   - **第三层（最高播放量兜底）**：
     - 对当前工作池按以下稳定比较器排序并取第 1 名：
       1. `parsedPlayNum` 非 `null` 优先于 `null`；
       2. 均非 `null` 时，`parsedPlayNum` 数值从大到小；
       3. 数值相等或均为 `null` 时，按原始 `searchIndex` 从小到大（搜索默认序靠前优先）。

### 4.5 典型边界用例

| 源曲目 `title` | 源曲目 `artists` | 提取后 `coreTitle` | 预期匹配策略行为 |
| --- | --- | --- | --- |
| `春庭雪（DJ阿卓版）` | `["等什么君"]` | `春庭雪` | 剥离全角括号；在 `春庭雪` 同名池优先命中歌手 `等什么君` 的原生正版 |
| `Anaconda - Dj Lil Taj Remix` | `["Nicki Minaj"]` | `Anaconda` | 尾缀命中 `DJ`/`Remix` 被剥离；匹配 `Anaconda` 原曲 |
| `稻香（伴奏）` | `["周杰伦"]` | `稻香` | 源曲目伴奏不跳过；搜索 `稻香` 时硬剔除咪咕侧伴奏候选，入单周杰伦原唱正版 |
| `某歌` | `["烟(许佳豪)"]` | `某歌` | 歌手归一化为 `烟`，与咪咕候选 `烟` 或 `烟（许佳豪）` 精准命中 |
| `热歌名` | `["未知艺人"]` | `热歌名` | 视作无有效歌手，跳过第一层，在同名池内按原生正版 → `playNumDesc` 最高择优 |
| `(Secret)` | `[]` | `(Secret)` | 去括号后为空，触发回退保留原文 `(Secret)` |
| `某VIP热歌` | `["某歌手"]` | `某VIP热歌` | `checkCanListen` 返回 `canListen: false, limitLength: true`，保留并入单 |
| `某灰歌` | `["某歌手"]` | `某灰歌` | `checkCanListen` 返回 `canListen: false, limitLength: false`，硬剔除 |

---

## 5. 咪咕凭据持久化、高频保活与热恢复机制

### 5.1 凭据存储与原子写入规范（`src/auth/credential-store.ts`）

- **默认路径**：`~/.config/qishui-migu-sync/credentials.json`（可通过环境变量 `CREDENTIALS_PATH` 覆盖）。
- **权限要求**：父目录 `0700`，主文件与备份文件均 `0600`。
- **JSON Schema**：
  ```json
  {
    "migu": {
      "pacmtoken": "<115位左右字符串>",
      "updatedAt": "2026-12-14T13:00:00.000Z"
    }
  }
  ```
- **原子写入步骤（`saveAtomically(pacmtoken)`）**：
  1. 确保父目录存在且权限为 `0700`；
  2. 若当前 `credentials.json` 存在且内容为合法有效 JSON，先复制/写入为同目录 `credentials.json.bak`（权限 `0600`）；
  3. 在同目录写入临时文件 `credentials.json.tmp.<pid>.<rand>`（权限 `0600`），写入 UTF-8 JSON 内容后调用 `fileHandle.sync()`（`fsync`）并关闭；
  4. 调用 `fs.rename(tmpPath, mainPath)` 原子替换主文件；
  5. 记录本次落盘后的 `mtimeMs`（供文件监听区分自身写入与外部 CLI 写入）。
- **启动/加载回退规则（`load()`）**：
  1. 优先读取并校验 `credentials.json`；
  2. 若主文件损坏（JSON 解析失败或字段缺失/为空），输出 `WARN` 日志并尝试回退读取 `credentials.json.bak`；
  3. 若主文件与 `.bak` 均不存在或均损坏，返回 `null`（**不抛致命异常终止进程**）。

### 5.2 状态机与启动容错

进程维护两态登录状态机：`miguAuth: "ok" | "expired"`。

- **服务启动流程**：
  1. 校验环境变量配置（配置本身缺失/非法则直接报错退出，属部署错误）；
  2. 加载 `credentials.json`（含 `.bak` 回退）；
  3. 若加载为空，直接置 `miguAuth = "expired"`（挂起态），记录 `WARN` 日志，**继续正常启动 HTTP 服务**；
  4. 若加载到 `pacmtoken`，执行一次 `queryUserInfo(pacmtoken)` 启动验活：
     - 验活成功：若带回非空 `newPacmToken` 则立即原子落盘，置 `miguAuth = "ok"`，启动 30 分钟保活定时器；
     - 明确判定失效：置 `miguAuth = "expired"`（挂起态），记录 `ERROR` 日志，**不崩溃退出**（避免触发 `systemd` 重启风暴）；
     - 遇瞬时网络抖动：按保活重试策略重试 2 次（或记录 `WARN` 后进入保活周期），绝不崩溃退出。

### 5.3 内存串行互斥锁与 30 分钟保活（`src/auth/keepalive.ts`）

- **内存串行互斥锁（`AsyncMutex`）**：
  - 进程内所有调用 `ckfetch` 的路径——定时保活（`queryUserInfo`）、后台分片入单（`addSongToMyList`）、HTTP/CLI 热更新验活（`queryUserInfo`）——必须共用同一把 `AsyncMutex`；
  - 同一时刻最多 1 个 `ckfetch` 请求在途，彻底消除旧响应 `newPacmToken` 覆写新 Token 的竞态。
- **30 分钟滑动保活**：
  - 定时器周期默认 **30 分钟**（`MIGU_KEEPALIVE_INTERVAL_MS = 1800000`，单次 2 小时 TTL 内提供 4 次续期窗口）；
  - 每当任意 `ckfetch` 调用捕获非空 `newPacmToken` 并原子落盘成功后，**立即重置（顺延）下一次 30 分钟保活定时器**；
  - 定时保活调用 `queryUserInfo(currentToken)` 失败时的处置：
    - 瞬时网络/超时/5xx 错误：短退避重试 **2 次**，间隔分别为 **30 秒**、**2 分钟**；若重试后仍为瞬时失败，记录 `WARN` 日志并等待下一个保活周期（不立即判死）；
    - 上游明确返回未登录/失效业务码（非 `000000` 且非瞬时错误）：**立即中止重试**，置 `miguAuth = "expired"`，暂停保活定时器并输出 `ERROR` 日志。

### 5.4 双通道人工热恢复与文件自动热重载

当 `miguAuth === "expired"` 时，用户可通过以下任一方式热恢复，均**无需重启常驻进程**：

1. **通道 A（远程 HTTP）**：调用 `POST /api/v1/admin/migu-token`（详见 3.3 节）。
2. **通道 B（本地 CLI）**：
   - `node dist/cli.js auth set-token [--token <value>]`：支持命令行参数或交互式/stdin 隐藏输入 `pacmtoken`，先调用 `queryUserInfo` 验活，通过后将 `newPacmToken || input` 原子写入 `credentials.json` 并输出脱敏成功提示；
   - `node dist/cli.js auth login-sms`：交互式提示输入手机号 → 调 `loginPhone.getMsgCode(phone)` → 提示输入短信验证码 → 调 `loginPhone.authn(phone, msgCode)` 提取 `result.token`（ST）→ 调 `getPacmToken(stToken)` 提取 `pacmToken` → 调 `queryUserInfo(pacmToken)` 验活 → 原子写入 `credentials.json`。
3. **常驻进程自动热重载**：
   - 常驻进程对 `credentials.json` 所在目录启用 `fs.watch`（叠加每 10 秒 `stat.mtimeMs` 兜底轮询，防某些 Linux 文件系统/原子 `rename` 丢事件）；
   - 当检测到文件 `mtimeMs` 变化且不等于本进程最近一次写入记录，且读取到的 `pacmtoken` 与内存当前值不同时：
     - 在 `AsyncMutex` 锁内调 `queryUserInfo(fileToken)` 验活；
     - 验活通过：更新内存 `pacmtoken`（若有 `newPacmToken` 再落盘）、置 `miguAuth = "ok"`、若此前处于挂起态则解除挂起并重启 30 分钟保活定时器，输出 `INFO` 日志 `auth_reloaded_from_file`。

---

## 6. 后台队列、限流重试、日志与优雅停机

### 6.1 「1 在途 + 1 最新待跑槽位」队列与防空转哈希

由于 Windows 采集侧每次上报全量本地缓存快照，后台队列采用极简有界内存模型（不落盘状态文件）：

- **内存槽位**：
  - `activeBatch: QueuedBatch | null`（最多 1 个在途批次）；
  - `pendingBatch: QueuedBatch | null`（最多 1 个最新待跑槽位）；
  - `lastCompletedHash: string | null`（上次**正常完成**的批次哈希）。
- **规范化防空转哈希（`computeBatchHash(dedupedTracks)`）**：
  - 将批内去重后的每首曲目映射为规范字符串 `${t.title.trim()}\u0000${t.artists.map(a => a.trim()).join('\u0001')}`；
  - 按字典序排序（使顺序变化不引起误判空转，或保持去重后确定性排序）后拼接，计算 SHA-256 十六进制摘要。
- **入队规则**：
  1. 若 `batchHash` 等于 `lastCompletedHash`、`activeBatch?.hash` 或 `pendingBatch?.hash` → 返回 `202`（`skippedDuplicateBatch: true`），不入队；
  2. 若 `activeBatch === null` → 直接设为 `activeBatch` 并异步启动 Worker；
  3. 若 `activeBatch !== null` → 直接覆盖 `pendingBatch = newBatch`（丢弃旧待跑快照，记录 `INFO` 日志 `batch_pending_replaced`），仍返回 `202`（`skippedDuplicateBatch: false`）。
- **完成与中止后的哈希更新规则**：
  - **正常完成**（整批匹配与分片入单执行完毕，即使部分曲目未匹配或单曲瞬时失败跳过）：更新 `lastCompletedHash = batch.hash` 与 `lastSyncAt = new Date().toISOString()`；随后若 `pendingBatch` 非空且未停机，拉起 `pendingBatch` 为新的 `activeBatch`；
  - **因 `miguAuth === "expired"` 中途中止**：**不更新 `lastCompletedHash`**，同时**清空 `pendingBatch = null`**，确保凭据恢复后 Windows 下次推送同一快照能够完整补跑。

### 6.2 后台曲库匹配节流与 20 首分片入单（`src/sync/worker.ts`）

1. **严格串行曲库匹配（并发度 = 1）**：
   - 遍历批次内去重后的每首**源曲目**；
   - 每首开始前检查是否收到停机信号或已转入 `miguAuth === "expired"`，若是则立即中止当前批次；
   - 执行单曲匹配（`searchSong` + `checkCanListen`）；
   - **单曲重试策略**：遇瞬时错误（超时、网络异常、HTTP 5xx/429）时指数退避重试 **2 次**（间隔 **1s**、**3s**）；2 次重试仍失败则记录 `WARN` 日志并跳过该首，继续处理下一首；
   - **单曲节流**：每首处理完成后（非最后一首）休眠 **400ms ± 100ms** 随机抖动（`300ms ~ 500ms`）。
2. **批内 `contentId` 去重与分片入单**：
   - 收集整批匹配成功的 18 位 `contentId`，按首次出现顺序做批内去重（若总数为 0 则直接标记批次正常完成）；
   - 按每片 **20 首**切片，依次在 `AsyncMutex` 锁内调用 `addSongToMyList(pacmtoken, MIGU_TARGET_PLAYLIST_ID, chunk.join(','))`；
   - **片间节流**：每片调用完成后（非最后一片）休眠 **500ms**；
   - **单片重试与失效中止**：
     - 遇瞬时网络/超时/5xx 错误：重试 **2 次**（间隔 **2s**、**5s**）；仍失败则记录 `ERROR` 日志（记为该片失败，继续或按需记录，但不判登录态失效）；
     - 遇上游明确未登录/失效业务码：**立即中止剩余分片**，置 `miguAuth = "expired"`，暂停保活定时器，按 6.1 节中止规则退出批次（不更新 `lastCompletedHash` 且清空 `pendingBatch`）；
   - **批次汇总日志**：批次结束后输出单条 `INFO` 级别 `batch_completed` 日志，包含 `batchId`、`totalTracks`、`matchedCount`、`unmatchedCount`、`uniqueContentIds`、`addedCount`（累加 `Number(successNum)`）、`repeatSkippedCount`（累加 `fail2RepeatContentIdList.length`）、`durationMs`。

### 6.3 结构化日志与脱敏规范（`src/logger.ts`）

- **输出目标**：`INFO`/`DEBUG` 输出至 `stdout`，`WARN`/`ERROR` 输出至 `stderr`。
- **格式**：
  - 默认 `LOG_FORMAT=json`：单行 JSON，固定字段 `{ ts, level, event, ...fields }`（如 `batchId`、`durationMs`、`statusCode`）；
  - 可选 `LOG_FORMAT=pretty`：人类可读单行彩色/格式化文本，供本地开发调试。
- **强制脱敏**：日志序列化层对键名包含 `token`、`pacmtoken`、`authorization`、`cookie`、`password`、`secret` 的字段统一替换为 `"[REDACTED]"`，严禁输出任何明文 `pacmtoken` 或 `INGEST_TOKEN`。

### 6.4 优雅停机（`SIGTERM` / `SIGINT`）

收到 `SIGTERM` 或 `SIGINT` 后按以下顺序执行（幂等防重入）：

1. 标记 `shuttingDown = true`，输出 `INFO` 日志 `shutdown_started`；
2. 调用 `httpServer.close()` 停止接收新 HTTP 连接；
3. 停止 30 分钟保活定时器与 `credentials.json` 文件监听器；
4. 清空 `pendingBatch = null`，不再拉起新批次；通知正在运行的 Worker 在当前曲目/分片边界后停止；
5. **关键保护**：等待当前在途的 `AsyncMutex` 持锁任务（在途 `ckfetch` 调用及随后的 `credentials.json` 原子落盘）完成，最长宽限 **15 秒**；
6. 在 15 秒内全部完成则输出 `INFO` 日志 `shutdown_completed` 并以退出码 `0` 退出；超时则输出 `WARN` 日志 `shutdown_timeout_forced` 并以退出码 `1` 强制退出。

---

## 7. 配置清单与 Linux `systemd` 部署规格

### 7.1 环境变量清单（支持 `.env`）

| 变量名 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `INGEST_TOKEN` | `string` (min 16 建议) | **是** | — | HTTP 接入与热更新端点共用的静态 Bearer Token |
| `MIGU_TARGET_PLAYLIST_ID` | `string` (数字串) | **是** | — | 咪咕自建**目标歌单** ID（`musicListId`，如 `237996173`） |
| `HOST` | `string` | 否 | `127.0.0.1` | HTTP 监听地址（公网暴露请前置 Nginx/Caddy TLS 反代或走 Tailscale） |
| `PORT` | `number` | 否 | `3456` | HTTP 监听端口 |
| `CREDENTIALS_PATH` | `string` | 否 | `~/.config/qishui-migu-sync/credentials.json` | 咪咕动态凭据持久化路径 |
| `MIGU_KEEPALIVE_INTERVAL_MS` | `number` | 否 | `1800000` | 保活定时器间隔（毫秒，默认 30 分钟，须 `< 7200000`） |
| `UPSTREAM_TIMEOUT_MS` | `number` | 否 | `15000` | 咪咕上游单次请求超时（毫秒，默认 15 秒） |
| `LOG_LEVEL` | `debug\|info\|warn\|error` | 否 | `info` | 日志输出级别 |
| `LOG_FORMAT` | `json\|pretty` | 否 | `json` | 日志输出格式 |

### 7.2 Linux `systemd` Unit 模板（`deploy/qishui-migu-sync.service`）

```ini
[Unit]
Description=Qishui to Migu Incremental Playlist Sync Service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=kilome
WorkingDirectory=/home/kilome/projects/1111
EnvironmentFile=/home/kilome/projects/1111/.env
ExecStartPre=/usr/bin/env node /home/kilome/projects/1111/scripts/check-deps.mjs
ExecStart=/usr/bin/env node /home/kilome/projects/1111/dist/index.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=20
KillSignal=SIGTERM
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

> 注：`TimeoutStopSec=20` 略大于应用内 15 秒优雅停机宽限，确保在途 `ckfetch` 与 `credentials.json` 原子落盘有充足时间完成而不被 `SIGKILL` 强杀。

### 7.3 首次上线与初始化步骤

1. 构建本地咪咕 SDK：`cd ../miguMusic-api-enhanced && pnpm install && pnpm run build`；
2. 构建本服务：`pnpm install && pnpm run check:deps && pnpm run build`；
3. 复制 `.env.example` 为 `.env`（权限 `0600`），填入 `INGEST_TOKEN` 与 `MIGU_TARGET_PLAYLIST_ID`；
4. 初始化咪咕凭据（二选一）：
   - `pnpm run cli -- auth set-token`（粘贴已有 `pacmtoken`）；
   - `pnpm run cli -- auth login-sms`（交互式短信登录）；
5. 安装并启动 `systemd` 服务，执行 `curl -s http://127.0.0.1:3456/healthz` 确认返回 `{"status":"ok","miguAuth":"ok",...}`。

---

## 8. 验收准则

### 8.1 单元测试验收（全量自动化，零外网依赖）

1. **核心歌名与歌手归一化**：
   - 覆盖圆括号/方括号/全角括号剥离、全括号标题回退原文、连字符版本词（命中词表剥离 vs 非版本词保留如 `A - B`）、`烟(许佳豪)` 去括号、多歌手 `&`/`/`/`、` 拆分、`未知艺人` 与空数组归为无有效歌手。
2. **播放量解析与曲库匹配算法**：
   - 覆盖 `"5.0亿"` / `"1.6万"` / `"7367"` / 空串 / 非法串解析；
   - 验证伴奏/消音/铃声/彩铃/纯音乐版硬剔除；
   - 验证 `checkCanListen` 剔除 `canListen: false && limitLength: false` 且保留 `canListen: false && limitLength: true`（VIP）；
   - 验证同名候选池防跑偏（高播放量无关热歌不能劫持同名原曲；无同名候选时退化取硬过滤后第 1 条）；
   - 验证三层择优顺序：歌手命中 → 原生正版优先 → `playNumDesc` 最高 → 搜索默认序兜底。
3. **凭据原子写与互斥锁**：
   - 验证写入后目录权限 `0700`、文件与 `.bak` 权限 `0600`；
   - 验证主文件损坏时自动回退读取 `.bak`；主文件与 `.bak` 均缺失/损坏时返回 `null` 不抛错；
   - 验证 `AsyncMutex` 在并发发起多个 `ckfetch` 调用时严格串行执行，后完成的旧调用不会覆写新 Token。
4. **队列与防空转哈希**：
   - 验证「1 在途 + 1 最新待跑槽位」在途期间多次上报仅保留最新快照；
   - 验证重复快照命中 `lastCompletedHash` / `activeBatch.hash` / `pendingBatch.hash` 时返回 `skippedDuplicateBatch: true`；
   - 验证因 `migu_auth_expired` 中途中止时不更新 `lastCompletedHash` 且清空 `pendingBatch`。

### 8.2 集成测试验收（Mock 咪咕适配层 + 真实本地 HTTP/文件系统）

1. **HTTP 契约与护栏**：
   - 校验缺失/错误 Bearer Token 返回 `401`，非法 JSON/缺字段返回 `400`，请求体 `> 1 MB` 返回 `413`，空数组 `tracks: []` 静默返回 `202`；
   - 校验日志输出不含任何明文 `pacmtoken` 与 `INGEST_TOKEN`。
2. **启动容错、挂起态与双通道热恢复**：
   - 缺失 `credentials.json` 启动服务不崩溃，`GET /healthz` 返回 `status: "degraded", miguAuth: "expired"`，`POST /api/v1/ingest/tracks` 返回 `503`（`migu_auth_expired`）；
   - 通过 `POST /api/v1/admin/migu-token` 提交无效 token 返回 `400` 且保持挂起态；提交有效 token 返回 `200`，`GET /healthz` 恢复 `ok`，随后上报返回 `202` 并完成入单；
   - 模拟 CLI 外部原子写入新 `credentials.json`，验证常驻进程无需重启自动热重载并解除挂起态。
3. **节流重试与分片入单**：
   - 构造 45 首已匹配去重曲目，验证按 `20 + 20 + 5` 三片调用 `addSongToMyList`；
   - 模拟单曲 2 次瞬时 503 后成功、单曲 3 次超时跳过不中断整批、分片中途返回未登录业务码立即中止剩余分片并转挂起态。
4. **优雅停机**：
   - 在 `ckfetch` 模拟耗时 1 秒且尚未落盘时发送 `SIGTERM`，验证进程等待该次落盘完成后才以退出码 `0` 退出且 `credentials.json` 已更新。

### 8.3 端到端实网冒烟验收

1. 在 Linux 宿主机按 7.3 节完成构建与初始化，确认 `GET /healthz` 为 `ok`；
2. 使用真实 Windows 采集脚本或 `curl` 推送 3~5 首真实**源曲目**（含带 `（DJ版）` 后缀与已存在于目标歌单的曲目），确认：
   - HTTP 毫秒级返回 `202 Accepted`；
   - 日志完整记录匹配过程、20 首分片入单、`successNum` 与 `fail2RepeatContentIdList`；
   - 咪咕**目标歌单**成功增量新增曲目且无重复条目；
   - `credentials.json` 的 `updatedAt` 已随 `newPacmToken` 自动刷新；
3. 重复推送相同快照，确认返回 `202` 且 `skippedDuplicateBatch: true`，未发起多余咪咕搜索；
4. 持续运行超过 2.5 小时（跨越单次 2 小时 `pacmtoken` TTL），确认 30 分钟定时保活持续成功且 `GET /healthz` 保持 `miguAuth: "ok"`。
