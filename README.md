# TSDM MCP

[English](README.en.md)

TSDM MCP 让支持 MCP 的客户端或 AI 助手使用你授权的账号访问天使动漫论坛。服务通过 stdio 在本机运行，底层使用 [TSDM SDK](https://github.com/Benson-mk/tsdm-sdk)。

## 功能

使用账号执行操作时，请指定已授权的账号别名，例如 `A`。下表中的工具名可用于直接调用，也可交给助手作为操作参考。

### 浏览与搜索

| 工具 | 用途 |
| --- | --- |
| `read_forum_board` | 浏览版块及其主题列表，或打开指定分页。 |
| `read_forum_thread` | 阅读主题页面，或根据帖子链接定位到指定楼层。 |
| `search_forum` | 按关键词或作者发起搜索，可添加筛选条件。新搜索可能消耗论坛搜索配额或积分。 |
| `continue_forum_search` | 使用同一账号继续查看已有搜索结果。 |
| `read_forum_member_activity` | 查看指定会员的可见主题与回复，或当前账号自己的草稿。 |
| `continue_forum_member_activity` | 使用返回的分页位置继续查看会员动态。 |
| `read_forum_discovery` | 查看论坛首页、导读、标签、排行榜、统计及趋势。 |
| `continue_forum_guide` | 使用返回的分页位置和同一账号继续查看导读。 |

详见[发现工具接口](docs/ticket-55-replay.md)及[会员动态与筛选搜索接口](docs/ticket-56-replay.md)。

### 收藏

| 工具 | 用途 |
| --- | --- |
| `save_forum_favorite` | 收藏版块或主题。 |
| `list_forum_favorites` | 分页查看已收藏的版块或主题。 |
| `inspect_forum_favorite` | 确认指定版块或主题是否已收藏。 |

### 好友与提及

| 工具 | 用途 |
| --- | --- |
| `list_forum_friends` | 按页或按分组查看当前账号可见的好友。 |
| `list_mention_suggestions` | 查看当前账号的提及建议。 |
| `search_mention_members` | 按精确用户名或 UID 搜索提及对象。 |
| `list_incoming_friend_requests` | 从当前账号的未读提醒中查找收到的好友请求。 |
| `review_friend_request` | 核对指定会员、分组、留言及论坛显示的费用。 |
| `send_friend_request` | 明确确认后，向已核对的会员发出好友请求。 |
| `approve_friend_request` | 明确确认后，接受当前账号收到的指定好友请求。 |

确认时提交本客户端收到的审核凭证和原始选项。参见[好友工具与回放](docs/ticket-50-replay.md)。

### 发帖与回复

| 工具 | 用途 |
| --- | --- |
| `start_forum_thread` | 在指定版块发布普通主题。 |
| `reply_to_thread` | 在指定主题下发表普通回复。 |
| `quote_forum_post` | 引用指定楼层并发表回复。 |
| `edit_own_forum_post` | 编辑当前账号发布的主题首帖或回复。 |
| `review_forum_bounty` | 核对新悬赏的金额与费用，或核对可选为最佳答案的回复。 |
| `confirm_forum_bounty` | 明确确认后发布悬赏或选定最佳答案。 |
| `inspect_forum_bounty` | 查询已发布的悬赏金额及可见的最佳答案。 |

详见[悬赏工具接口及安装包验证](docs/ticket-58-replay.md)。

投票工具支持审核并发布投票主题、投票和查看可见的投票人。参见[工具契约与回放](docs/ticket-57-replay.md)。

使用 `read_forum_activity_history` 查看指定目标可见的评分、管理记录、主题付款、警告和更多点评。参见[工具契约与回放](docs/ticket-62-replay.md)。

辩论工具支持审核并发布正反方观点、确认后为一方或符合资格的辩手投票、查看当前投票状态，以及获取指定立场的原生回复编辑器。参见[辩论工具契约与回放](docs/ticket-60-replay.md)。

### 提醒与私信

| 工具 | 用途 |
| --- | --- |
| `scan_unread_notices` | 查看未读提醒并保留未读状态。 |
| `mark_unread_notices_read` | 经确认后，将该账号的全部未读提醒标为已读。 |
| `list_private_conversations` | 查看一对一私信会话列表，保持会话未读状态。 |
| `open_private_conversation` | 打开与指定会员的会话。论坛可能将其中的私信标为已读。 |
| `send_private_message` | 确认收件人和内容后，向指定会员发送私信。 |

`scan_unread_notices` 默认使用普通轮询。可选 `quiet-required` 或 `quiet-with-fallback`，结果会返回实际使用的路由。标记已读仍须单独确认。参见[静默轮询契约与回放](docs/ticket-54-replay.md)。

### 签到与红包

| 工具 | 用途 |
| --- | --- |
| `read_daily_attendance` | 查看当天的签到状态。 |
| `check_in_daily` | 执行当天的签到并查询结果。 |
| `inspect_red_packet` | 查看每日红包、主题红包或自己的红包奖励记录。 |
| `claim_red_packet` | 领取可领的每日红包、主题红包或指定链接的奖励红包。 |

### 购买与附件

| 工具 | 用途 |
| --- | --- |
| `assess_paid_thread_purchase` | 查看付费主题的访问状态和购买条件，评估当前报价与可用余额。 |
| `buy_paid_thread` | 在授权的天使币上限内购买指定主题，并核实首帖的访问权限。 |
| `inspect_seller_attachment_access` | 查看指定附件的访问权限或卖家报价。 |
| `buy_seller_attachment` | 经确认后，在授权的天使币上限内购买指定附件的访问权限。 |
| `deliver_forum_attachment` | 获取已能访问的指定附件。遇到外部下载地址时，按[客户端配置](docs/ticket-31-replay.md)返回下载地址或原帖链接。 |

购买前会检查最新报价、天使币（`tsb`）可用余额和授权上限。你可以为某次购买指定 `oneTimeCap`，也可以在账号配置里设定 `defaultPurchaseCap` 作为每笔购买的默认上限。附件下载遇到金额不明的扣费提示时会停止。

### 账号与登录

| 工具 | 用途 |
| --- | --- |
| `list_approved_accounts` | 列出当前客户端获准使用的账号别名和论坛 UID。 |
| `read_spendable_balance` | 查询指定账号当前可用的天使币余额。 |
| `recover_sign_in` | 按需尝试普通登录，或导入本地浏览器会话并核实账号 UID。 |

## 安装与配置

在 POSIX 系统上使用 Node.js 26.x。

- **从源码运行**。在本仓库的源码目录运行 `npm ci --engine-strict --ignore-scripts`。如果修改了 TypeScript 源码，请运行 `npm run build` 重新生成服务器的 JavaScript 文件。
- **安装已发布版本**。在单独的本地目录中运行 `npm init -y`，再执行 [GitHub Release](https://github.com/Benson-mk/tsdm-mcp/releases) 提供的 `npm install` 命令。发布包包含锁定的依赖，并安装 `node_modules/.bin/tsdm-mcp`。

本地打包和验证方式见 [CI 与发布](docs/releases.md)。

1. 在仓库外创建仅自己可访问的目录，保存以下两个 JSON 文件。用 `chmod 600 accounts.json approvals.json` 限制文件权限，并在本地编辑器中填写账号资料。

   **`accounts.json`**

   ```json
   {
     "origin": "https://forum.example.org",
     "accounts": {
       "A": {
         "uid": "101",
         "loginField": "username",
         "identifier": "在本地填写",
         "password": "在本地填写"
       }
     }
   }
   ```

   `origin` 填论坛的 HTTPS 源地址，省略路径和末尾斜杠。`uid` 填会员数字 UID 的字符串。`loginField` 可用 `username`、`email` 或 `uid`。如果账号设有安全提问，在该账号下添加 `question`，填写字符串形式的 `id`（`"1"` 至 `"7"`）和 `answer`。

   **`approvals.json`**

   ```json
   { "accounts": ["A"] }
   ```

2. 在客户端中添加 stdio MCP 服务。从源码启动时，命令填 Node 可执行文件的绝对路径，参数填本仓库 `src/stdio.mjs` 的绝对路径。使用发布包时，命令填 `node_modules/.bin/tsdm-mcp` 的绝对路径，并确保客户端可通过 `PATH` 找到 Node.js 26。给服务进程设置以下环境变量。

   | 变量 | 值 |
   | --- | --- |
   | `TSDM_ACCOUNT_POOL` | `accounts.json` 的绝对路径。 |
   | `TSDM_HARNESS_APPROVALS` | 当前客户端专用的 `approvals.json` 绝对路径。 |
   | `TSDM_SIGN_IN_DIR` | 可选。用于[浏览器登录恢复](docs/ticket-19-replay.md)的私有目录绝对路径，权限为 `0700`。 |

3. 重启客户端的 MCP 服务，然后调用 `list_approved_accounts` 检查账号列表。没有授权文件或授权列表为空时，返回空列表。多个客户端可以共用账号配置文件，各自使用独立的授权文件和登录会话。详见[多客户端配置](docs/ticket-18-replay.md)。

## 测试

安装依赖并准备好 Git 和 OpenSSL 后，运行 `npm run test:e2e`，在本地模拟论坛上验证基本账号操作。完整的 v1 端到端测试及报告生成方式见[测试文档](docs/v1-qualification.md)。
