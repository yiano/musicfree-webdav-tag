# MusicFree WebDAV 标签歌词插件

> ⚠️ **AI 生成插件（AI-generated plugin）**：本插件由 AI 辅助编写，仅供学习与自用，请自行评估风险，作者不对任何数据丢失或使用后果负责。

一个给 [MusicFree](https://github.com/maotoumao/MusicFree)（安卓版 / 桌面版）用的 **WebDAV 音源插件**。核心能力：直接从音频文件的内嵌标签里读取**歌词**与**专辑名**，并把常见的逐字歌词格式还原成横向滚动 + 逐字高亮。

## 功能

- 从 WebDAV 扫描音频文件（可多目录、递归），把文件夹映射成歌单
- 读取内嵌歌词：FLAC(Vorbis Comment)、MP3(ID3v2 USLT)、OGG、MP4(©lyr)、APE
- 读取内嵌专辑名（TALB / album 标签）
- **逐字歌词**：支持以下写法，统一转成 MusicFree 1.0.1+ 的结构化 `lines`
  - 行内逐字 LRC：`[00:00.00]桃[00:00.04]花[00:00.23]诺`（QQ音乐 / LDDC 导出常见）
  - 增强型 LRC：`<00:00.00>桃<00:00.04>花`
  - QRC：`(start,dur)` 逐字
  - KRC：`<off,dur,0>` 逐字
  - 标准行级 LRC
- 自动修正「一个字一行」的竖排歌词，重排成正常横向整句
- 内嵌歌词若同时含**罗马音/拼音行**（与原文同一时间戳、纯拉丁字母），会作为 `romanization` 返回并显示（三行：音译/原文/译文）；兼容 LDDC 把罗马音时间标成『上一句结束』的写法，会自动归位到对应句
- 歌单：`searchPath` 下第一层文件夹（如歌手目录）会作为**聚合歌单**，点开默认递归包含其子孙目录全部歌曲
- 搜索结果默认按**修改时间新→旧**排序（可用 `sortOrder` 调整）
- 歌词搜索返回的候选用**合成 id**（`lyr1:...`），避免被 MusicFree 判定为「不能关联到自身」
- 完整路径作为歌曲 ID，重启后能续播
- 全局歌词偏移（正数提前 / 负数推迟）；`[offset:]` 按标准处理（正值=歌词提前，与 foobar 等一致）

## 安装

1. 下载本仓库的 `webdav_tag.js`；
2. 打开 MusicFree →「插件管理」→ 添加插件：
   - 安卓：右上角加号 →「从本地文件安装」或「从网络地址安装」；
   - 桌面：安装插件 → 本地安装 / 网络链接（链接须以 `.js` 结尾）。

安装后在插件设置里填用户变量：

| 变量 | 说明 |
| --- | --- |
| `url` | WebDAV 地址，如 `https://example.com/dav` |
| `username` | 用户名 |
| `password` | 密码 |
| `searchPath` | 存放歌曲的路径，多个用逗号分隔，如 `/Music,/Audio` |
| `globalOffset` | 全局歌词偏移(ms)，正数提前、负数推迟，默认 0 |
| `sortOrder` | 排序方式：默认 `mtime-desc`（修改时间新→旧）；可选 `mtime-asc` / `name` / `name-desc` / `path`(服务器顺序) |
| `playlistRecursive` | 歌单是否递归包含子目录：`1`（默认，点开歌单含其所有子目录歌曲）/ `0`（只列该文件夹直属歌曲） |
| `playlistTree` | 目录树编号模式：`1`（默认，每个文件夹一层歌单，标题带 `1 / 1.1 / 1.1.2` 编号）/ `0`（旧的平铺模式，只列含歌文件夹） |
| `structuredLyric` | `1`（默认）返回逐字结构 `lines`；`0` 只返回行级歌词 `rawLrc`（个别机型歌词不显示时用于排查） |
| `debug` | `1` 时在专辑栏末尾显示 `DBG:...` 取词错误原因，用于排查桌面/网络问题；默认关 |

## 订阅导入

MusicFree →「插件设置 → 订阅」，填入：

```
https://raw.githubusercontent.com/yiano/musicfree-webdav-tag/main/subscription.json
```

即可一键安装/更新本插件。

## 歌单目录树（playlistTree）

默认开启。`searchPath` 下每一层文件夹都会成为一个歌单，标题带层级编号，例如：

```
1 周深
1.1 周深-01_录音室
1.1.1 专辑
1.1.1.1 反深代词
```

点任一歌单默认递归列出它下面的全部歌曲；搜索时按完整路径匹配，搜「周深」会列出整棵子树。设 `playlistTree=0` 可回到旧的平铺模式。

## 歌单 tab 与 专辑 tab 的区别

- **歌单 tab**：按目录层级展示（`playlistTree` 控制编号），列出**所有层级**的文件夹；点开默认**递归包含子目录**歌曲（`playlistRecursive` 控制）。
- **专辑 tab**：只列出**直接包含音频文件**的文件夹（即专辑），不列中间层、不做聚合；点开只列该文件夹的**直属**歌曲（不含子目录）。

## 已知限制

- 歌词/专辑完全来自文件内嵌标签，没打标签的歌就没有；
- 不读取封面；
- 取标签请求双通道：安卓用 fetch、桌面/失败时回退 axios；文件名含空格/非 ASCII 时自动 URL 编码重试；
- 兼容「ID3v2 头 + FLAC」这类不规范容器（歌词在 FLAC 的 Vorbis Comment 里也能读到）；
- 主要在安卓端实测，桌面端未充分验证；
- 播放前会拉取文件头部 1MB 用于解析标签，超大曲库或超大内嵌封面会稍慢；
- 文件列表缓存 1 小时，歌曲增删后请稍候或重启插件；
- 仅支持 WebDAV Basic 认证。

## 致谢 / 来源

本插件基于以下项目改写：

- [maotoumao/MusicFreePlugins](https://gitee.com/maotoumao/MusicFreePlugins)（GPL-3.0）
- [mcck-tools webdav.js](https://gitee.com/mcck-tools/other/raw/master/musicfree/webdav.js)

## 许可

[GPL-3.0](./LICENSE)。因为基于 GPL-3.0 的 MusicFreePlugins 改写，需沿用同一许可证并保留署名。

## 免责声明

本项目仅供学习交流，插件本身不提供任何音乐内容。请确保你使用/分发的音乐文件合法拥有版权。
