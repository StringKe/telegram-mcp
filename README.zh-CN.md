# telegram-mcp

[English](README.md)

本机常驻的 Telegram 用户账号服务，附带 Claude Code 插件。daemon 用 MTProto（mtcute）登录你自己的账号，在 `http://127.0.0.1:47101/mcp` 上以 MCP（Streamable HTTP，无状态）提供读取、搜索、发送消息等工具，在 `ws://127.0.0.1:47101/watch` 上推送一个会话或话题的新消息。

只服务本机：只监听 `127.0.0.1`，只接受 Host 是本机回环地址、且 Origin 为空或同为本机的请求（MCP SDK 自带的 Host 与 Origin 校验，挡 DNS rebinding 与网页跨站调用），不带 token。

## 安装（Claude Code 插件）

在 Claude Code 的提示符里：

```
/plugin marketplace add stringke/telegram-mcp
/plugin install telegram-mcp@telegram-mcp
```

或在 shell 里：

```
claude plugin marketplace add stringke/telegram-mcp
claude plugin install telegram-mcp@telegram-mcp --scope user
```

装好后对 Claude 说「设置 Telegram MCP」，或运行 `/telegram-mcp:telegram-setup`。这个 skill 会：把 daemon 复制到 `~/.local/share/telegram-mcp/app` 并装依赖；引导你在 https://my.telegram.org 申请 `api_id` / `api_hash` 并写入本机配置；让你在自己的终端扫码登录；在 macOS 上注册成 launchd 常驻服务；最后调一次 `get_me` 确认。插件更新后再运行一次 setup，让常驻服务换到新代码。

插件带两个 skill：`telegram`（读、搜、发、话题、盯回复的操作说明）与 `telegram-setup`（安装、登录、常驻、卸载）。工具名是 `mcp__plugin_telegram-mcp_telegram__<工具>`。

## 手动安装（任意 MCP 客户端）

需要 Bun 1.4 以上。

```
git clone https://github.com/stringke/telegram-mcp.git
cd telegram-mcp
bun install --frozen-lockfile
bun run configure        # 输入 api_id 与 api_hash，写进 ~/.config/telegram-mcp/config.json（权限 600）
bun run login            # 终端出二维码，用手机 Telegram 的「设置 -> 设备 -> 连接桌面设备」扫
bun run service:install  # macOS：装成 launchd 常驻服务；其他系统用 bun run serve 前台运行
```

然后在客户端里登记 MCP，例如 Claude Code：

```
claude mcp add --transport http --scope user telegram http://127.0.0.1:47101/mcp
```

skill 可以把 `skills/telegram` 链进 `~/.claude/skills/telegram`。

| 命令 | 作用 |
|---|---|
| `bun run configure` | 交互输入 API 凭据，写进配置文件 |
| `bun run login` | 扫码登录，开了两步验证会再要密码；已登录就报告是谁 |
| `bun run serve` | 前台运行 daemon，Ctrl-C 停止 |
| `bun run service:install` | macOS：装成 launchd 常驻服务（`~/Library/LaunchAgents/io.github.stringke.telegram-mcp.plist`），开机自启、退出自动拉起 |
| `bun run service:uninstall` | 停止并移除常驻服务 |

常驻服务记的是安装时的目录与 bun 绝对路径：更新代码或升级 bun 后重新 `service:install` 一次。安装时 shell 里设了的 `TELEGRAM_*` 开关（目录、端口与保留天数）一并写进 plist，改开关后重新安装一次。API 凭据用 `bun run configure` 存在配置文件里时不进 plist；只靠 `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` 环境变量提供时会写进 plist（权限 0600），因为 launchd 不继承 shell 环境。

## 配置

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` | 无 | MTProto 应用凭据；两者都设了时优先于配置文件 |
| `TELEGRAM_CONFIG_DIR` | `~/.config/telegram-mcp` | `config.json`（API 凭据）与可选的个人口吻 `voice.md` |
| `TELEGRAM_STATE_DIR` | `~/.local/state/telegram-mcp` | 会话、inbox 与日志 |
| `TELEGRAM_DOWNLOAD_DIR` | `~/Downloads/telegram` | `download_media` 的默认目录 |
| `TELEGRAM_MCP_PORT` | `47101` | 端口；改了要同步改 MCP 客户端里的地址（插件固定用 47101） |
| `TELEGRAM_INBOX_RETENTION_DAYS` | `30` | inbox 事件保留天数，必须是正整数 |

状态目录里的文件：

| 文件 | 内容 |
|---|---|
| `user.session` | mtcute 的会话库，等于这个账号的登录凭据，不要拷给别人 |
| `inbox.sqlite` | `get_new_messages` 读的事件表，以及补收用的各会话已入库最大消息 id 与水位 |
| `daemon.log` | 单行 JSON 日志 |

个人口吻：`skills/telegram/voice.md` 是中性的默认写法。把它复制到 `~/.config/telegram-mcp/voice.md` 按自己的习惯改，`telegram` skill 发消息前会先读它，里面的规则优先（包括发之前要不要先问、发出提问后要不要自动盯回复）。MCP server 的 `instructions` 里也带着解析后的 `voice.md` 路径、本机时区和最硬的几条口吻规则。

口吻只提醒不拦截：`send_message`、`send_file`（说明文字）、`edit_message` 在文本太长、书面腔、带 UTC 时刻、markdown 痕迹等情形下，会在返回里加 `style_warnings` 数组，代理按它改了再发，已发出的用 `edit_message` 改。`send_message` 在同一会话（含话题）60 秒内再发同样的文本（去空白后不少于 15 字）会直接回 `INVALID_INPUT`，不调 Telegram，要改用 `edit_message`；定时消息不受此限。`bun run style-eval` 用同一套检查对比代发与本人手打的消息（`--blind` 出盲测表）。

## HTTP 路由

都过上面的 Host 与 Origin 校验：

| 路由 | 返回 |
|---|---|
| `GET /health` | `logged_in`、`state`（`logged_out`、`connecting`、`ready`、`failed`）与当前账号 |
| `POST /mcp` | MCP |
| `GET /watch?chat=<会话>&topic_id=<话题 id>&include_mine=true` | WebSocket，推送新消息，见「盯新消息」 |

## 工具

参数与返回都是 JSON，时刻一律 UTC ISO 8601，id 一律字符串。`chat` 参数接受 `@用户名`、t.me 链接（含 `t.me/c/...` 与邀请链接）、数字 id、`+国家码手机号` 与 `me`。错误说明与推送帧是中文。

| 工具 | 做什么 |
|---|---|
| `get_me` | 当前账号 |
| `list_dialogs` | 会话列表：类型、标题、用户名、未读数、最后一条消息摘要与时刻、置顶、静音与静音到何时、是否归档、所在文件夹 id；可只看未读或某个文件夹 |
| `list_topics` | 开了话题的超级群里的话题：id、名称、图标、是否关闭 / 置顶 / 隐藏、未读数与未读 @ 数、最后一条消息摘要与时刻 |
| `get_history` | 一个会话的历史消息。默认从新到旧，`before_id` 往前翻；`after_id` 从这条之后最旧的一条起连续往后取，带 `has_more`；`topic_id` 只取一个话题；`text_format: html` 时带格式 |
| `get_messages` | 按 id 取消息；`text_format: html` 时给出带格式的 html，可改后原样发回 |
| `search_messages` | 按关键词搜，可限会话、话题与发送人；会话内用 `before_id` 翻页，全局搜用返回的 `next_cursor` 翻页 |
| `get_new_messages` | daemon 收到的新消息、编辑与删除事件，按 cursor 增量取；`source` 为 `live`（实时收到）或 `catchup`（醒来补收）；`topic_id` 只取一个话题 |
| `sync_now` | 立即对账一次，把漏掉的新消息补进 inbox，返回补收统计 |
| `get_chat` | 会话详情：简介、成员数、链接、我的身份与权限，群和频道还给慢速模式、自毁时长、关联讨论组、入群审批、内容保护、签名、话题模式、默认权限等设置 |
| `get_chat_members` | 群成员 |
| `add_chat_members` | 以本人身份把用户或机器人加进群，只加普通成员，返回没加进去的成员 |
| `resolve` | 把用户名、手机号、链接解析成会话；没加入的邀请链接给出预览（名称、人数） |
| `send_message` | 发文本：markdown / html 富文本（粗体、链接、引用块、剧透、会员表情等）、回复并引用原文一段、发到话题、静默、定时、链接预览开关与位置、私聊消息特效；`keep_line_breaks` 保留段内换行；结果带口吻提醒 `style_warnings`，60 秒内同会话发同样内容被拒 |
| `edit_message` | 改自己发的消息或媒体说明：`text` 整条换，`replace` 只换指定文字或链接地址，其余格式不动；`path` 把媒体消息里的图片、视频或文件换掉，消息 id 不变 |
| `delete_messages` | 删除消息，默认对所有人删除 |
| `forward_messages` | 转发消息，可转进话题、静默、定时，`hide_author` 不显示来源、`hide_caption` 去掉说明 |
| `copy_messages` | 把消息当新消息重发（不带转发头），可发到话题、回复某条、静默、定时，单条可换说明 |
| `mark_read` | 标为已读 |
| `send_file` | 发本机文件或 2 到 10 个文件的相册。jpg、png、webp 按图片（大图）发，视频、GIF、音乐各按对应类型发并带上尺寸和时长（本机有 ffprobe 时），其余按文件发；`role` 发语音或圆形视频；说明文字可带格式、可放在媒体上方，可剧透遮罩、回复、发到话题、静默、定时、私聊消息特效 |
| `send_sticker` | 发贴纸：本机贴纸文件（.webp、.tgs、.webm），或贴纸包里按 emoji / 序号选一张 |
| `send_dice` | 发骰子、飞镖、篮球等随机动画表情 |
| `send_poll` | 在群或频道发投票或测验 |
| `list_scheduled` / `delete_scheduled` | 列出或取消一个会话里还没发出的定时消息 |
| `download_media` | 下载消息里的文件，默认存到 `~/Downloads/telegram/`，文件名带会话 id 和消息 id，重名时加序号，不覆盖 |
| `send_reaction` | 表情回应 |
| `pin_message` | 置顶或取消置顶会话里的一条消息 |
| `list_folders` | 聊天文件夹：id、名称、emoji、置顶 / 包含 / 排除的会话、按类型的包含规则、是否共享文件夹 |
| `create_folder` | 新建文件夹 |
| `update_folder` | 修改文件夹；`add_chats` / `remove_chats` 往里加会话或移出 |
| `delete_folder` | 删除文件夹，会话本身不受影响 |
| `reorder_folders` | 调整文件夹顺序，`"0"` 是「全部会话」页 |
| `mute_chat` / `unmute_chat` | 免打扰到某个时刻或一直免打扰，或取消 |
| `archive_chats` / `unarchive_chats` | 归档或移出归档 |
| `pin_dialog` | 在会话列表里置顶或取消置顶一个会话 |
| `mark_unread` | 给会话打上或去掉「未读」标记 |
| `join_chat` | 用用户名、公开链接或邀请链接加入群或频道 |
| `leave_chat` | 以本人身份退出群或频道，调用前先得到用户确认 |
| `update_chat_profile` | 改群、超级群或频道的名称、简介、公开用户名、头像，需要管理员权限，调用前先得到用户确认 |
| `update_my_profile` | 改自己账号的名字、姓氏、简介、用户名、头像，调用前先得到用户确认 |
| `create_chat` | 新建频道、超级群（可开话题）或普通群 |
| `delete_chat` | 删除自己创建的群或频道及全部历史，要传 `confirm: true` 和与名称一致的 `confirm_title` |
| `update_chat_settings` | 改慢速模式、自毁时长、内容保护、入群审批、发言需先入群、话题模式、签名、新成员看历史、反垃圾、隐藏成员、关联讨论组、默认权限；只传要改的 |
| `update_chat_member` | 对成员封禁、解封、移出、限制、设为管理员、撤销管理员、改头衔；有破坏性的动作要 `confirm: true` |
| `list_invite_links` | 列出邀请链接、主链接或入群申请 |
| `manage_invite_link` | 新建、修改、撤销邀请链接或重置主链接 |
| `handle_join_requests` | 批准或拒绝入群申请，单个或全部 |
| `manage_topic` | 话题群里新建、改名、关闭、重开、置顶、删除话题，隐藏或显示 General；删除要 `confirm` 与话题名 |
| `press_button` | 按消息上的按钮：回调按钮把 bot 的应答带回来，键盘按钮把文字发出去，链接、复制、Web App 等只返回内容不执行；付款按钮不支持 |
| `inline_query` / `send_inline_result` | 向 inline bot 查询结果，再把选中的一条发到会话 |
| `start_bot` | 启动 bot，可带 start 参数 |

### 消息里的按钮、服务消息与媒体

- 消息带按钮时有 `markup`：`type` 是 `inline`（消息上的按钮）、`reply`（输入框下方的键盘）、`reply_hide` 或 `force_reply`；`rows` 里每个按钮有 `row`、`col`、`text`、`kind` 以及对应字段（回调数据 `data_base64`、链接 `url` 等）。用 `press_button` 时按 `row`、`col` 定位，工具会重新取一次消息，`expect_text` 和当前文字不符就拒绝。
- 入库事件里的 `markup` 是收到那一刻的样子，bot 之后可能改过，以 `get_messages` 为准。
- 服务消息（入群、改名、置顶等）带 `action`，含类型和一句中文描述。
- `media` 按类型带尺寸、时长、网页预览、投票、联系人、位置等字段。

### 话题

开了话题（forum）的超级群，消息按话题分开。话题 id 是建话题那条消息的 id，General 话题固定是 `"1"`。没开话题的会话传 `topic_id` 时，读、搜、发与 `/watch` 都回「没有开话题」，所以 `get_new_messages` 带 `topic_id` 时要已登录。

- 消息结果（`get_history`、`get_messages`、`search_messages`、`get_new_messages` 与发出的消息）除 `thread_id` 外带 `topic_id` 与 `topic_name`。不是话题群时两者为 null。
- 话题名缓存在 daemon 进程里：`list_topics` 时整群刷新，新消息到达与读消息时补缓存里没有的，超过一天的下次用到时重取，改名的服务消息到达时立即更新。daemon 重启后缓存清空，用到时再取。取不到名字时 `topic_name` 为 null，消息照常返回，日志记一行警告。
- `get_history` 与 `search_messages` 带 `topic_id` 时走 Telegram 的话题内搜索（`messages.search` 的 `top_msg_id`），`before_id` 按 offset 翻页。
- `get_new_messages` 带 `topic_id` 时只给这个话题的新消息与编辑，不含删除事件；早于 `topic_id` 入库的事件按 `thread_id` 认，General 里的这类旧事件认不出。
- `send_message`、`send_file`、`send_sticker`、`send_dice`、`send_poll` 带 `topic_id` 时发到这个话题，发到 General 不带回复头。先核对这个群开了话题、话题存在。同时给 `reply_to_id` 时回复那条消息，那条消息不在这个话题里就拒绝。

失败时工具回 `isError`，正文是 `{"error": {"code", "message", "retry_after_seconds"?, "applied"?}}`：`code` 是 Telegram 的原始错误码（如 `PEER_ID_INVALID`、`CHAT_WRITE_FORBIDDEN`、`FLOOD_WAIT_30`；`FLOOD_WAIT`、`SLOWMODE_WAIT` 这类限流带 `retry_after_seconds`）或本服务的 `NOT_LOGGED_IN`、`INVALID_INPUT`、`TELEGRAM_UNREACHABLE`、`OUTCOME_UNKNOWN`。`OUTCOME_UNKNOWN` 表示写操作已发出但没收到结果，重发前先查一下是否已经生效。`update_chat_profile` 与 `update_my_profile` 分几步改，中途失败时 `applied` 列出已经改好的字段，`code` 与 `message` 说的是失败的那一步。

## 盯新消息

要及时知道某个群、话题或私聊里别人的回复时，用 Claude Code 的 `Monitor` 工具（或任意 WebSocket 客户端，如 `websocat`）订阅 `ws://127.0.0.1:47101/watch`，每条新消息是一帧，不轮询。用法写在 `skills/telegram/SKILL.md` 里。

- 参数：`chat` 必填，接受与工具相同的写法，其中的 `+`（手机号与 `t.me/+` 邀请链接）要写成 `%2B`；`topic_id` 只盯一个话题；默认不推本人发的，`include_mine=true` 时一起推。
- 连上先发一帧「开始盯 <群名> / <话题名> 的新消息」。参数不对、会话或话题解析失败、daemon 没登录时发一帧「开始盯消息失败：<原因>」并以 1008 断开。
- 之后每条第一次入库的新消息（实时收到与醒来补收的都算，编辑不推）发一帧：`<群名> / <话题名> | <发送者>：<正文>（消息 <id>，回复 <id>，话题 <id>，补收）`，正文超过 1000 字截断。
- 经 MCP 以本人身份发出的消息，Telegram 不当作更新推回来，不会出现在 inbox 与推送里。
- daemon 停机时连接断开，重启后要重新订阅；断开期间的消息用 `get_new_messages` 补看。

## 醒来补收

Telegram 在断线太久后只告诉客户端「差得太多」，不再补发中间的更新，mtcute 会直接跳过那一段（`updates.differenceTooLong` / `channelDifferenceTooLong`）。daemon 用对账把这段补回来：

- 什么时候对账：daemon 连上 Telegram 后一次；每次断线重连成功、追完更新 5 秒后一次；检测到系统刚从休眠里醒来时一次（30 秒一跳的定时器，实际间隔比预期多出一个周期以上就算醒来）；以及手动调 `sync_now`。
- 怎么对：inbox 按会话记着已入库的最大消息 id（`chat_progress` 表）。遍历全部会话，最后一条消息 id 大于记录值的，用 `getHistory` 从记录值往后按从旧到新取，写成 `source: catchup` 的 `new` 事件。已归档且没有未读的会话，有记录值的照常补，没有记录值的只记下当前最大 id。
- 水位：daemon 在线且已对账完时每 30 秒把当前时刻记成水位（`catchup_state` 表）。没有记录值的会话（断线、休眠或停机期间新来私聊的人、新拉进的群）从水位之前的最后一条往后补。还没有水位时是第一次运行，所有会话只记下当前最大 id，不回灌历史。
- 与实时更新去重：同一会话的同一条新消息只入一次（`(chat_id, message_id)` 唯一）。断线到对账完成之前，以及对账没补完、补失败的会话，实时消息不推进记录值，避免中间缺的那段被跳过。
- 节奏：翻页之间停 300 毫秒。`FLOOD_WAIT` 不超过 60 秒的原地等完再取同一页；更长的结束这一轮，按秒数排到之后再跑。单次对账最多取 5000 条，到上限的会话下一跳从断点接着补。补失败的会话按失败次数退避重试（30 秒起翻倍，最长 1 小时）。
- 每次对账在日志写一行「补收完成」或「补收中断，稍后重试」。`sync_now` 遇到已有一轮在跑时直接返回 `status: running`。

inbox 的事件保留 30 天（`TELEGRAM_INBOX_RETENTION_DAYS` 可改），daemon 启动时与之后每天清理一次过期事件；`chat_progress` 不清。

## 注意

- 用的是你本人的账号：发出去的内容对方看到的就是你本人发的。自动化个人账号要遵守 Telegram 的 API 条款，不要用来群发或骚扰，否则账号可能被限制。
- 同一份会话只能一个进程打开，两个进程同时用会被 Telegram 以 `AUTH_KEY_DUPLICATED` 一起踢掉。所以 MCP 走常驻 daemon 的 HTTP，而不是每个会话各起一个 stdio 进程。`bun run login` 发现 daemon 在跑会拒绝执行：先停掉，登录后再启动。
- 会话在别处被注销后，daemon 最迟几分钟内发现，`/health` 变成 `logged_out`，工具回 `NOT_LOGGED_IN`。daemon 处于 `logged_out` 时 `bun run login` 可以直接运行，登录完成后 daemon 自己重新连上，不用重启。
- 断网时普通请求有超时（读 60 秒、写 120 秒，上传下载不限），写请求超时回 `OUTCOME_UNKNOWN`；`/health` 的 `connected` 反映当前是否连着 Telegram。
- daemon 停着的时候收不到实时事件，再启动时由对账补回新消息；编辑与删除事件补不回来。

## 开发

```
bun install
bun run typecheck
bun test
```

测试全部离线，不连 Telegram。发新版本时改 `.claude-plugin/plugin.json` 的 `version`，否则已安装的用户收不到更新。

## 许可

MIT
