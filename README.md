# FlowUs 同步

把 FlowUs 里**已经授权给机器人的页面**单向同步到 Obsidian 库，写成 Markdown。只读 FlowUs 官方 V2 API（`https://api.flowus.cn`），不抓取网页，也不依赖非官方插件。不会把笔记写回 FlowUs。

这不是 FlowUs 或 Obsidian 的官方插件，也没有发布到社区插件市场。

## 使用前

1. **空间必须是付费版。** 个人免费版和团队免费版调用 V2 API 会返回 403，同步无法开始。
2. 打开 [开发者中心](https://flowus.cn/dev/integrations)（也可以从「空间设置 → 已授权应用 → 开发者中心」进入），创建一个**内部应用插件**，选中你的空间。
3. 能力只勾选 **「读取内容」**。这个插件不会创建、修改或删除 FlowUs 内容，不需要写入权限。读取内容对应 `pages.read`、`blocks.read`、`databases.read` 和 `search.read`。
4. **把要同步的页面授权给这个应用。** 授权是按页面生效的，包含该页面下面的子页面。把页面移进空间、或者自己在网页里看得到，都不等于机器人有权限。
5. 复制 **「机器人授权码」**。它只会填进 Obsidian 插件设置，不要发到聊天、不要写进笔记、不要提交到仓库。

官方说明：

- [V2 概览](https://flowus.cn/developer-api/v2/zh/getting-started/overview)
- [认证与权限](https://flowus.cn/developer-api/v2/zh/getting-started/authentication-and-scopes)
- [OpenAPI](https://api.flowus.cn/v2/openapi.json)

## 安装到库里

插件未上架。把构建好的三个文件放进库的插件目录，文件夹名必须是 `flowus-sync`：

- `manifest.json`
- `main.js`
- `styles.css`

仓库里已经带有构建好的 `main.js`。也可以自己构建（见下文）。

示例（按你自己的库路径替换，此处只是示例）：

```text
<VaultFolder>/.obsidian/plugins/flowus-sync/
```

然后：

1. 重新加载 Obsidian，或重启一次。
2. 打开「设置 → 第三方插件」，关闭安全模式。
3. 启用 **FlowUs 同步**。目标版本是 Obsidian 1.15 及以上（在 1.15.1 上开发）。
4. 打开插件设置，把机器人授权码贴进密码框，点「测试连接」。
5. 确认目标文件夹（默认 `FlowUs`），再点「同步全部」，或使用命令面板 / 左侧功能区图标。

手机端也可以用，请求走 Obsidian 的 `requestUrl`，不依赖桌面网络栈。

## 插件里怎么同步

- **同步全部内容**：工作区级授权（`X-Resource-Scope: workspace`）走 `GET /v2/workspace/pages`，再按分区的 `next_cursor` 翻页，然后用 `GET /v2/pages?parent_id=` 逐层下钻。页面级授权不会调用侧边栏接口；响应头缺失或不是 `workspace` 时也不会调用。页面级授权从 `GET /v2/pages`（不带 `parent_id`）列出已授权的顶层，再往下走。
- **同步当前页面**：当前笔记的 frontmatter 里要有 `flowus_id`，并且文件就在同步文件夹内。
- **自动同步默认关闭。** FlowUs 没有内容变更 webhook。需要的话可以选 15 分钟到 6 小时，它只是定时重跑同一套手动同步。
- 页面正文用 `GET /v2/pages/:page_id/content/markdown`（需要 `pages.read` 和 `blocks.read`）。
- 多维表用 `GET /v2/databases/:id` 和 `POST /v2/databases/:id/query`（这是查询，不是写入）。默认每条记录再写成一篇笔记，汇总页留一张表。可以在设置里关掉独立笔记。
- 思维导图用 `GET /v2/mind-maps/:id`，写成嵌套列表。
- 分页 `page_size` 最大 100，顺着 `next_cursor` / `has_more` 走。

目录会按 FlowUs 的父子关系落到同步文件夹里。同名笔记会加上页面 id 的短后缀。没有 `flowus_id` 的本地笔记不会被覆盖。

### 和本地修改冲突时

每次写入会在 frontmatter 里记下 `flowus_id`、`flowus_last_edited`、`flowus_synced_at` 和正文指纹 `flowus_body_hash`。下次同步：

- 远端没变、本地也没改：跳过，不再请求正文。
- 远端变了、本地指纹仍对得上：更新这篇笔记。标题变了且本地没改过时，会移动到新路径。
- 本地正文或 frontmatter 和上次写入的指纹不一致：视为你改过，**跳过，不覆盖**。
- FlowUs 里已经删除的页面会留在库里，避免误删你补过的内容。要清理请自己删。
- 只在同步文件夹里写文件。文件夹外的笔记即使带了 `flowus_id` 也不会被当前页同步改写。

### 图片和附件

同步一篇页面时，除了 Markdown 正文，还会把图片、文件、音频和视频下载到库里：

- 块来自 `GET /v2/blocks/:id/children`（往下走进折叠、分栏等容器，不走进子页面）。需要新的临时链接时，再 `GET /v2/blocks/:id` 读一次该块。
- Markdown 里已经写成图片或文件链接的地址也会下载。官方 Markdown 是简化导出，缺了的图片会补在笔记末尾的「附件」一节，不会只留下过期的临时链接。
- 多维表的「文件」属性会下载到对应记录笔记旁；没有单独记录笔记时，放在多维表笔记旁。

文件在同步目录内、笔记旁边的文件夹里，文件夹名是「笔记名 attachments」。例如笔记是 `FlowUs/项目/需求.md`，图片在 `FlowUs/项目/需求 attachments/`。文件名会去掉路径和非法字符，并加上稳定的短前缀，避免重名。不会写到同步目录外面。

图片用本地 Markdown 嵌入，例如 `![说明](<需求 attachments/图片.png>)`。其他文件用本地链接。Obsidian 可以直接打开。

限制和失败时的行为：

- 插件不按文件大小跳过附件，也不看 Content-Length 提前放弃。FlowUs 自己的上传上限是 100MB，那是 FlowUs 的限制，不是这个插件的。
- 下载失败（链接过期、403、404、超时或断网）时，这一页的其余内容仍会写入。结果摘要里有警告，笔记里留下说明和原链接。若上次已经下载成功，会尽量留着旧文件。
- 临时链接先不带授权头下载。若返回 401 或 403，再用当前授权码重试一次。外链不会附带授权码。授权码不会写进笔记。
- 块上的临时链接失败后，会重新读取该块拿新地址，并再试一次。
- 列出块的请求计入每分钟 120 次的 API 限额。文件字节走临时链接，不占这份额度。
- 再次同步时，页面有变化会覆盖对应附件。插件只删除自己记在 frontmatter `flowus_managed` 里、且这次不再引用的文件，不会删你放在同一文件夹里的其他文件。
- 本地改过的笔记仍整篇跳过，里面的附件也不会重写。下载失败的附件下一轮还会再试，这篇笔记不会被当成「未变化」整篇跳过。
- 页面封面和文件图标这次不下载。

授权码保存在本库 `.obsidian/plugins/flowus-sync/data.json`。如果库会通过网盘或 Obsidian Sync 同步，插件数据可能一起走，请只在你信任的设备上填写。

## 请求频率

[通用约定](https://flowus.cn/developer-api/v2/zh/reference/conventions)写明稳态额度是每分钟 **120** 次。OpenAPI 对 429 还描述了 180 次 / 60 秒和最多 4 个并发的准入限制。插件按更紧的稳态额度自己限速：60 秒内最多 120 次、两次请求至少间隔 500 毫秒、同时最多 4 个请求。遇到 `429 rate_limited` 或 `503` 时先等 `Retry-After`（没有或小于 1 秒就指数退避），不会立刻重试。多次退避后仍被限流，同步停止并提示。

## 常见错误

| 情况 | 插件里的说明 |
| --- | --- |
| 401，授权码缺失、无效或过期 | 请到开发者中心重新复制「机器人授权码」 |
| 403，个人免费版或团队免费版 | 开放接口只对付费空间开放 |
| 403，机器人没有访问指定页面的权限 | 到应用插件里勾选页面。把页面移入空间不会自动授权 |
| 空间 `export_disabled` | 空间关闭了导出，无法把正文写成 Markdown |
| 没有 `pages.read` / `blocks.read` | 请只勾选「读取内容」后重新复制授权码 |
| 网络失败 | 连不上 `api.flowus.cn` |

页面级 403 会记入结果并继续同步其他页面。401、限流耗尽、断网会停掉这一轮。测试连接可以先看空间名、计划、授权范围和导出开关。

## 本地构建

需要 Node.js 20 或以上。类型声明用的是目前 npm 上最新的 `obsidian@1.14.4`（1.15 的类型包还没发布）。插件只用 1.15 仍兼容的稳定 API：`Plugin`、`requestUrl`、库文件读写和设置页。

```bash
npm install
npm test
npm run build
```

`npm test` 会做类型检查，并跑授权范围、分页、限流退避、frontmatter 冲突、目录写入和附件下载的测试。`npm run build` 生成 `main.js`。

## 许可

MIT。
