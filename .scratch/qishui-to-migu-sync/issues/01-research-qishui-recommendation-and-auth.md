# 调研汽水音乐推荐流接口与登录态机制

Type: research
Status: resolved

## 问题（Question）

针对本地 `../qishui-api` 一手源码（`src/qishuiClient.js`、`src/normalizers.js`、`src/config.js`、`openapi.json`、`test/` 等），查清以下事实以支撑**推荐源**选型与汽水侧鉴权方案决策：

1. **候选推荐接口全貌与限制**：梳理所有可产出推荐单曲或推荐歌单的接口（特别是 `/radio/list` + `/radio/tracks`、`/daily/mix`、`/recommend/playlist` + `/playlist/detail` / `/playlist/feed/media`、`/discover`、`/feed/mode`）——各自对应的上游路径、入参、分页游标机制（`cursor` / `has_more` / `count` 上限）、是否透传 `Cookie`（`sessionid`），以及 `/daily/mix` 返回 `1000006`（`ERR_REQUEST_FORBIDDEN`）的源码原因与触发条件。
2. **返回曲目元数据完整度**：各推荐接口经 `normalizers.js` 标准化后输出的**源曲目**结构是否直接包含 `track_id`、歌名、歌手列表、专辑信息及资源类型（能否区分纯音乐曲目与视频/UGC 内容），是否需要二次调用 `/song/detail` 或 `/h5/seo/track` 补全字段？
3. **`QishuiClient` 进程内直调与登录契约**：不启动 Express 服务而直接实例化 `QishuiClient` 时，扫码登录（`authQrcode` / `authQrcodeStatus`）获取 `sessionid` 的完整数据流是什么？向各业务方法传递登录态时应使用 `context.cookie` 还是 `query.sessionid`？源码中是否有会话过期错误码或自动续期线索？

## 结论（Answer）

完整源码调研报告见：[01-qishui-recommendation-and-auth.md](../research/01-qishui-recommendation-and-auth.md)。

核心事实结论：
1. **可达推荐流与 `/daily/mix` 限制**：`/daily/mix`（`/luna/feed/song-tab`）因缺失汽水 App 设备/签名上下文在源码中标记为 `app_context: true`，裸调返回 HTTP 200 + `status_code: 1000006`（`ERR_REQUEST_FORBIDDEN`）；无需 App 上下文即可稳定访问的候选链路为**电台单曲流**（`radioList` + `radioTracks`，`count` 上限 50，`cursor` 分页）和**推荐歌单流**（`recommendPlaylists` + `playlistDetail`，后者 `count` 不受 50 截断）。
2. **源曲目元数据一次到位**：`radioTracks` 与 `playlistDetail` 经 `normalizeTrack` 标准化后已直接输出 `track.id`、`track.name`、`track.artists[].name`、`track.album.name` 与类型标记，**无需二次调用** `songDetail` / `h5SeoTrack`；过滤视频/UGC 应联合检查 `Boolean(item.track?.id)`、`!item.video` 与 `item.type`（不可依据 `track.vid` 过滤，普通歌曲亦可能带 `vid`）。
3. **进程内直调契约与鉴权陷阱**：
   - 扫码登录须使用**抖音 App**，且 `authQrcode()` 与 `authQrcodeStatus()` **必须复用同一个 `QishuiClient` 实例**（CSRF Cookie 保存在实例内存 `Map` 中）。
   - **所有推荐/电台/歌单方法均只读取第二个参数 `context.cookie` 而忽略 `query.sessionid`**，直调时必须统一传 `{ cookie: "sessionid=<值>;" }` 作为第二个参数 `context`。
   - 源码无任何自动续期机制，且上游业务鉴权失败常以 HTTP 200 返回（不抛异常），需主动调用 `authMe` 校验 `profile.id` 识别过期并触发**告警通知**。
