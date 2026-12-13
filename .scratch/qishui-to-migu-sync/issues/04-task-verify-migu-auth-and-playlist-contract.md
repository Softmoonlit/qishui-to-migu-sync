# 实测咪咕账号登录态、Token 刷新与自建歌单读写契约

Type: task
Status: open
Blocked by: 02

## 问题（Question）

基于 [调研咪咕音乐登录保活、搜索播放量与歌单写入接口](./02-research-migu-auth-search-and-playlist.md) 查明的鉴权与歌单写入契约，在敲定咪咕鉴权保活与歌单写入规格前，需配合用户获取有效的咪咕登录态（`pacmtoken`），对真实上游执行受控验证：

1. 验证 `checkToken`、`getUserMyList` 在真实 `pacmtoken` 下的响应结构，观察 `ckfetch` 是否在普通调用时下发 `newPacmToken` 还是仅在临近过期时下发。
2. 定位或创建用户的测试/正式**目标歌单**，实测 `getPlaylistSong` 读取现有歌单曲目列表的分页与 ID 字段对应关系。
3. 实测向自建歌单调用 `addSongToMyList` 传入单首/多首 `contentId`，以及重复传入歌单中已存在 `contentId` 时的真实上游行为（自动幂等忽略、产生重复条目还是报错），并确认本地凭据安全存放路径。
