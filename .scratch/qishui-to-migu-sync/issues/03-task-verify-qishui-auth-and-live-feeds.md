# 实测汽水账号登录态与个性化推荐接口真实返回

Type: task
Status: resolved
Assignee: wayfinder-agent
Blocked by: 01

## 问题（Question）

基于 [调研汽水音乐推荐流接口与登录态机制](./01-research-qishui-recommendation-and-auth.md) 梳理出的候选接口与参数契约，在锁定**推荐源**前，需要配合用户完成一次真实汽水账号登录态获取（使用抖音 App 扫码或提供已有 `sessionid` / `Cookie`），对候选个性化推荐接口执行只读冒烟测试，采集真实运行时事实：

1. 验证在携带真实账号 `sessionid` 后，电台推荐流（`/radio/list` + `/radio/tracks`）、每日推荐（`/daily/mix`）与发现页推荐歌单（`/recommend/playlist`）各自能否正常返回数据，以及哪一个最贴合用户在汽水 App 中听到的「个性化推荐单曲流」。
2. 记录真实返回的曲目样本特征（如标题中 `(DJ版)` / `(Live)` / 抖音翻唱标注的真实形态、歌手字段格式、单次返回条数与翻页去重表现），脱敏后归档（严禁将凭据明文写入代码库或工单）。
3. 明确本地开发/运行时汽水凭据文件的存放位置与权限约定。

## 结论（Answer）

已与用户配合完成多轮真实登录态与只读上游冒烟测试，所有凭据均仅保存于本机仓库外文件且未落入代码库或工单。实测核心运行时事实如下：

### 1. 汽水登录态获取与风控实测（重要约束）
- **`qishui-api` 内置扫码登录已不可用**：`authQrcode` 可生成二维码且抖音 App 可扫描进入 `scanned` 状态，但确认阶段 `api.qishui.com/passport/web/check_qrconnect/` 固定返回 `error_code: 1049`（`"当前应用版本过低或经非官方渠道下载，为了你的账号安全，请升级应用后重试"`）。
- **网页版 Cookie 不互通**：汽水无独立网页听歌端；从 `music.douyin.com` 复制的 54 个 Cookie（含 `is_dbsc=true` 设备绑定票据）在 `api.qishui.com` 的 `authMe` / `mePlaylists` 上固定返回 `status_code: 1000016`（`"登录状态已失效，请重新登录"`）。
- **PC 客户端抓包 `sessionid` 可通过校验，但极易触发风控被踢**：
  - 从汽水 PC 桌面端抓包获取的 `sessionid` 单独传 `{ cookie: 'sessionid=<值>;' }` 即可使 `authMe` 返回 `status_code: 0`（成功返回用户 ID 与昵称），`mePlaylists` 成功返回用户个人歌单（`我喜欢的音乐`、`抖音收藏的音乐`、自建歌单）。
  - **关键 Host 陷阱**：`QishuiClient` 默认的 `lunaApiHost`（`https://beta-luna.douyin.com`）在携带真实 `sessionid` 时全线返回 `1000006`（`ERR_REQUEST_FORBIDDEN`）；必须改为 `new QishuiClient({ lunaApiHost: 'https://api.qishui.com' })` 才可在登录态下访问 `/luna/discover`、`/luna/discover/mix`、`/luna/feed/radio/tracks` 与 `/luna/playlist/detail`。
  - **会话快速失效风险**：该 PC `sessionid` 在裸调并触发数次 `1000006` 后约 1~2 分钟即被上游踢出，后续 `authMe` 与 `mePlaylists` 均转为 `status_code: 1000016`（`"登录状态已失效，请重新登录"`）。工单 05 与工单 07 必须正面评估此风险（严禁携带 `sessionid` 请求 `beta-luna.douyin.com` 或 `/daily/mix`，并权衡公开歌单 / 匿名源 vs 补齐 PC 签名头保活）。

### 2. 候选推荐接口实测表现
- **每日推荐 `/daily/mix`（`POST /luna/feed/song-tab`）**：即便在 `api.qishui.com` + 真实 PC `sessionid` 下仍返回 `status_code: 1000006`（`"当前设备无法访问"` / `"请求被禁止"`），**确认不可用**。`/feed/listen/video` 同样返回 `1000006`。
- **电台推荐流（`/radio/list` + `/radio/tracks`）**：
  - **字段漂移**：上游 `discover` 已不再返回 `discover_feed_radio` 块，而是将 12 个 `discover_radio` 嵌套在 `blocks[0].inner_block` 下（电台 ID 位于 `resources[0].resource_id`），导致 `qishui-api` 原 `radioList()` 返回 `0` 条；需自行从 `discover()` 提取。
  - **个性化生效**：携带有效 PC `sessionid` 请求 `api.qishui.com/luna/discover` 返回的 12 个电台（如 `BGM背景音乐`、`高能live现场`、`松弛感抖音神曲` 等）与匿名态 12 个电台重叠数为 `0/12`。
  - **单次条数与去重缺陷**：`radioTracks` 忽略 `count: 20`，**每次固定仅返回 6 首**；上游不返回 `next_cursor`（`upstream` 仅含 `status_info`、`has_more`、`items`），连续两次请求存在显著重复（实测重复 `2/6` 首），且单曲池中混杂大量抖音 UGC 翻唱/音效类曲目。
- **发现页推荐歌单（`/recommend/playlist` + `/playlist/detail`）**：
  - 在 `api.qishui.com` 下可达，单次返回 6~10 个歌单；`playlistDetail` 支持真实的 `next_cursor` 游标分页（如 `count: 15` 返回 13~18 首并下发 `next_cursor: '15'`），且匿名态也可稳定读取公开歌单。

### 3. 脱敏后的真实源曲目样本特征（支撑工单 06 清洗规则）
- **标题版本/修饰标注形态**：
  - 多重全角括号叠加：`春庭雪 （DJ阿卓版）（Hemo版）`
  - 单层全角括号（版本/流派/歌词副标题）：`当我朝着反方向走去（抒情版）`、`谢谢你燃烧了我的青春（抒情版）`、`Call of Silence（Deep House）`、`一个人挺好（当我听见某个熟悉的名字）`、`枪火（相对那就针锋相对）`
  - 半角括号（合作/英文副标题）：`Thrift Shop (feat. Wanz)`、`연애의 조건 (Love Options)`、`小熊 (请你抱着我抱着我)`
  - 短横线后缀：`Anaconda - Dj Lil Taj Remix`、`I Did Something Bad - Commentary`
  - 空格分隔非标准后缀：`解压治愈心情烦恼  3D环绕音效`
- **歌手字段形态**：
  - 返回 `artists[].name` 字符串数组，含多歌手组合（如 `["Macklemore & Ryan Lewis", "Wanz"]`、`["半吨兄弟", "文星淇"]`）；
  - 歌手名本身可能含括号（如 `烟(许佳豪)`），**核心歌名**清洗规则仅作用于歌名，不得误伤歌手名；
  - 真实存在占位歌手名 `未知艺人`，匹配阶段需识别并跳过歌手加权、直接走播放量兜底。

### 4. 本地凭据存放路径与权限约定
- **路径**：`~/.config/qishui-migu-sync/credentials.json`（彻底脱离代码仓库）。
- **权限**：父目录 `~/.config/qishui-migu-sync` 强制 `0700`，凭据文件 `credentials.json` 强制 `0600`。
- **结构**：按平台分区存储（如 `{ "qishui": { "sessionid": "...", "cookie": "...", "updatedAt": "..." } }`），日志与报错信息严禁输出任何凭据明文。

### 5. 架构变更补充（2026-12-14）
- 后续进一步确认汽水在线登录态接口已彻底不可用，依据 [ADR-0001](../../../docs/adr/0001-client-cache-ingest-and-remote-migu-sync.md) 正式废止所有 `qishui-api` 在线推荐接口与汽水 `sessionid` 凭据维护，切换为「Windows 本机读取汽水客户端缓存 + HTTP POST 上报远程服务端」。
- 本工单保留历史实测的脱敏曲目标题/歌手样本（第 3 节）继续服务于工单 06 的**核心歌名**清洗规则，以及凭据目录/权限约定（第 4 节）继续服务于咪咕 `pacmtoken` 存储。
