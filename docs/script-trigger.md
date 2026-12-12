# 脚本触发 · Desktop v1

## 1. 一分钟上手

定时任务 → 新建 → 勾选「新建脚本任务」，或将已有任务的触发规则切到「脚本触发」。新任务默认关闭。首次进入会填入以下 JavaScript 和示例指令；已有指令不会被覆盖。

```js
async function main(ctx) {
  return {
    trigger: ctx.firstRun,
    data: { text: 'Hello, Anywhere!' }
  }
}
```

自动发送的指令内容（Prompt）：

```text
{{script.text}}
```

选择智能体或已有本地会话，点击顶部「立即运行此任务」。示例第一次发送的内容为「Hello, Anywhere!」。再次检查时，`ctx.firstRun` 为 false，结果为「暂无更新」。若希望每次都执行，将 `trigger` 改成 `true`。

「立即运行此任务」会保存当前脚本并真实检查一次，也可以在定时开关关闭时使用。「启用任务」控制后续自动检查。点击「保存脚本」或按 Ctrl / ⌘ + S 保存。问号打开本规范，可复制全文或单个示例。展开「运行日志」查看最近一次检查、脚本输出和最近一次报错。后续检查成功后，上次报错和时间仍保留。

「最近执行记录」分为「脚本检查」和「AI 执行」。脚本检查记录每次手动或自动执行的时间、结果和说明，包括暂无更新及失败。已触发表示指令已投递，模型完成后的会话记录在「AI 执行」中。清空脚本检查记录会保留游标和冷却状态。

## 2. 设置检查周期

二选一。设置在任务上，不在脚本内写定时器、循环或 sleep。Desktop 必须在运行，系统休眠或退出时不会检查，也不会逐次补跑错过的周期。

- 固定间隔：5–86400 秒，默认 30 秒。首次检查可立即开始，此后从上次完成计时，单任务不并发。
- Cron：使用电脑本地时区的五段表达式「分 时 日 月 星期」，星期 0 或 7 为周日。仅接受数字、空格、*、逗号、-、/。精确到分钟，不要在前面加秒字段。
- `*/5 * * * *`：每小时 00、05、10 … 55 分检查。
- `0 9 * * 1-5`：周一至周五 09:00 检查。
- `0 9,18 * * *`：每天 09:00 和 18:00 检查。
- `30 8 1 * *`：每月 1 日 08:30 检查。
- 通过 MCP 配置的生效时间段：可选，包含首尾分钟，多段取并集。跨午夜拆成两段，例如 22:00–23:59、00:00–06:00。
- 触发后暂停检查：0–86400 秒，0 表示不暂停。例：固定间隔 30 秒、暂停 300 秒，09:00 投递成功后，最早 09:05 再自动检查。Cron 在冷却结束后的第一个匹配时刻恢复。期间不轮询、不推进游标，重启后仍生效。手动检查若再次成功投递，从本次重新计时；无更新或失败不会缩短原冷却。
- MCP 可选超时 1–60 秒，默认 10 秒。失败时退避，不自动重复投递结果未知的请求。
- 手动检查直接执行一次，跳过周期、冷却与生效时间段；同任务仍保持串行。

## 3. 入口、返回值和 Prompt

脚本已生成完整消息时，**Prompt 只填对应变量**。`data.text` 对应 `{{script.text}}`，`data.message` 对应 `{{script.message}}`，整个 `data` 对应 `{{script}}`。除非用户要求，不要在变量前后补充工具调用、流程、人物设定、会话映射或输出格式。仅修改脚本或周期时，省略 `instruction` 以保留原 Prompt。

例如返回 `{ trigger: true, data: { message: '有新动态' }, message: '检查完成' }`，Prompt 为 `{{script.message}}` 时，AI 只收到「有新动态」，运行日志显示「检查完成」。

入口固定为 `async function main(ctx)`，返回 JSON 可表示的对象。不要使用 console.log 输出结果；用 ctx.log(...) 写简短的本机诊断信息，勿记录凭据。

- `trigger`（必填布尔值）：true 才投递，false 只更新状态。字符串 "false" 不是布尔值。
- `data`（可选对象，最多 64 KiB）：传给 Prompt 的变量。`{{script}}` 代表整个 data，`{{script.text}}` 引用字段，`{{script.items[0].title}}` 支持数组索引。
- `nextState`（可选对象，最多 128 KiB）：整体替换下次的 ctx.state；不返回则保留原值。不要把凭据写进状态。
- `message`（可选字符串）：本机检查说明，不自动发送给 AI。
- 其他变量：`{{task.name}}`、`{{task.id}}`、`{{time.now}}`（UTC ISO 时间）。字符串按原文插入，数字、布尔值、对象与数组按 JSON 插入。只展开一轮，不执行表达式。变量缺失或最终 Prompt 为空会报错，不唤醒 AI。
- 源码最多 32768 字符；最终 Prompt 最多 65536 字符。每次检查有独立的 QuickJS WASM 环境，没有 Node、require、process、Shell 或浏览器 DOM。所有 I/O 必须 await，每次最多 32 次。

`ctx` 提供 `task.id`、`task.name`、`now`（毫秒）、`firstRun`、`state`、`cwd`、`lastCheckAt` 和 `lastTriggerAt`（毫秒或 null）。游标保存在本机，修改脚本、指令或周期后沿用。需要重建基线时可在脚本中返回新的 `nextState` 和 `trigger: false`。

## 4. 无网络状态示例：每第三次检查唤醒

```js
async function main(ctx) {
  const count = (ctx.state.count ?? 0) + 1
  return {
    trigger: count % 3 === 0,
    data: { count },
    nextState: { count },
    message: `已检查 ${count} 次`
  }
}
```

Prompt：`这是第 {{script.count}} 次检查，请给出简短进度提醒。`

连续手动检查三次，前两次只更新计数，第三次触发。脚本的 `message` 会直接显示在运行结果中。

## 5. HTTP(S) 与本地文件

- `await ctx.http.get(url, options)`、`await ctx.http.post(url, body, options)` 或 `await ctx.http.request({url, method, headers, query, body})`。直接填写 HTTP 或 HTTPS 地址，`request` 接受 Fetch 支持的方法和自定义请求头，例如 `Authorization`、`X-API-Key`、`X-Client-Id`。对象请求体自动编码为 JSON。沿用 Desktop 的网络代理策略。
- 返回 `{ok, status, headers, data}`，headers 提供 content-type，data 自动解析 JSON 或返回文本。JSON-RPC 的内容位于 `response.data.result`；如果 `content` 中的 `text` 是 JSON 字符串，需再执行一次 `JSON.parse`。
- 调用 Streamable HTTP MCP 的 JSON-RPC POST 时，设置 `Content-Type: application/json` 和 `Accept: application/json, text/event-stream`。HTTP 406（Not Acceptable）表示服务端无法按请求声明的格式返回内容；优先核对 Accept 与服务要求。该请求头只声明可接收的类型；实际返回 SSE 时 `data` 是文本。
- 示例地址替换为自己的接口。脚本会随配置保存和同步；敏感值优先由自有服务管理。先前通过本机安全存储绑定的 `credential: 'default'` 对原脚本和原来源保持兼容。

```js
async function main(ctx) {
  const res = await ctx.http.get('https://example.org/status')
  if (!res.ok || !Number.isSafeInteger(res.data?.version)) throw new Error('invalid_response')
  const version = res.data.version
  return {
    trigger: !ctx.firstRun && version > ctx.state.version,
    data: { version },
    nextState: { version: Math.max(version, ctx.state.version ?? version) }
  }
}
```

Prompt：`检测到版本 {{script.version}}，请整理更新说明。`

- 文件 API：`await ctx.fs.exists(path)`、`stat(path)`、`list(path)`、`readText(path)`、`readJSON(path)`、`writeText(path,text)`、`writeJSON(path,data)`、`appendText(path,text)`、`mkdir(path)`、`copy(from,to)`、`move(from,to)`，均通过 ctx.fs 调用。相对路径以本机任务专属目录 `ctx.cwd` 为起点，首次操作时自动创建。复制或移动使用新的目标文件名。
- 示例：`const {mtimeMs} = await ctx.fs.stat('daily.txt')`。单个文件或网络响应最多 512 KiB。文件写入、移动及 POST 属于真实外部操作，后续脚本失败不会自动回滚，尽量把检查写成只读操作。

## 6. 内置定时任务 MCP

启用内置定时任务 MCP 后，AI 可先调用 `get_task_script_guide` 读取与问号弹窗相同的完整规范和示例。用 `create_task` 创建脚本任务，`enabled` 选择是否自动检查，例如：

```json
{
  "name": "Hello 示例",
  "schedule_type": "script",
  "script_interval_seconds": 30,
  "script_cooldown_seconds": 300,
  "enabled": false,
  "script": "async function main(ctx) { return { trigger: ctx.firstRun, data: { text: 'Hello, Anywhere!' } } }",
  "instruction": "{{script.text}}"
}
```

- `list_tasks({task_name_or_id})` 查源码、模板、检查计划和运行摘要，工具回读会遮盖内联 Bearer 值，编辑时原样保留占位符；这不代表原脚本已加密。
- `edit_task` 可替换完整 script 或只改检查计划；没传的字段保留。例：`{"task_name_or_id":"Hello 示例","script_cron":"*/5 * * * *"}`。若要切回固定秒数，仅传 `script_interval_seconds`。脚本周期不要混传 `time_param` 或日历类参数。
- 可选 `script_timeout_seconds`、`script_cooldown_seconds`、`interval_time_ranges: ["09:00-18:00"]`。智能体用 `agent_name`，已有本地会话用 `conversation_id`，二者互斥。用 `control_task` 启停任务，`delete_task` 删除任务。变更脚本时沿用原开关状态。各设备独立检查并保存游标。
- 已有会话沿用其工具和缓冲机制。成功投递表示已有会话已持久入队，或智能体新窗口已受理打开，不等于模型已完成操作。投递结果不明时暂停，先检查目标再手动确认是否推进状态。外部服务若要求严防重复，应另提供幂等标识。
