# 实测咪咕账号登录态、Token 刷新与自建歌单读写契约

Type: task
Status: resolved
Assignee: wayfinder-agent
Blocked by: 02

## 问题（Question）

基于 [调研咪咕音乐登录保活、搜索播放量与歌单写入接口](./02-research-migu-auth-search-and-playlist.md) 查明的鉴权与歌单写入契约，在敲定咪咕鉴权保活与歌单写入规格前，需配合用户获取有效的咪咕登录态（`pacmtoken`），对真实上游执行受控验证：

1. 验证 `checkToken`、`getUserMyList` 在真实 `pacmtoken` 下的响应结构，观察 `ckfetch` 是否在普通调用时下发 `newPacmToken` 还是仅在临近过期时下发。
2. 定位或创建用户的测试/正式**目标歌单**，实测 `getPlaylistSong` 读取现有歌单曲目列表的分页与 ID 字段对应关系。
3. 实测向自建歌单调用 `addSongToMyList` 传入单首/多首 `contentId`，以及重复传入歌单中已存在 `contentId` 时的真实上游行为（自动幂等忽略、产生重复条目还是报错），并确认本地凭据安全存放路径。

## 结论（Answer）

已在 `../miguMusic-api-enhanced` 完成本地依赖安装与构建（`pnpm install && pnpm run build`），并配合用户使用真实咪咕 `pacmtoken` 完成全链路受控实测（所有凭据均脱敏处理、未写入仓库或工单）。核心运行时事实如下：

### 1. 鉴权响应结构与 `pacmtoken` 滑动刷新机制（关键约束）
- **`checkToken(pacmtoken)` 响应特征**：
  - 有效时返回 `{"code":"000000","info":"成功"}`；
  - 空字符串返回 `{"code":"850001","info":"未登录"}`；
  - 无效/畸形值返回 `{"code":"850003","info":"内部错误"}`。
- **`ckfetch` 每次普通调用均下发全新 `newPacmToken`，且单次 TTL 仅为 2 小时**：
  - 实测调用 `queryUserInfo`、`getUserMyList`、`addUserMyList`、`addSongToMyList`、`getUserLikeList` 共 7+ 次普通请求，**100% 在响应头下发了与旧值不同的 `newPacmToken`**（115 字符），`Set-Cookie` 属性为 `Expires=<当前 UTC + 2 小时>; Domain=migu.cn; Path=/`。
  - 轮换后旧 `pacmtoken` 短时间内仍可通过 `checkToken`（不会瞬间失效导致并发雪崩），但超过 2 小时窗口即过期。因此程序每次调用 `ckfetch` 接口拿到非空 `newPacmToken` 时须立即原子落盘，且**无人值守保活周期必须明显小于 2 小时**（供工单 07 决策）。
- **用户态接口实际顶层结构（修正静态预期）**：
  - `getUserMyList(pacmtoken, 0, 1, 20)` 的 `list` 与 `totalCount` 位于 `res.data` 顶层（`{ code: "000000", info: "success", totalCount, list: [{ musicListId, title, musicNum, ownerId, status, ... }] }`），并非嵌套在 `res.data.data` 下。
  - `queryUserInfo(pacmtoken)` 顶层键为 `['code', 'info', 'userInfoItem']`。

### 2. 自建歌单读取通道陷阱与正确分页契约
- 已通过 `addUserMyList(pacmtoken, '汽水同步测试歌单')` 新建测试歌单，返回 `{"code":"000000","info":"操作成功","data":"237996173"}`（`musicListId = "237996173"`；可复用或后续更换为正式**目标歌单**）。
- **`getPlaylistSong`（不带 `pacmtoken`）不可用于读取自建歌单**：实测向新歌单写入 4 首曲目后，`getPlaylistSong` 先返回 `totalCount: 0, songList: []`，随后返回 `{"code":"199999","info":"系统繁忙，请稍后重试"}`；不带登录态的 `getPlaylistInfo` 亦无 `data` 体返回。
- **可靠读取通道为带 `pacmtoken` 的 `getUserLikeList(playlistId, page, size, pacmtoken, userId)`**（`userId` 取自 `getUserMyList` 的 `ownerId`）：
  - 实测分页完全精确（`page=1, size=2` 与 `page=2, size=2` 均返回 `code: "000000"`、`data: { totalCount: 4, publishTime, songList: [...] }`，按最新添加倒序排列）；
  - `songList[i]` 包含 18 位 `contentId`、`songId`、`copyrightId`、`songName`，与搜索结果 `contentId` 100% 精确对齐，且接口同时返回 `newPacmToken`。

### 3. `addSongToMyList` 单首/批量与重复写入幂等契约
- **单首写入**：返回 `{"code":"000000","info":"操作成功","data":{"musicListId":"237996173","successNum":"1","fail2LocalCheckContentIdList":[],"fail2RepeatContentIdList":[]}}`（注意 `successNum` 为字符串）。
- **多首批量写入**：逗号分隔传入 2 首新 `contentId`，返回 `successNum: "2"`，全部成功入单。
- **重复写入（单首已存在）**：上游**自动幂等忽略且不报错、不产生重复条目**，返回 `code: "000000"`, `successNum: "0"`, `fail2RepeatContentIdList: ["600902000006889010"]`。
- **混合批量写入（1 首已存在 + 1 首新曲目）**：上游**部分成功并自动跳过重复项**，返回 `code: "000000"`, `successNum: "1"`, `fail2RepeatContentIdList: ["600902000006889010"]`，最终歌单曲目数精确为 4 首无重复。

### 4. 顺带验证的公开搜索与可听性契约（支撑工单 06）
- `searchSong(text, page)` 返回 `code: "000000"` 与 `data.items`（20 条），每条 `.song` 稳定包含中文数量词 `playNumDesc`（实测样本 `"5.0亿"`、`"1.6万"`、`"7367"`）及 `showTags`（含 `"vip"` 等）。
- `searchSongPC(text, page, size)` 实网返回**裸数组**（`SongItem[]`，长度 20，忽略 `size` 参数），与仓库 TS 类型声明 `ApiResponse<...>` 不一致；后续**曲库匹配**建议优先使用结构稳定的 `searchSong`。
- `checkCanListen(contentIds)` 实网返回 `{"code":"000000","info":"操作成功","data":{"canListenRespItemList":[{"contentId":"...","canListen":false,"limitLength":true}, ...]}}`。

### 5. 本地凭据安全存放路径
- 与汽水凭据统一存放于仓库外 `~/.config/qishui-migu-sync/credentials.json`（父目录 `0700`、文件 `0600`），写入 `migu` 分区：`{ "migu": { "pacmtoken": "...", "updatedAt": "..." } }`，每次捕获非空 `newPacmToken` 立即覆盖落盘，日志与工单严禁输出明文。
