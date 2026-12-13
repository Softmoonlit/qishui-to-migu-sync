# 调研咪咕音乐登录保活、搜索播放量与歌单写入接口

Type: research
Status: resolved

## 问题（Question）

针对本地 `../miguMusic-api-enhanced` 一手源码（`src/exports/`、`src/modules/`、`src/utils/`、`package.json`、`tsup.config.ts`、`test/` 等），查清以下事实以支撑咪咕鉴权保活、**曲库匹配**与**目标歌单**写入决策：

1. **登录与 `pacmtoken` 滚动刷新机制**：梳理 `src/exports/login.ts`（`login_np.ts`、`login_phone.ts`、`login_sim.ts`、`login_oneclick.ts`）及 `passport_checkToken.ts`、`passport_pacmToken.ts`、`src/utils/h5fetch.ts`（`ckfetch`）的实现——如何获取初始 `pacmtoken`？`ckfetch` 返回 `newPacmToken` 的提取逻辑是什么？`checkToken` 与 `getPacmToken` 能否用于定时保活或刷新？Token 失效时上游返回什么错误特征？
2. **搜索结果结构、播放量与可听性字段**：对比 `searchSong` 与 `searchSongPC`（`src/modules/search.ts`）的入参和返回字段——搜索结果中是否直接包含播放量/热度字段、默认排序规则、版权/VIP/无版权可听性标记，以及 `songId` / `contentId` / `copyrightId` 的映射关系？若搜索结果不含播放量，`getOpNum`（`src/modules/opNum.ts`）和 `checkCanListen`（`src/modules/can-listen.ts`）的入参、是否支持批量及调用成本如何？此外，`matchPlaylist`（`src/modules/playlist_match.ts`）是否支持汽水音乐链接或仅支持特定平台？
3. **自建歌单读写与本地 SDK 引入要求**：核查 `getUserMyList`、`addUserMyList`、`getPlaylistInfo`、`getPlaylistSong`、`addSongToMyList` 所使用的歌单 ID 与曲目 ID 字段类型（确认 `addSongToMyList` 的 `contentIds` 具体传哪个字段）、分页参数与批量写入格式；同时确认从外部 Node.js/TypeScript 项目直接引入该仓库 SDK 时应如何构建与导入（`dist/` 构建产物 vs 源码直引、环境变量要求）。

## 结论（Answer）

完整源码调研报告见：[02-migu-auth-search-and-playlist.md](../research/02-migu-auth-search-and-playlist.md)。

核心事实结论：
1. **两阶段登录与 `pacmtoken` 滑动保活**：`loginNP`/`loginPhone` 等仅返回一次性 Passport ST `token`，须紧接着调用 `getPacmToken(token)` 换取初始 `pacmtoken`。`checkToken` 走 `h5fetch` 丢弃响应头，**只能探活不能刷新**；只有走 `ckfetch` 的用户态接口（如 `getUserMyList`、`queryUserInfo`）会从 `Set-Cookie` 提取 `newPacmToken`（仅非空时方可覆盖本地值）。一旦彻底过期无法自举续期，须触发**告警通知**人工重登。
2. **播放量与可听性关键陷阱**：`getOpNum` 源码将 `resourceType=2021`（歌单）写死在 URL 中，**查的是歌单而非单曲播放量**，不可直接用于单曲热度排序；而 `searchSong` / `searchSongPC` 的候选条目自带 `playNumDesc: string` 及默认相关度/热度序，且支持通过 `checkCanListen(contentIds)` 批量（逗号分隔 18 位 `contentId`）校验可听性。`matchPlaylist` 无任何证据支持汽水链接。
3. **目标歌单读写与本地构建要求**：歌单 ID 字段为 `musicListId`；`addSongToMyList` 的 `contentIds` 与 `getPlaylistSong` 的 `songList[i].contentId` 均为 **18 位 `contentId`**（可直接对齐去重，但注意 `getPlaylistSong` 不带 `pacmtoken`，若**目标歌单**设为私密需实测可达性）。`miguMusic-api-enhanced` 当前无 `dist/` 与 `node_modules/`，引入前须先执行 `pnpm install && pnpm run build`。
