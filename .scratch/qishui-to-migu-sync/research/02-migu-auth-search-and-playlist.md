# 咪咕音乐登录保活、搜索播放量与歌单写入接口深度调研

> 调研基线：`/home/kilome/projects/miguMusic-api-enhanced`（当前仓库 HEAD `931e874`，`package.json` 版本 `2.28.4`）。所有事实均基于本地一手源码、TypeScript 类型声明、Postman 用例与官方仓库文档核查得出，未发起任何外部网络请求。

---

## 核心结论速览

1. **鉴权与 `pacmtoken` 滚动保活**：获取初始 `pacmtoken` 必须分两步——先经 `migu-api-enhanced/login`（`loginSim` / `loginPhone` / `loginNP` / `loginOneClick`）拿到一次性通行证 ST `token`，再调用 `getPacmToken(token)` 换取 `pacmtoken`（Cookie）。`checkToken` 仅用请求头发送 `pacmtoken` 并走 `h5fetch`，**不会返回 `newPacmToken`**，只能探活不能刷新；`getPacmToken` 消费的是登录 ST `token`，也不能用旧 `pacmtoken` 刷新。无人值守下**仅能依靠定期调用走 `ckfetch` 的用户态接口（如 `queryUserInfo`、`getUserMyList`）在 `newPacmToken` 非空时滚动替换来实现会话内续期**；一旦彻底失效，除有风控/图形验证码风险的 `loginNP` 外其余登录方式均需人工或运营商确认，工程上必须对接**告警通知**。
2. **搜索结果、播放量与可听性**：`searchSong` 与 `searchSongPC` 共用 `SearchSongResponse` 类型，元素结构 `SearchSong` 继承 `SongItem`，其中定义有字符串字段 `playNumDesc: string`（无精确数值型 `playNum`），且两者均未提供排序参数（默认使用上游综合排序）。**重要陷阱**：`getOpNum(ids)` 源码把 `resourceType=2021`（歌单）写死在 URL 中，**不是单曲（`resourceType=2`）播放量接口**；`checkCanListen(contentIds)` 明确接收逗号分隔的 18 位 `contentId` 批量校验可听性（POST JSON）。`matchPlaylist` 仅支持咪咕服务端黑盒解析的外部链接（文档示例为酷狗短链），无任何信息表明支持汽水音乐链接。
3. **目标歌单读写与本地 SDK 引入**：`getUserMyList` / `getPlaylistInfo` 返回歌单对象的 ID 字段为 `musicListId`；`addSongToMyList(pacmtoken, playlistId, contentIds)` 的 `contentIds` 明确传搜索结果中的 **18 位 `contentId`**（逗号分隔后转数组提交），并与 `getPlaylistSong` 返回 `songList[i].contentId` 精确对齐，用于**增量同步**去重。当前仓库**不存在 `dist/` 和 `node_modules/`**，外部 Node.js/TS 项目作为本地依赖引入前必须先在仓库内执行 `pnpm install && pnpm run build`，且 SDK 层**不依赖任何环境变量**。

---

## 一、登录与 `pacmtoken` 滚动刷新 / 保活机制

### 1.1 两阶段获取初始 `pacmtoken`

`miguMusic-api-enhanced` 的登录认证严格分为**阶段 A（通行证登录获取 ST `token`）**与**阶段 B（ST `token` 换取 `pacmtoken`）**。四个登录入口模块全部来自 [src/exports/login.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/exports/login.ts#L1-L4)，它们均仅完成阶段 A，**不直接返回 `pacmtoken`**：

| 登录模块 / 方法 | 源码位置 | 上游端点与方式 | 关键入参 | 返回与 ST `token` 提取路径 | 自动化 / 无人值守可行性 |
| --- | --- | --- | --- | --- | --- |
| `loginNP.authn` | [login_np.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_np.ts#L20-L78) | `POST https://passport.migu.cn/authn` | `username`, `password`（内部用 RSA 公钥加密） | 返回原始响应体，成功时 `status: 2000`，ST 位于 `result.token`（[passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L94-L114)） | 无需人工交互，但源码写死 `captcha: ""`（[L29](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_np.ts#L29)），触发风控图形验证码时直接失败；HTTP 路由已移除（[beforeUse.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/beforeUse.md#L17)） |
| `loginPhone.getMsgCode` + `loginPhone.authn` | [login_phone.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_phone.ts#L13-L110) | `GET /login/dynamicpassword` + `POST /authn/dynamicpassword` | `phone`；`phone`, `msgCode`（均 RSA 加密） | `status == "2000"` 时 ST 位于 `data.result.token`（[passport.service.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/routers/passport.service.ts#L105-L113)） | 需短信验证码，且高频发送可能触发图形验证码（[passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L162)），**不可无人值守** |
| `loginSim.simSend` + `loginSim.simQuery` | [login_sim.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_sim.ts#L18-L113) | `POST /api/simauth/send` + `POST /api/simauth/query` | `phone`；`sim_sessionid` | `4071` 为等待确认；`2000` 时返回 `{ token, status }`（[L99-L108](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_sim.ts#L99-L108)） | 依赖中国移动 SIM 卡在手机端弹窗确认，**不可无人值守** |
| `loginOneClick.authn` | [login_oneclick.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_oneclick.ts#L85-L111) | `genInternetSign` + `verify.cmpassport.com/h5/getPreMobile`（[YDRZ.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/utils/YDRZ.ts#L154)）+ `POST /authn/uniTokenValidate` | 无（依赖出口移动蜂窝网络 IP 取号） | 返回 `{ token, msisdn, status }`（[L106-L110](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_oneclick.ts#L106-L110)） | 依托运营商蜂窝网络 IP，服务器/宽带环境不可用（[passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L120)） |

> 注：[login_np.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/login_np.ts#L18) 的 JSDoc 注释写了 `@returns 登录成功后的 pacmtoken`，但实际源码第 67-77 行直接返回 `/authn` 响应体（即 ST `token`），调用方仍需将其传给 `getPacmToken`。

**阶段 B（换取初始 `pacmtoken`）**：
- 函数：`getPacmToken(token, type = '2', sourceId = '220029', activityId = 'MUSIC-WWW')`（[passport_pacmToken.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/passport_pacmToken.ts#L11-L31)，由 [src/exports/index.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/exports/index.ts#L43) 导出）。
- 实现：通过 `ckfetch` 请求 `GET https://c.musicapp.migu.cn/user/h5/token-validate/v3.0?token=${token}&type=${type}&sourceId=${sourceId}&activityId=${activityId}`，附带 `cookie: { idmpauth: 'true@passport.migu.cn' }` 与 `Origin` / `Referer: https://music.migu.cn`。
- 返回：`{ pacmToken: cookies.pacmtoken || '', body: data }`（注意字段名为驼峰 **`pacmToken`**，[passport_pacmToken.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/passport_pacmToken.ts#L29-L30)）。
- 路由对比：HTTP 路由 `/login/sim/query` 与 `/login/phone/authn` 在 `isNeedPacm` 开启时会自动串联 `getPacmToken(token)`（[passport.service.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/routers/passport.service.ts#L56-L77, L100-L121)）；直接调用 SDK 登录函数时需自行串联两步。

### 1.2 `ckfetch` 发送 `pacmtoken` 与提取 `newPacmToken` 机制

[src/utils/h5fetch.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/utils/h5fetch.ts#L63-L110) 定义了 `ckfetch`：
1. **发送侧**（[L69-L89](file:///home/kilome/projects/miguMusic-api-enhanced/src/utils/h5fetch.ts#L69-L89)）：将传入的 `init.cookie`（如 `{ pacmtoken }`）拼接为 `key=value; ...` 字符串，写入请求头 `Cookie`，交给统一 `axios` 实例（`adapter: ['fetch', 'xhr', 'http']`，[L11-L16](file:///home/kilome/projects/miguMusic-api-enhanced/src/utils/h5fetch.ts#L11-L16)）发送。
2. **提取侧**（[L91-L109](file:///home/kilome/projects/miguMusic-api-enhanced/src/utils/h5fetch.ts#L91-L109)）：
   - 读取 `response.headers['set-cookie']`（兼容 `string | string[] | undefined`）；
   - 通过 `setCookies.flatMap(c => c.split(',').map(s => s.trim()))` 展平后，取每个条目第一个 `;` 之前的 `key=value`，仅当 `value` 非空时写入 `cookies[key] = value`；
   - 注：虽然 [passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L205) 中 `Set-Cookie` 示例带有 `Expires=Sun, 12-Jul-26 07:20:32 GMT` 内的逗号，但因 `pacmtoken=...` 位于 `;` 前的第一段，`c.split(',')` 拆出来的第一段仍是 `pacmtoken=...; Expires=Sun`，`split(';')` 后仍能提取 `pacmtoken`，后半段日期字符串因无 `=` 不会覆盖 `cookies.pacmtoken`。
3. **业务模块返回规范**：
   - 所有使用 `ckfetch` 的用户态接口统一返回 `{ data, newPacmToken: cookies.pacmtoken || '' }`（如 [user_myList.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_myList.ts#L16)、[user_myList_song_add.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_myList_song_add.ts#L24)、[user_queryInfo.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_queryInfo.ts#L17)）。
   - **重要工程约束**：如果本次上游响应头中没有下发 `Set-Cookie: pacmtoken=...`，则 `newPacmToken` 为空字符串 `""`（而 [recommend_listenFreely.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/recommend_listenFreely.ts#L11) 与 [user_ordered.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_ordered.ts#L9) 在空 token 时返回 `newPacmToken: undefined`）。**调用方绝对不能无条件覆盖本地缓存的 `pacmtoken`，必须仅在 `Boolean(newPacmToken)` 为真时更新**。

### 1.3 `checkToken` 与 `getPacmToken` 的真实作用与无人值守刷新结论

- **`checkToken(token: string = '')`**（[passport_checkToken.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/passport_checkToken.ts#L3-L12)）：
  - 请求 `GET https://c.musicapp.migu.cn/mgateway/api/checkPacMtoken`；
  - 通过**请求头** `headers: { "pacmtoken": token }` 传递（非 Cookie）；
  - 内部调用 `h5fetch` 而非 `ckfetch`，仅返回 `response.data`，**完全丢弃响应头与 `Set-Cookie`**；
  - 路由层 [passport.service.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/routers/passport.service.ts#L23-L27) 依据 `data.code?.toString() === '000000'` 判断 token 是否有效。
  - **结论**：`checkToken` 只能校验 `pacmtoken` 是否有效，**无法刷新并获取 `newPacmToken`**。
- **`getPacmToken(token, ...)`**：
  - 入参 `token` 是 `passport.migu.cn` 登录颁发的一次性 ST `token`，**不能传入 `pacmtoken` 来自举换新**。
- **能否无人值守刷新**：
  - **有效期内滑动保活（可行，受限于上游下发策略）**：在每次同步或定时保活任务中调用任意走 `ckfetch` 的用户态接口（如 `queryUserInfo(pacmtoken)` 或 `getUserMyList(pacmtoken)`），只要服务端在有效期内下发了新的 `Set-Cookie: pacmtoken=...`，即可捕获 `newPacmToken` 并持久化覆盖旧值（[user.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/user.md#L5)）。注：源码未硬编码上游刷新窗口与 TTL 数值（[passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L205) 示例中 cookie `Expires` 为次日）。
  - **彻底失效后无人值守重登（不可靠/需人工兜底）**：若错过了保活窗口导致 `pacmtoken` 失效（或主动 `logout` 调用 `clearPacMtoken` 使之失效，[passport_logout.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/passport_logout.ts#L8-L14)），则无法通过 `checkToken` 或 `getPacmToken` 恢复。`loginPhone`/`loginSim`/`loginOneClick` 均不可无人值守，仅 `loginNP` 可无人工交互尝试重登（但有图形验证码 `captcha` 阻断风险）。因此需要配备**告警通知**，提示用户重新扫码/短信登录更新凭证。

### 1.4 Token 失效时的响应特征

基于本地源码可确认以下错误特征：
1. **本地空值守卫**：[recommend_listenFreely.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/recommend_listenFreely.ts#L11)、[user_ordered.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_ordered.ts#L9)、[user_heartthrob.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_heartthrob.ts#L11) 在 `pacmtoken` 为空时直接返回 `{ data: { success: false, code: "290001", info: "请先登录" }, ... }`。
2. **成功码约定**：[passport.service.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/routers/passport.service.ts#L23-L26)（`checkToken`）、[passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L208)（`getPacmToken`）及多个业务模块均以 `code === "000000"` 为成功响应（[api.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/api.ts#L1-L5)）。
3. **上游失效特征**：[passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L229) 指出退出登录后旧 `pacmtoken` 不可用并返回“登录超时”；由于 `ckfetch`/`h5fetch` 底层使用默认 `axios` 配置（[h5fetch.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/utils/h5fetch.ts#L11-L54)），未自定义 `validateStatus`——若上游返回 HTTP 401/403/5xx，函数将直接抛出 `AxiosError`；若返回 HTTP 200 JSON，则需以 `data?.code !== '000000'` 且结合 `data?.info` 判断鉴权失败（本地源码未硬编码上游全部失效错误码枚举，除 `"290001"` 外其余非 `000000` 业务码需在实网联调时按需归类）。

---

## 二、搜索结果结构、播放量与可听性字段

### 2.1 `searchSong` 与 `searchSongPC` 详细对比

两者均位于 [src/modules/search.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/search.ts#L5-L23)：

| 维度 | `searchSong` | `searchSongPC` |
| --- | --- | --- |
| **上游 URL** | `https://app.c.nf.migu.cn/bmw/search/song/v1.0` | `https://app.u.nf.migu.cn/pc/resource/song/item/search/v1.0` |
| **函数签名与入参** | `searchSong(text: string, page: number = 1)` -> `params: { pageNo: page, text }` | `searchSongPC(text: string, page: number = 1, size: number = 10)` -> `params: { pageNo: page, text, pageSize: size }` |
| **分页控制差异** | **源码不接受 `size` 参数**（与 [search.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/search.md#L18) 描述不一致，[search.service.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/routers/search.service.ts#L21-L26) 也未传递 `size`） | 支持 `size`（映射为 `pageSize`，默认 `10`） |
| **返回类型声明** | 均声明为 `Promise<SearchSongResponse>`，即 `ApiResponse<SearchResultData<{ song: SearchSong }>>`（[search.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/search.ts#L5)） | 同左 |
| **排序参数** | 无排序参数，使用上游默认综合排序（对比 `searchPlaylist`/`searchAlbum`/`searchMv` 有 `typeOrder`：`0-默认, 1-最新, 2-最热`） | 无排序参数，使用上游默认综合排序 |

### 2.2 搜索结果实际字段：播放量、版本与可听性标记

`res.data.items` 为 `{ song: SearchSong }[]`（注意每首歌曲包裹在 `.song` 下；[src/types/search.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/search.ts#L15-L35)），`SearchSong` 继承自 `SongItem`（[src/types/base.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/base.ts#L33-L76)）：

1. **播放量 / 热度字段**：
   - `SearchSong`（通过 `SongItem`）在类型定义中包含 **`playNumDesc: string`**（[base.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/base.ts#L48)），**不包含**数值型的 `playNum: number`。
   - 注：`playNumDesc` 为格式化文本描述字段，且由于 `SongItem` 为专辑/歌单/电台/搜索共用类型，本地仓库无 `searchSong`/`searchSongPC` 的实网 JSON 样本，运行期该字段是否稳定非空、格式是否为中文数量词（如 `"10万"`）需在实网联调时验证（若用于“无匹配歌手时按最高播放量兜底”，需实现中文数量词解析并做好缺失/空串降级）。
2. **版权 / VIP / 灰歌 / 可听性相关字段**（[base.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/base.ts#L44-L71)、[search.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/search.ts#L23-L35)）：
   - `copyrightType: number`（版权类型）、`restrictType: number`（限制类型）
   - `showTags: string[]`（歌曲展示标签）、`audioFormats: AudioFormat[]`（含各音质 `formatType` 与 `showTags?: string[]`、`showTagsNew?: string[]`）
   - `foreverListenFlag: string` & `foreverListen: boolean`（畅听标记）
   - `productAuthorizeUsage: string`（产品授权用途）
   - `searchTags: Array<{ name: string; type: string }>`、`highlights: string[]`、`more?: SearchSong[]`（同名/折叠曲目）
   - `audioBook: string`
   - **注意**：`SearchSong` / `SongItem` 中**没有**专门的 `isGray`、`vip` 布尔/字符串字段或 `isAccompaniment` 伴奏标志（对比 `VipPlaylistItem` 有 `vip: string` 和 `copyright: string`，[playlist_vip.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/playlist_vip.ts#L12-L19)），且源码未定义 `copyrightType` / `restrictType` 的枚举值。因此**伴奏/Live/翻唱过滤需结合 `songName` / `showTags` 判断，而准确的可听性判定应调用 `checkCanListen`**。

### 2.3 `id` / `songId` / `contentId` / `copyrightId` 区别与转换方法

在 `SongItem` / `SearchSong` 中没有歌曲级顶层 `id` 字段（仅 `singerList[i].id` 为歌手 ID），歌曲级有 3 个核心 ID：

| 字段名 | 典型格式（来源于文档与 Postman） | 语义与主要使用场景 |
| --- | --- | --- |
| `contentId` | 18 位数字串，如 `600929000001520013`（[resource.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/resource.md#L18, L96, L152)） | **内容/音频资源 ID**。用于：`checkCanListen`、`addSongToMyList`、`removeSongFromMyList`、`likeSong`、`dislikeSong`、`getSongInfoByContentIds`、`getLyric`、`getMrc`、`getUrlV1`/`getUrlV2`/`getUrlH5V24` |
| `songId` | 较短数字串，如 `2498`、`3871226`（[resource.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/resource.md#L118)、Postman） | **歌曲/曲目实体 ID**。用于：`getSongIds`、`getSongInfoBySongIds`、`getUserHeartthrob`、`getDLUrlV1`、`getMvBySong`、`getUrlV1`/`getUrlH5V24`（对象传参） |
| `copyrightId` | 字母数字混合串，如 `6005753G176`（[url.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/url.md#L71)） | **版权/版本 ID**。与 `contentId` 配合用于 `getUrlV1`/`getUrlV2`/`getUrlH5V24`、`getResourceInfo`、`shareCommon` |

**转换接口**：
- `songId -> contentId, copyrightId, price`：
  - `getSongIds(songId, channel = '014X031')`（[song_ids.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/song_ids.ts#L9-L25)）：请求 `https://app.c.vip.migu.cn/strategy/song-purchase/status/v1.0`，从 `res.data.actionUrl` 解析 query 参数合并进 `res.data`（含 `contentId`、`copyrightId`、`songId`）。单次传单个 `songId`。
  - `getSongInfoBySongIds(songId)`（[song_info.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/song_info.ts#L14-L17)）：请求 `https://app.c.nf.migu.cn/resource/song/by-songids/v2.0?songId=...`，支持逗号分隔批量（内部自动替换 `,` 为 `|`）。
- `contentId -> 完整歌曲详情（含 songId, copyrightId）`：
  - `getSongInfoByContentIds(contentIds)`（[song_info.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/song_info.ts#L6-L9)）：请求 `https://app.c.nf.migu.cn/resource/song/by-contentids/v2.0?contentId=...`，支持逗号分隔批量（内部自动替换 `,` 为 `|`）。
- `contentId / copyrightId -> 资源信息`：
  - `getResourceInfo(resourceIds, copyrightIds, resourceType = 2)`（[resourceinfo.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/resourceinfo.ts#L8-L14)）：支持逗号分隔转 `|` 批量查询。

### 2.4 `getOpNum` 与 `checkCanListen` 核查

1. **`getOpNum(ids: string)` — ⚠️ 发现关键陷阱**：
   - 源码（[opNum.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/opNum.ts#L3-L5)）：
     ```ts
     export const getOpNum = async (ids: string) => {
         return await h5fetch(`https://app.c.nf.migu.cn/opnum/query-optype-v1.0?opType=play&resourceType=2021&ids=${ids}`);
     };
     ```
   - 依据 [resourceType.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/utils/resourceType.ts#L12, L50) 与 [resource.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/resource.md#L5)，`2021` 是 **歌单（playlist）**，单曲（song）的资源类型编码才是 `2`！且 Postman 集合中 `/歌曲/播放次数` 的示例入参 `ids=233851696,234592877` 属于歌单 ID 号段（如 `playlistId=231760782`、`234040856`），而非歌曲 `contentId`（`6009...`）。
   - 支持逗号分隔多 ID 批量；源码未绑定返回类型（统计条目类型见 [opNum.ts 类型](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/opNum.ts#L2-L57) `OpNumItem`，含 `playNum: number`、`playNumDesc: string` 等）。
   - **结论**：**现成导出的 `getOpNum` 写死了 `resourceType=2021`，查的是歌单播放次数，不能直接用于查询单曲播放量**（除非业务侧自行请求 `resourceType=2` 并验证其参数是 `songId` 还是 `contentId`）。
2. **`checkCanListen(contentIds: string)`**：
   - 源码（[can-listen.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/can-listen.ts#L7-L21)）：
     - `POST https://app.c.vip.migu.cn/strategy/pc/can-listen/v1.0`
     - Headers: `Content-Type: application/json`、`channel: 014X031`
     - Body: `JSON.stringify({ "contentIds": contentIds })`
   - **入参类型**：明确传 **`contentId`**（18 位字符串），**支持批量**（逗号分隔）。Postman 示例 `/歌曲/检查歌曲是否可听` 单次传入 **20 个** `contentId`（`600902000000173077,...`），可与单页搜索候选（`searchSongPC` 默认 10 条）合并为单次 HTTP 请求，调用成本极低。
   - **返回结构**：源码未为 `checkCanListen` 标注 TS 返回类型（`Promise<any>`），路由层 [resource.service.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/routers/resource.service.ts#L21) 直接透传响应，本地仓库无返回 JSON 示例（具体 `data` 内部布尔/状态字段名需联调一次确认）。

### 2.5 `matchPlaylist` 支持的外部平台

- 源码（[playlist_match.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/playlist_match.ts#L54-L60)）：`GET https://c.musicapp.migu.cn/v1.0/content/get-import-songList`，`params: { url }`。
- 返回结构（[L6-L52](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/playlist_match.ts#L6-L52)）：包含 `playListInfo.list`（含 `site`）、`successSongs`、`noCopyrightSongs`、`haveCopyrightSongs`、`failSongs`、`successCount`、`failCount`。
- 仓库内没有任何平台白名单或解析逻辑，完全透传给咪咕服务端。文档与 Postman 示例仅给出酷狗短链 `https://t1.kugou.com/7LAal80G3V2`（[playlist.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/playlist.md#L72)），**无任何依据表明其支持汽水音乐链接**；且[playlist.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/playlist.md#L74) 提示该接口响应时间可能较长。

---

## 三、自建歌单读写与本地 SDK 引入契约

### 3.1 自建歌单读写接口全核查

| 函数名 | 源码位置 | 精确入参（含默认值） | 上游端点与鉴权 | 歌单 ID / 曲目 ID 与返回关键字段 |
| --- | --- | --- | --- | --- |
| `getUserMyList` | [user_myList.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_myList.ts#L11-L17) | `(pacmtoken: string, queryType: number = 0, page: number = 1, size: number = 20)` | `GET https://app.c.nf.migu.cn/user/h5/my-music-list/v1.0`；`cookie: { pacmtoken }` | 返回 `{ data, newPacmToken }`。参照共享类型 `PlaylistInfo`（[playlist.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/playlist.ts#L4-L26)），歌单 ID 字段名为 **`musicListId: string`**（另有 `title`、`musicNum`） |
| `addUserMyList` | [user_myList_add.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_myList_add.ts#L9-L25) | `(pacmtoken: string, title: string)` | `POST https://app.c.nf.migu.cn/pc/open/api/music-list/add/v2.0`；`cookie: { pacmtoken }`；JSON `{ title, channel: "23", type: "self_build" }` | 返回 `{ data, newPacmToken }` |
| `getPlaylistInfo` | [playlist_info.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/playlist_info.ts#L7-L9) | `(playlistId: string)` | `GET https://app.c.nf.migu.cn/resource/playlist/v2.0?playlistId=${playlistId}`；**不传 `pacmtoken`** | 返回 `ApiResponse<PlaylistInfo>`，歌单 ID 字段为 `data.musicListId` |
| `getPlaylistSong` | [playlist_song.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/playlist_song.ts#L14-L16) | `(playlistId: string, page: number = 1, size: number = 20)` | `GET https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0?pageNo=${page}&pageSize=${size}&playlistId=${playlistId}`；**不传 `pacmtoken`** | 返回 `ApiResponse<{ totalCount: number; publishTime: string; songList: SongItem[] }>`。`songList[i]` 同时含 `contentId`、`songId`、`copyrightId`（[base.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/base.ts#L35-L49)） |
| `addSongToMyList` | [user_myList_song_add.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_myList_song_add.ts#L10-L25) | `(pacmtoken: string, playlistId: string, contentIds: string)` | `POST https://app.c.nf.migu.cn/pc/user/api/add-music-list-song/v1.0`；`cookie: { pacmtoken }`；JSON `{ id: playlistId, contentIds: contentIds.split(',') }` | 返回 `{ data, newPacmToken }`。**支持批量**，逗号分隔传入多个 `contentId` |
| `removeSongFromMyList` | [user_myList_song_remove.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_myList_song_remove.ts#L10-L27) | `(pacmtoken: string, playlistId: string, contentId: string)` | `POST https://app.c.nf.migu.cn/pc/user/h5-import-musiclist/v1.0`；`cookie: { pacmtoken }`；JSON `{ channel: "23", songflag: "2", contentId, id: playlistId }` | 返回 `{ data, newPacmToken }`。**仅支持单首移除** |

#### 关键 ID 对齐与增量去重结论
1. **`addSongToMyList` 的 `contentIds` 对应字段**：**确定传搜索结果 `SearchSong` 中的 `contentId`（18 位字符串，如 `600929000000900351`）**，而非 `songId` 或 `copyrightId`。依据：
   - 源码参数与 JSDoc 命名明确为 `contentIds`（[user_myList_song_add.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_myList_song_add.ts#L7-L13)）；
   - 仓库 Postman 测试集合 `/用户/自建歌单/添加歌曲` 实参为 `contentIds=600929000000900351`，`/用户/自建歌单/移除歌曲` 为 `contentId=600929000000900351`，与 `can-listen` / `songinfo/contentId` 一致。
2. **去重对齐字段**：`getPlaylistSong` 返回 `data.songList[i]`（类型 `SongItem`）包含 **`contentId: string`**（[base.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/types/base.ts#L35)），与 `SearchSong.contentId` 及 `addSongToMyList` 入参完全同源，可直接构建 `Set<string>` 做**增量同步**去重。
3. **传参细节与私密歌单边界**：
   - `addSongToMyList` 内部直接执行 `contentIds.split(',')`，若传入空字符串或带尾部逗号会产生 `""` 元素，调用前需过滤空值；
   - `getPlaylistSong` 源码默认 `size = 20`（而 [playlist.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/playlist.md#L33) 误写为默认 `50`）；
   - `getPlaylistSong` 不携带 `pacmtoken`，若**目标歌单**设置为私密或存在缓存延迟，仓库中另有携带 `pacmtoken` 的接口 `getUserLikeList(playlistId, page, size, pacmtoken, userId)`（请求 `https://app.c.nf.migu.cn/resource/h5/my/playlist/song/v1.0`，[user_like_list.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/user_like_list.ts#L12-L24)）可作为备选读取通道。

### 3.2 本地 SDK 构建、导入与运行环境要求

1. **当前构建产物状态**：
   - 经核查，`/home/kilome/projects/miguMusic-api-enhanced` 当前**不存在 `dist/` 目录，也不存在 `node_modules/` 目录**。
   - [package.json](file:///home/kilome/projects/miguMusic-api-enhanced/package.json#L8-L37) 中 `main`、`module`、`types` 及所有 `exports` 子路径全部指向 `./dist/...`：
     - `.` -> `./dist/index.{mjs,cjs,d.ts}`（对应 [src/exports/index.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/exports/index.ts)）
     - `./login` -> `./dist/login/index.{mjs,cjs,d.ts}`（对应 [src/exports/login.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/exports/login.ts)）
     - `./utils` -> `./dist/utils/index.{mjs,cjs,d.ts}`（对应 [src/exports/utils.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/exports/utils.ts)）
     - `./mrc` -> `./dist/mrc/index.{mjs,cjs,d.ts}`（对应 [src/modules/mrc.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/modules/mrc.ts)）
     - `./activity` -> `./dist/activity/index.{mjs,cjs,d.ts}`（对应 [src/exports/activity.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/exports/activity.ts)）
   - **因此必须先构建**：外部项目引入前，需先在该仓库执行 `pnpm install && pnpm run build`（调用 `tsup` 按 [tsup.config.ts](file:///home/kilome/projects/miguMusic-api-enhanced/tsup.config.ts#L7-L30) 编译 ESM + CJS + `.d.ts` 到 `dist/`）。
2. **外部 Node.js / TypeScript 项目引入方式与文档勘误**：
   - 正确包名与子路径导出为 `migu-api-enhanced` 与 `migu-api-enhanced/login` 等（[package.json](file:///home/kilome/projects/miguMusic-api-enhanced/package.json#L2, L11-L37)、[README.md](file:///home/kilome/projects/miguMusic-api-enhanced/README.md#L114-L118)）。注：[passport.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/passport.md#L3) 与 [resource.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/api/resource.md#L46) 中误写为 `@migu-api-enhanced/login` / `@migu-api-enhanced/mrc`，切勿按 `@` scope 导入。
   - **仅支持命名导入**（如 `import { searchSongPC, checkCanListen, addSongToMyList, getPacmToken } from 'migu-api-enhanced'`、`import { loginNP, loginPhone } from 'migu-api-enhanced/login'`）。注意 [npm-package.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/npm-package.md#L44-L74) 与 [test-factory.mjs](file:///home/kilome/projects/miguMusic-api-enhanced/test/test-factory.mjs#L4) 提到的 `createClient` 已在 `> 2.27.1` 版本移除，当前 [src/exports/index.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/exports/index.ts) 中不存在 `createClient`。
3. **运行时、依赖与环境变量要求**：
   - **Node.js 版本**：要求 `>= 18`（[package.json](file:///home/kilome/projects/miguMusic-api-enhanced/package.json#L62)、[tsup.config.ts](file:///home/kilome/projects/miguMusic-api-enhanced/tsup.config.ts#L25-L26) 设置 `target: 'es2022'`、`shims: false`，依赖 Node 18+ 原生 `fetch`/`TextEncoder`/`TextDecoder`）。
   - **运行期依赖**：生产 `dependencies` 仅有 `axios`（`^1.13.5`）和 `crypto-js`（`^4.2.0`）（[package.json](file:///home/kilome/projects/miguMusic-api-enhanced/package.json#L100-L103)），不引入 `hono` 等服务端框架依赖。
   - **环境变量**：全仓检索 `process.env` 与 `hono/adapter` 结果显示，环境变量（`ALLOWED_ORIGINS`、`USE_DATABASE`、`AUTO_STORE_URL`、`HOME_REDIRECT_URL`、`PORT`、`HOST`）**仅存在于服务端入口、路由与中间件**（[app.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/app.ts#L5, L31, L100, L107-L108)、[bun.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/adapters/bun.ts#L7-L12)、[url.service.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/routers/url.service.ts#L9)、[urlSaver.ts](file:///home/kilome/projects/miguMusic-api-enhanced/src/middleware/urlSaver.ts#L2)）。**作为本地 SDK 导入使用时不需要设置任何环境变量**。
   - **其他注意事项**：
     - 不要对传给 SDK 的查询参数做手动 `encodeURIComponent`（[npm-package.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/npm-package.md#L78)），内部 `axios` 的 `params` 会自动编码；
     - [beforeUse.md](file:///home/kilome/projects/miguMusic-api-enhanced/docs/beforeUse.md#L15) 提示部分接口（如播放地址）需中国大陆网络环境；
     - `miguMusic-api-enhanced` 自身 [package.json](file:///home/kilome/projects/miguMusic-api-enhanced/package.json#L104-L106) 带有 `"workspaces": ["."]`，在 `pnpm` 项目中通过本地路径（`file:../miguMusic-api-enhanced`）引入时，需确保先在该目录完成 `dist/` 构建并安装其 `dependencies`（`axios`、`crypto-js`）。

---

## 四、对后续架构与联调的直接影响（待验证清单）

1. **实网联调验证项**（本地静态代码无法替代的运行期事实）：
   - `searchSong` 与 `searchSongPC` 实网返回的 `playNumDesc` 是否均有值、格式如何（如 `"1.2万"` 还是空串）；
   - `checkCanListen` 的实际返回 JSON 结构（确认表示可听/VIP/无版权的字段名与取值）；
   - `getUserMyList` 实际返回的列表容器字段名（与 `PlaylistInfo.musicListId` 核对）及 `getPlaylistSong` 对新建/私密自建歌单是否实时可见；
   - `pacmtoken` 实际有效时长及调用 `queryUserInfo` / `getUserMyList` 时触发 `Set-Cookie` 滚动刷新 `newPacmToken` 的条件与非 `000000` 失效错误码。
2. **明确规避项**：
   - 不要调用 `getOpNum` 获取单曲播放量（它写死了 `resourceType=2021` 歌单类型）；
   - 不要依赖 `matchPlaylist` 解析汽水音乐链接；
   - 不要用 `checkToken` 或 `getPacmToken` 做 token 刷新。
