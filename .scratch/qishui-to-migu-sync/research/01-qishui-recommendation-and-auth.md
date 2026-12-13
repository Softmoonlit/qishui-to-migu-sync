# 调研报告：汽水音乐推荐源接口与登录态机制

> 对应调研工单：[01-research-qishui-recommendation-and-auth.md](file:///home/kilome/projects/1111/.scratch/qishui-to-migu-sync/issues/01-research-qishui-recommendation-and-auth.md)
> 调研对象：`/home/kilome/projects/qishui-api` 本地一手源码、单元测试、Smoke 脚本与设计文档（未发起真实外网请求）
> 领域词汇遵循：[GLOSSARY.md](file:///home/kilome/projects/1111/GLOSSARY.md)

---

## 核心结论摘要

1. **推荐源选型事实**：
   - `/daily/mix`（上游 `POST /luna/feed/song-tab`）在当前 `qishui-api` 中仅使用静态头 `User-Agent: Luna/19.1.0 Android` 裸调（无设备/签名/风控签名参数与完整 App 上下文），且默认入参仅在 `query.body` 中生效；上游会在业务响应体中返回 `status_code: 1000006`（`ERR_REQUEST_FORBIDDEN`），源码将其显式判定为 `supported_without_app_context: false`。
   - **当前可直接产出单曲流且已验证可达的推荐源组合**为：`/radio/list`（底层 `POST /luna/discover`）+ `/radio/tracks`（`POST /luna/feed/radio/tracks`），以及 `/recommend/playlist`（底层 `POST /luna/discover/mix`）+ `/playlist/detail`（`POST /luna/playlist/detail`）。其中 `/radio/tracks` 每次可拉取最多 `50` 首单曲（`config.maxPageSize`），属于流式单曲推荐；`/playlist/detail` 可无 `50` 上限限制拉取歌单内**源曲目**。
   - `/playlist/feed/media`（`/luna/feed/playlist-media`）和 `/feed/listen/video`（`/luna/feed/listen-video`）虽已实现标准化输出，但能力矩阵与 `live-smoke.js` 均标记为 `auth: true, app_context: true`，在无完整 App 上下文时可能被上游拒绝。

2. **源曲目元数据完整度**：
   - 经 `normalizeFeedItem` -> `normalizeTrack`（`src/normalizers.js#L19-L57`）标准化后，每条曲目项直接包含 `track.id`（即 `track_id`）、`track.name`（歌名）、`track.artists[].name`（歌手数组）、`track.album.name`（专辑名）、`track.media_type`（默认为 `'track'`）以及外层 `item.type`。
   - 对比 `/h5/seo/track` 与 `/song/detail`（`src/qishuiClient.js#L920-L964`）可见，其返回的核心元数据同样仅是 `track_id`、`name`、`artists`、`album`（外加 `audio_url`、`lyric`）。因此**常规情况下无需二次调用 `/song/detail` 或 `/h5/seo/track`**，即可直接获取用于跨平台**曲库匹配**所需的「歌名 + 歌手 + 专辑」元数据；仅当需过滤纯视频/UGC 内容或遇到个别条目字段缺失时再做过滤或兜底补全。

3. **`QishuiClient` 进程内直调与登录契约（关键陷阱）**：
   - 必须通过解构导入 `const { QishuiClient } = require('/home/kilome/projects/qishui-api/src/qishuiClient')`（`src/qishuiClient.js#L1079-L1081`）。
   - **扫码登录强状态约束**：`authQrcode()` 会将上游 `get_qrcode` 返回的 `Set-Cookie`（如 `passport_csrf_token`）缓存在实例字段 `this.authQrcodeCookieHeaders`（`Map`）中，并在 `authQrcodeStatus({ token })` 时回传给上游，因此**同一次扫码的获取二维码与状态轮询必须复用同一个 `QishuiClient` 实例**；且上游当前要求使用已登录的「抖音 APP」扫码（`README.md#L141`）。轮询确认后，仅从 `Set-Cookie` 提取 `sessionid` 返回于 `result.auth.sessionid`，不提取其他 Cookie 键值，也不持久化。
   - **`context.cookie` vs `query.sessionid` 割裂（极易踩坑）**：`QishuiClient` 中只有账号/视频/下载 URL 类方法（`authMe`、`mePlaylists`、`meCollectionMixed`、`videoDetail`、`downloadUrl`）会读取 `query.sessionid`；**所有推荐与 Feed 接口（`discover`、`discoverMix`、`recommendPlaylists`、`playlistDetail`、`radioList`、`radioTracks`、`feedMode`、`dailyMix`、`playlistRelatedMedia`、`playlistFeedMedia`、`feedListenVideo`）均只读取第二个参数 `context.cookie`，完全忽略 `query.sessionid`**！因此进程内直调推荐接口或账号接口时，**应统一传递 `context = { cookie: 'sessionid=xxx;' }`**。
   - **会话过期判定与续期**：`requestJson` 仅在 HTTP 状态非 `2xx` 时抛出 `UpstreamError`（`code: 50200`）；对 HTTP 200 但业务 JSON 返回错误码的场景（如登录态失效返回空列表或非 0 `status_code`），`QishuiClient` 均**不会抛异常**。源码中**没有任何自动续期或刷新 Token 机制**，过期后必须通过**告警通知**人工重新扫码。

---

## 一、候选推荐接口全貌与限制

### 1.1 上游 Host、请求头与全局分页配置

- **上游域名配置**（[config.js](file:///home/kilome/projects/qishui-api/src/config.js#L1-L52)、[qishuiClient.js](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L388-L394)）：
  - `lunaApiHost`：默认 `https://beta-luna.douyin.com`（环境变量 `QISHUI_LUNA_API_HOST`）。
  - `pcApiHost`：默认 `https://api.qishui.com`（环境变量 `QISHUI_PC_API_HOST`）。
  - `requestTimeoutMs`：默认 `15000` ms（环境变量 `QISHUI_REQUEST_TIMEOUT_MS`）。
  - `maxPageSize`：默认 `50`（环境变量 `QISHUI_MAX_PAGE_SIZE`）。
- **请求封装与请求头构造**（[qishuiClient.js](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L396-L474)）：
  - `postLuna(path, payload = {}, context = {})`（`#L439-L446`）：向 `${this.lunaApiHost}${path}` 发起 `POST` JSON 请求，调用 `appHeaders(context.cookie)`（`#L396-L402`）：
    - `User-Agent: 'Luna/19.1.0 Android'`
    - `Content-Type: 'application/json; charset=utf-8'`
    - 仅当 `context.cookie` 为真值时附加 `Cookie: context.cookie`。
    - **注意**：`appHeaders` **不附带**任何设备标识（`device_id`、`iid`、`aid`）或签名头（`X-Helios`、`X-Medusa`）。
  - `getPc(path, query = {}, context = {})` / `postPc(...)`（`#L457-L474`）：向 `${this.pcApiHost}${path}` 发起请求，调用 `pcHeaders(context.cookie)`（`#L404-L412`）：
    - `User-Agent: 'LunaPC/3.0.0(290101097)'`
    - 可选 `X-Helios`（`config.xHelios`）、`X-Medusa`（`config.xMedusa`）、`Cookie`（`context.cookie`）。
- **`count` 校验与截断机制**（[qishuiClient.js](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L21-L23)、[ids.js](file:///home/kilome/projects/qishui-api/src/ids.js#L10-L28)）：
  - `boundedPositiveInt(value, fallback, name)` 调用 `ids.js` 的 `boundedPositiveInt(value, fallback, config.maxPageSize, name)`：
    - 传入 `0`、负数或非数字时直接抛出 `ValidationError`（`status: 400, code: 40000`）；
    - 超过 `config.maxPageSize`（默认 `50`）时**静默截断**为 `Math.min(parsed, 50)`（如 `test/smoke.test.js#L248-L271, L341-L398` 验证）。
  - 例外：`playlistDetail` 使用 `optionalPositiveInt(query.count, 20, 'count')`（`qishuiClient.js#L613`），仅要求正整数，**不受 `50` 上限截断**。

### 1.2 候选推荐接口逐项对照表

| 路由 / 方法 | 上游 Host 与路径 | 能力矩阵 (`capabilities.js`) | 入参规范 | 分页与 `count` 限制 | Cookie (`sessionid`) 透传方式 | 实测可用性记录 (`README.md` / `live-smoke.js`) |
|---|---|---|---|---|---|---|
| `/discover`<br>`discover()` | `POST /luna/discover`<br>(`lunaApiHost`) | `auth: false`<br>`app_context: false`<br>(`#L9`) | `first_request` (bool)<br>`ab_param` (any)<br>(`qishuiClient.js#L572-L579`) | 无分页、无 `count` | 仅透传 `context.cookie` | **已验证可达**（`README.md#L15`） |
| `/discover/mix`<br>`discoverMix()` | `POST /luna/discover/mix`<br>(`lunaApiHost`) | `auth: false`<br>`app_context: false`<br>(`#L10`) | `block_type`, `sub_channel_id`, `cursor`, `count`, `session_id`, `feed_discover_extra`, `ab_param` (`#L581-L593`) | `cursor` 字符串游标；仅传 `count` 时校验 `[1, 50]`（默认 `10`）；返回上游原始 `has_more` / `next_cursor` / `session_id` | 仅透传 `context.cookie` | **已验证可达**（`README.md#L16`） |
| `/recommend/playlist`<br>`recommendPlaylists()` | 复用 `discoverMix()`<br>`POST /luna/discover/mix` | `auth: false`<br>`app_context: false`<br>(`#L5`) | 同 `discoverMix()` (`#L595-L604`) | 同 `discoverMix()`；标准化输出 `has_more`, `next_cursor`, `session_id` | 仅透传 `context.cookie` | **已验证可达**，仅提取歌单列表，不含单曲（`README.md#L17`, `live-smoke.js#L119-L125`） |
| `/playlist/detail`<br>`playlistDetail()` | `POST /luna/playlist/detail`<br>(`lunaApiHost`) | `auth: false`<br>`app_context: false`<br>(`#L6`) | `id` / `playlist_id` / `url`（必填）；`playlist_type`, `cursor`, `count` (`#L606-L617`) | `cursor` 字符串游标；`count` 仅传时校验正整数（默认 `20`，**无 50 上限截断**）；输出 `next_cursor`, `session_id`（外层无 `has_more`，见 `raw`） | 仅透传 `context.cookie` | **已验证可达**（`README.md#L18`, `live-smoke.js#L136-L138`） |
| `/playlist/feed/media`<br>`playlistFeedMedia()` | `POST /luna/feed/playlist-media`<br>(`lunaApiHost`) | `auth: true`<br>`app_context: true`<br>(`#L8`) | 优先读 `query.body` 否则读 `query`：`playlist_id`（必填）, `playlist_type` (0), `count`, `cursor`, `feed_session_id`, `server_session_id`, `played_media` (`[]`), `feed_extra` (`{}`) (`#L709-L733`) | `cursor` + `feed_session_id` + `server_session_id` + `played_media`；`count` 默认 `10`、上限 `50`；输出 `has_more`, `feed_session_id`, `server_session_id` | 仅透传 `context.cookie`（注：虽然调用了 `redactInboundCredentials` 对 `query.sessionid` 脱敏，但**发请求时不会读取 `query.sessionid`**） | 静态逆向确认端点，标注 `requiresAppContext: true`（`live-smoke.js#L139-L142`） |
| `/playlist/related/media`<br>`playlistRelatedMedia()` | `POST /luna/playlist/related_media`<br>(`lunaApiHost`) | `auth: true`<br>`app_context: true`<br>(`#L7`) | `playlist_id`（必填）, `playlist_type` (0), `req_count` / `count`, `first_req_time`, `played_media`, `feed_extra`, `limited_free_scene`, `selected_boost` (`#L692-L707`) | `req_count` 默认 `10`、上限 `50`；无游标封装；原样返回 `response.body` | 仅透传 `context.cookie` | 端点存在，通常需登录态或 App 上下文（`README.md#L26`） |
| `/radio/list`<br>`radioList()` | 复用 `discover()`<br>`POST /luna/discover` | `auth: false`<br>`app_context: false`<br>(`#L14`) | 同 `discover()` (`#L649-L655`) | 无分页、无 `count`；从 `discover_feed_radio` 块提取 `{ id, name, type, raw }`（`normalizers.js#L80-L95`） | 仅透传 `context.cookie` | **已验证可达**（`README.md#L20`） |
| `/radio/tracks`<br>`radioTracks()` | `POST /luna/feed/radio/tracks`<br>(`lunaApiHost`) | `auth: false`<br>`app_context: false`<br>(`#L15`) | `radio_id` / `id`（必填）, `count`, `cursor` (`#L657-L671`) | `cursor`（默认 `''`）；`count` 默认 `10`、上限 `50`；标准化返回 `{ items, has_more, upstream }`（外层未提取 `next_cursor`，若需看 `upstream`） | 仅透传 `context.cookie` | **已验证可返回推荐歌曲 Feed**（`README.md#L21`） |
| `/feed/mode`<br>`feedMode()` | `POST /luna/feed/mode`<br>(`lunaApiHost`) | `auth: false`<br>`app_context: false`<br>(`#L11`) | **忽略所有入参**，硬编码发送 `{}` (`#L673-L676`) | 无分页、无 `count`；原样返回 `response.body` | 仅透传 `context.cookie` | 已验证可返回模式数据（`README.md#L22`），用于模式配置而非单曲流 |
| `/feed/mode/guidance`<br>`feedModeGuidance()` | `POST /luna/feed/mode/guidance`<br>(`lunaApiHost`) | `auth: false`<br>`app_context: false`<br>(`#L12`) | **忽略所有入参**，硬编码发送 `{}` (`#L678-L681`) | 无分页、无 `count`；原样返回 `response.body` | 仅透传 `context.cookie` | 已验证可达（`README.md#L23`） |
| `/daily/mix`<br>`dailyMix()` | `POST /luna/feed/song-tab`<br>(`lunaApiHost`) | `auth: true`<br>`app_context: true`<br>(`#L13`) | 仅读取 `query.body`（`isPlainObject` 才透传），否则发 `{}` (`#L683-L690`)；直接传 `{ count: 5 }` 会发 `{}` | 代码层未封装 `count` / `cursor` | 仅透传 `context.cookie` | 端点存在，裸调通常返回 `ERR_REQUEST_FORBIDDEN`（`1000006`）（`README.md#L25`） |
| `/feed/listen/video`<br>`feedListenVideo()` | `POST /luna/feed/listen-video`<br>(`lunaApiHost`) | `auth: true`<br>`app_context: true`<br>(`#L16`) | 优先读 `query.body` 否则读 `query`：`count`, `cursor`, `played_media`, `feed_extra` (`#L735-L751`) | `cursor`（默认 `''`）、`played_media`；`count` 默认 `10`、上限 `50`；输出 `{ items, has_more, upstream }` | 仅透传 `context.cookie`（仅对 `query.sessionid` 脱敏，不发送） | App 逆向确认端点，可能需要 App 上下文（设计文档 `#L55-L57`） |

> 补充对比：个人账号收藏接口 `/me/collection/mixed`（`GET /luna/pc/me/collection/mixed`，[qishuiClient.js#L560-L570](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L560-L570)）与 `/me/playlists`（`GET /luna/pc/me/playlist`，`#L544-L558`）走 `pcApiHost` 与 `pcHeaders`，强制校验 `sessionCookie(query, context)`，产出的是用户已收藏内容而非个性化推荐流，且其中 `mePlaylists` 硬编码传递了 `aid`/`iid`/`version_code` 但**未将 `query.cursor` / `query.count` 传给上游**（尽管 `openapi.json#L1489-L1495` 声明了这两个参数）。

### 1.3 `/daily/mix` 返回 `1000006` / `ERR_REQUEST_FORBIDDEN` 的源码原因与触发细节

综合源码、测试与设计文档的直接证据：

1. **错误码判断位置**：[src/qishuiClient.js#L683-L690](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L683-L690)：
   ```js
   async dailyMix(query = {}, context = {}) {
     const payload = query.body && typeof query.body === 'object' ? query.body : {}
     const response = await this.postLuna('/luna/feed/song-tab', payload, context)
     return {
       supported_without_app_context: response.body?.status_code !== 1000006,
       upstream: response.body,
     }
   }
   ```
   - 由于 `requestJson`（[src/http.js#L70-L76](file:///home/kilome/projects/qishui-api/src/http.js#L70-L76)）在 HTTP 非 `2xx` 时会直接抛出 `UpstreamError`，代码能执行到 `response.body?.status_code !== 1000006` 说明上游在 **HTTP 200** 响应的业务 JSON 体中返回了 `status_code: 1000006`（对应 `README.md#L25` 中记录的 `ERR_REQUEST_FORBIDDEN`）。
2. **为何触发 `1000006`**：
   - **缺少 App 上下文与签名/设备信息**：`postLuna`（`qishuiClient.js#L396-L402, L439-L446`）仅携带 `User-Agent: Luna/19.1.0 Android`、`Content-Type: application/json; charset=utf-8` 与可选 `Cookie`，完全没有汽水 App 客户端的设备指纹、Query 公共参数（`aid`/`iid`/`device_id`/`version_code`）、以及风控/签名请求头（对比 `openapi.json#L436`：“DailyMix 主推荐流，裸调可能被上游拒绝”；`README.md#L25`：“端点存在，裸调通常返回 `ERR_REQUEST_FORBIDDEN`”）。
   - **能力与设计文档定性**：
     - [src/capabilities.js#L13](file:///home/kilome/projects/qishui-api/src/capabilities.js#L13) 将 `/daily/mix` 标记为 `auth: true, app_context: true`。
     - [2026-05-10-qishui-api-expansion-design.md#L57,L162](file:///home/kilome/projects/qishui-api/docs/superpowers/specs/2026-05-10-qishui-api-expansion-design.md#L57-L162) 明确说明：*“对可能需要 App 上下文的接口，在上游返回 forbidden 或上下文错误时，响应中标记 `requires_app_context: true`，不伪造成功结果”*、*“App 上下文不足导致 forbidden”*。
     - [test/live-smoke.js#L148-L152,L160](file:///home/kilome/projects/qishui-api/test/live-smoke.js#L148-L160) 在调用 `client.dailyMix({ count: 5 })` 时，若 `supported_without_app_context === false` 则将其标记为 `{ ok: false, requires_app_context: true }` 并排除在 `hardFailures` 之外。
   - **进程内参数构造陷阱**：此外，在 `dailyMix(query, context)` 中若直接传 `client.dailyMix({ count: 5 })`，由于代码只读取 `query.body`（`L684`），实际发给 `/luna/feed/song-tab` 的 payload 会变成空对象 `{}`（`live-smoke.js#L148` 即如此调用）。即使传入 `query.body` 与 `context.cookie`，由于 `postLuna` 缺失 App 签名与上下文，仍可能被上游以 `1000006` 拒绝。

---

## 二、推荐接口返回曲目元数据完整度分析

### 2.1 `normalizers.js` 标准化输出字段结构

在推荐流与歌单中直接产出**源曲目**的方法有三个，分别对应以下标准化路径：

1. **`radioTracks`（`radio_tracks`）与 `playlistDetail`（`playlist_detail`）**：
   - 使用 `normalizeFeedItem(item)`（[src/normalizers.js#L46-L57](file:///home/kilome/projects/qishui-api/src/normalizers.js#L46-L57)），通过 `unwrapTrackFromResource(item)`（`#L42-L44`）按顺序尝试解包：
     `resource?.entity?.track_wrapper?.track || resource?.entity?.track || resource?.track || null`。
   - 标准化输出结构：
     ```js
     {
       id: String,                    // item.id || track.id || ''
       type: String,                  // item.type || track?.media_type || ''
       track: {                       // 若无 track 实体则为 null
         id: String,                  // track_id，来自 track.id
         name: String,                // 歌名，来自 track.name || track.trackName || ''
         duration: Number,            // track.duration ?? track.duration_ms ?? 0
         vid: String,                 // track.vid || ''
         media_type: String,          // track.media_type || 'track'  <-- 注意默认回退为 'track'
         album: {                     // 注：因 L21 const album = track.album || {}，此处恒为对象而非 null
           id: String,
           name: String,              // 专辑名，album.name || ''
           cover_url: String,
           release_date: any | null,
         },
         artists: [                   // Array<NormalizedArtist>
           {
             id: String,
             name: String,            // artist.name || artist.simple_display_name || artist.user_info?.nickname || ''
             avatar_url: String,
             raw: Object,
           }
         ],
         stats: Object,
         raw: Object,
       } | null,
       recommend_reason: any | null,
       predict_info: any | null,
       raw: Object,
     }
     ```
2. **`playlistFeedMedia` 与 `feedListenVideo`**：
   - 使用 `normalizeMediaFeedItem(item)`（[src/qishuiClient.js#L49-L58](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L49-L58)），在 `normalizeFeedItem(item)` 基础上额外解析 `video = normalizeVideo(item?.entity?.video || item?.entity?.ugc_video || item?.video || item?.ugc_video)`（[src/normalizers.js#L108-L118](file:///home/kilome/projects/qishui-api/src/normalizers.js#L108-L118)）。
   - 若存在有效视频 ID，则附加 `normalized.video = { id, title, cover_url, duration, media_type, raw }`（其中 `media_type` 默认回退 `'ugc_video'`），并在 `!normalized.type` 时设 `normalized.type = 'video'`。
3. **未经过曲目标准化的推荐接口**：
   - `discover`、`discoverMix`、`feedMode`、`feedModeGuidance`、`dailyMix`、`playlistRelatedMedia` 均直接返回上游原始 JSON（其中 `recommendPlaylists` 仅调用 `extractPlaylistsFromDiscoverMix` 提取歌单概要 `{ id, title, type, description, cover_url, count_tracks, raw }`，不含单曲）。

### 2.2 音频曲目 vs 视频 / UGC 内容区分度

- **外层类型标识与实体分离**：
  - 当资源为标准音乐曲目时：`item.track` 非空且 `item.track.id` 非空，外层 `item.type` 来自上游 `item.type || track?.media_type`（如 `test/smoke.test.js#L938-L955` 中 `type: 'track'`），`item.track.media_type` 为上游值或默认 `'track'`。
  - 当资源为视频或 UGC 视频时：
    - 在 `normalizeMediaFeedItem`（`playlistFeedMedia`、`feedListenVideo`）中，会解析出 `item.video` 对象（`item.video.media_type` 来自 `video.media_type || video.type || 'ugc_video'`），且若无关联 `track` 则 `item.track === null`、外层 `item.type` 为上游类型或 `'video'`。
    - **边界注意**：在 `radioTracks` 与 `playlistDetail` 中使用的是 `normalizeFeedItem` 而非 `normalizeMediaFeedItem`，若上游在该流中下发了纯视频/UGC 资源且无 `track` 字段，标准化结果中**不会生成 `item.video` 属性**，但 `item.track` 会是 `null`、外层 `item.type` 保留上游 `item.type`（如非 `'track'`）且原始实体仍在 `item.raw` 中。
    - **不能用 `track.vid` 区分视频**：在 `routerData.js#L129` 与 `normalizers.js#L26` 中可见，普通音乐曲目自身也可能带有 `vid` 字段（用于播放媒体标识），因此判断是否为纯音乐曲目应依据：`Boolean(item.track?.id)`、`!item.video`（在 media feed 中），以及 `item.type === 'track'`（或非 `'video'` / `'ugc_video'`）。

### 2.3 是否需要二次调用 `/song/detail` 或 `/h5/seo/track` 补全字段？

对照源码中的 `/h5/seo/track` 与 `/song/detail` 实现（[src/qishuiClient.js#L920-L964](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L920-L964)）：
- 当传入 `track_id` 调用 `songDetail` 时，其内部直接调用 `h5SeoTrack`（`GET /luna/h5/seo_track`）+ `formatH5SeoTrack`（`#L943-L964`），仅提取：
  - `track_id`
  - `name`
  - `artists`: `[{ id, name }]`
  - `album`: `{ id, name }`
  - `audio_url`、`lyric`、`raw`
- **结论**：
  1. `formatH5SeoTrack` 提供的曲目基础元数据（`track_id`、`name`、`artists`、`album`）**并未超出** `normalizeTrack`（`src/normalizers.js#L19-L40`）的字段覆盖范围；相反，`normalizeTrack` 还额外保留了 `duration`、`media_type`、`album.cover_url`、`album.release_date`、`artists[].avatar_url` 等字段。
  2. 根据 `test/smoke.test.js#L937-L955` 所验证的上游 Feed 结构，`entity.track_wrapper.track` 已包含完整的 `id`、`name`、`artists`、`album`。
  3. 因此，从 `radioTracks`、`playlistDetail` 或 `playlistFeedMedia` 采集到有效 `item.track` 时，**无需二次调用 `/song/detail` 或 `/h5/seo/track` 即可获得跨平台曲库匹配所需的完整「歌名 + 歌手 + 专辑」元数据**。仅当个别上游曲目出现 `track.name` 为空或 `track.artists` 为空数组时，才需要以 `track.id` 调用 `/h5/seo/track`（或 `/track/detail`）作按需兜底补全。

---

## 三、`QishuiClient` 进程内直调与登录契约

### 3.1 引入与实例化契约

- 模块导出为具名对象 `{ QishuiClient }`（[src/qishuiClient.js#L1079-L1081](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L1079-L1081)）：
  ```js
  const { QishuiClient } = require('/home/kilome/projects/qishui-api/src/qishuiClient')
  const client = new QishuiClient({ timeoutMs: 15000 }) // 可选 lunaApiHost, pcApiHost, musicShareHost, timeoutMs
  ```
- 构造函数在每个实例上维护 `this.authQrcodeCookieHeaders = new Map()`（`#L393`），用于串联一次扫码登录流程的 CSRF Cookie。
- 注意：`qishuiClient.js` 顶层 `require('./config')` 会读取 `process.env`（但不自动执行 `dotenv.config()`，后者仅在 `server.js#L1` 中调用）。

### 3.2 扫码登录完整数据流（`authQrcode` -> `authQrcodeStatus`）

1. **生成二维码：`await client.authQrcode()`**（`qishuiClient.js#L498-L512`）：
   - 请求 `GET https://api.qishui.com/passport/web/get_qrcode/`（不带登录 Cookie，UA 为 Chrome Web UA），Query 使用固定常量 `PASSPORT_FIXED`（`aid: '386088'`, `passport_jssdk_version: '2.4.13'`, `passport_jssdk_type: 'normal'`, `is_from_ttaccountsdk: '1'`, `next: 'https://api.qishui.com'`, `need_logo: 'false'`, `need_short_url: 'false'`, `is_new_login: '1'`，`#L131-L143`）。
   - 调用 `normalizeAuthQrcodeBody(response.body)`（`#L149-L162`）返回：
     `{ ...body, token, qrcode, qrcode_index_url, expire_time, web_name, copywriting, scan_app }`。
     - `qrcode`：二维码图片（如 Base64 data URI 或图像串，见 `test/smoke.test.js#L550`）。
     - `qrcode_index_url`：二维码索引链接。
     - `scan_app`：当 `copywriting` 包含 `'抖音'` 时为 `'douyin'`；[README.md#L141](file:///home/kilome/projects/qishui-api/README.md#L141) 明确提示当前上游要求使用已登录的**抖音 APP** 扫码，汽水音乐 App 扫码可能无法完成确认。
   - **Cookie 暂存**：`this.rememberAuthQrcodeCookieHeader(normalized.token, response.headers)`（`#L427-L433, L510`）从 `response.headers['set-cookie']` 提取全部 `name=value` 并拼接存入 `this.authQrcodeCookieHeaders.set(token, cookieHeader)`（例如 `passport_csrf_token`、`passport_csrf_token_default`，见 `test/smoke.test.js#L632-L697`）。
2. **轮询状态：`await client.authQrcodeStatus({ token })`**（`qishuiClient.js#L514-L531`）：
   - 必填 `query.token`（非空字符串，否则抛 `ValidationError('token 不能为空')`）。
   - 请求 `POST https://api.qishui.com/passport/web/check_qrconnect/`（`Content-Type: application/x-www-form-urlencoded`），并将 `this.authQrcodeCookieHeader(token)` 作为 `Cookie` 请求头发出（`#L529`）。**因此 `authQrcode()` 与 `authQrcodeStatus()` 必须在同一个 `QishuiClient` 实例上调用！**
   - 从响应头 `set-cookie`（由 [http.js#L26-L27](file:///home/kilome/projects/qishui-api/src/http.js#L26-L27) 通过 `headers.getSetCookie()` 完整提取多条）用正则 `/(?:^|[;,]\s*)sessionid=([^;,\s]+)/i` 解析 `sessionid`（`#L198-L204`）。
   - 返回 `normalizeAuthQrcodeStatusBody(...)`（`#L164-L176`）：
     `{ ...body, status, error_code, scan_app_id, auth: { aid: '386088', sessionid } }`。
   - 扫码确认时（`status === 'confirmed'`，`test/smoke.test.js#L578,L590`），调用方从 `result.auth.sessionid` 取得 `sessionid` 并自行持久化。
   - **源码局限**：
     1. `authQrcodeStatus` 只提取了 `sessionid` 单个 Cookie 键，上游可能同时下发的 `sid_guard`、`sid_tt`、`uid_tt`、`odin_tt` 等 Cookie 未暴露在返回值中；
     2. `this.authQrcodeCookieHeaders` 只增不删，长期常驻进程中反复扫码会累积旧 `token` 条目（内存占用通常很小，但需知悉）。

### 3.3 进程内各业务方法 `Cookie` vs `sessionid` 传参契约（逐方法核对）

`QishuiClient` 所有异步业务方法的签名均为 `(query = {}, context = {})`。源码中存在**两套不完全互通的鉴权读取机制**：

- **`sessionCookie(query, context)` 辅助函数**（[src/qishuiClient.js#L206-L215](file:///home/kilome/projects/qishui-api/src/qishuiClient.js#L206-L215)）：
  - 若 `query.sessionid ?? query.session_id` 不为 `undefined`/`null`：校验非空且不含 `[;\s\x00-\x1F\x7F]`（否则抛 `ValidationError`），返回 `` `sessionid=${rawSessionidString};` ``；
  - 否则返回 `String(context.cookie || '').trim()`。
- **`postLuna` / `getLuna` / `getPc` / `postPc` 底层请求方法**（`#L439-L474`）：
  - **全部只读取 `context.cookie`**，完全不检查 `query.sessionid`！

逐方法核对结果如下：

| 类别 | 方法名（`src/qishuiClient.js` 行号） | 读取 `query.sessionid`？ | 读取 `context.cookie`？ | 未传凭据时行为 |
|---|---|---|---|---|
| **A. 强制鉴权账号/视频接口** | `authMe` (`#L533`)<br>`mePlaylists` (`#L544`)<br>`meCollectionMixed` (`#L560`)<br>`videoDetail` (`#L838`) | **是**（优先于 `context.cookie`） | **是**（`query.sessionid` 未传时回退） | 发请求前即抛 `ValidationError('Cookie 或 sessionid 不能为空')` |
| **B. 播放下载 URL 解析** | `downloadUrl` (`#L971`)<br>（及间接调用它的 `downloadFile` `#L1001`、`audioDecrypt` `#L1037`） | **是**（若传了 `sessionid` 则转为 `cookie` 注入下游 `playbackContext`） | **是** | 允许无凭据请求（不报错）；注：最终下载二进制音频文件时不转发 Cookie（`#L421-L425`） |
| **C. 所有推荐 / Feed / 歌单 / 搜索 / 详情接口** | `discover` (`#L572`)<br>`discoverMix` (`#L581`)<br>`recommendPlaylists` (`#L595`)<br>`playlistDetail` (`#L606`)<br>`comment` (`#L619`)<br>`radioList` (`#L649`)<br>`radioTracks` (`#L657`)<br>`feedMode` (`#L673`)<br>`feedModeGuidance` (`#L678`)<br>`dailyMix` (`#L683`)<br>`playlistRelatedMedia` (`#L692`)<br>`playlistFeedMedia` (`#L709`)<br>`feedListenVideo` (`#L735`)<br>`search` (`#L788`)<br>`searchMixed` (`#L794`)<br>`searchPlaylists` (`#L805`)<br>`trackDetail` (`#L827`)<br>`mediaPlayer` (`#L900`)<br>`h5SeoTrack` (`#L920`)<br>`songDetail` (`#L930`)<br>`audioInfo` (`#L966`)<br>`lyric` (`#L1067`) | **否（完全忽略！）** | **是** | 允许无 Cookie 请求；即使传了 `query.sessionid` 也不会发送给上游！（`playlistFeedMedia` 与 `feedListenVideo` 仅把 `query.sessionid` 用于返回体脱敏 `redactInboundCredentials`，同样**不发送**） |
| **D. 无用户态方法** | `authQrcode` (`#L498`)<br>`authQrcodeStatus` (`#L514`)<br>`shareResolve` (`#L856`)<br>`decryptSpade` (`#L986`) | **否** | **否** | `authQrcodeStatus` 使用内部 `Map` 缓存的扫码前置 Cookie |

> **关键集成建议**：在进程内直调 `QishuiClient` 时，不要把 `sessionid` 放在第一个参数 `query` 中传给推荐接口；应当统一构造 `const authContext = { cookie: \`sessionid=${sessionid};\` }` 作为第二个参数 `context` 传给所有推荐与账号方法（对 A 类接口同时留空 `query.sessionid`，避免重复拼接）。

### 3.4 会话过期 / 鉴权失败表现与自动续期排查

1. **错误分类与抛错行为**：
   - **本地校验错误（`ValidationError`）**：`status: 400, code: 40000`（[src/errors.js#L11-L15](file:///home/kilome/projects/qishui-api/src/errors.js#L11-L15)）。仅发生在 A 类接口缺少 `cookie`/`sessionid` 或 `sessionid` 含非法字符（分号、空格、换行、控制字符）时，请求发出前直接抛出。
   - **HTTP 层非 2xx 错误（`UpstreamError`）**：`status: 502, code: 50200`（[src/errors.js#L17-L21](file:///home/kilome/projects/qishui-api/src/errors.js#L17-L21)、[src/http.js#L70-L76](file:///home/kilome/projects/qishui-api/src/http.js#L70-L76)）。当上游返回 HTTP 401/403 或其他非 2xx 状态时，`requestJson` 抛出 `UpstreamError('上游请求失败：HTTP <status>')`，`error.details` 包含脱敏后的 `{ url, status, body }`（如 `test/smoke.test.js#L830-L867` 验证 HTTP 401 返回 `code: 50200`）。请求超时（默认 `15000ms`）或网络异常同样抛出 `UpstreamError`。
   - **HTTP 200 但业务 JSON 返回失败 / 空数据（静默返回，不抛异常）**：
     - `requestJson` 仅校验 `response.ok`（HTTP 2xx），`QishuiClient` 对 HTTP 200 响应体中的上游业务状态码（如 `status_code !== 0`）**没有统一校验或异常转换**。
     - 唯一显式识别业务码的只有 `dailyMix`（`supported_without_app_context: response.body?.status_code !== 1000006`），即便命中 `1000006` 也不抛错。
     - **对登录态失效检查的影响**：当 `sessionid` 过期但上游返回 HTTP 200 + 业务错误体（例如 `status_code !== 0`、`my_info` 为空或 `playlists`/`items` 为空）时，`authMe`、`mePlaylists`、`radioTracks` 等方法均会正常 resolve（如 `authMe` 返回 `profile.id === ''`）。因此业务调用方**必须主动检查**：
       - 调用 `authMe({}, { cookie })` 校验登录态有效性时，需同时检查 `result.profile.id` 是否非空以及 `result.upstream?.status_code`（若存在）；
       - 调用推荐/歌单接口时，需结合 `upstream` 中的业务状态字段与返回列表非空性判断上游是否静默降级或鉴权失败。
2. **是否有自动续期或刷新线索**：
   - 全仓检索 `src/`、`module/`、`docs/`、`test/` 确认：**无任何自动续期、Refresh Token、或响应 `Set-Cookie` 自动回写机制**。
   - [README.md#L139](file:///home/kilome/projects/qishui-api/README.md#L139) 与 [2026-05-10-qishui-api-expansion-design.md#L76,L161,L166](file:///home/kilome/projects/qishui-api/docs/superpowers/specs/2026-05-10-qishui-api-expansion-design.md#L76-L166) 明确规定“不持久化账号状态”“不自动登录、不伪造状态”“服务端不落盘、不自动复用”。
   - `mediaPlayer` 中的 `enable_refresh_api`（`qishuiClient.js#L907`）仅是媒体播放接口的上游请求布尔字段，与账号会话续期无关。
   - **结论**：汽水侧 `sessionid` 过期后无法自动续期，必须在定时同步任务探测到失效（HTTP 401/403 `UpstreamError` 或 `authMe` `profile.id === ''`）后触发**告警通知**，由人工重新执行一次 `authQrcode -> authQrcodeStatus` 抖音扫码流程更新持久化 `sessionid`。
