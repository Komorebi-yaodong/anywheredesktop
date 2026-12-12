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
请用一句话回应：{{script.text}}
```

点击「离线测试与预览」，预期看到「请用一句话回应：Hello, Anywhere!」。无需账号、网络或文件。空白模拟状态按首次运行处理，输入 {} 则模拟已经成功检查过一次，预期不触发。测试不调用模型、不保存状态，也不执行任何真实 I/O。

选择智能体或已有本地会话，修改周期或代码后点「保存脚本」。检查指令、目标与权限后，点「审核与本机权限」→「确认本机授权」→「启用任务」。示例不需要网络和目录授权。首次正式检查投递一次，之后不再触发；想每次都唤醒可改用 trigger: true，注意模型费用。禁用再启用不清空状态。

## 2. 设置检查周期

二选一。设置在任务上，不在脚本内写定时器、循环或 sleep。Desktop 必须在运行，系统休眠或退出时不会检查，也不会逐次补跑错过的周期。

- 固定间隔：5–86400 秒，默认 30 秒。首次检查可立即开始，此后从上次完成计时，单任务不并发。
- Cron：使用电脑本地时区的五段表达式「分 时 日 月 星期」，星期 0 或 7 为周日。仅接受数字、空格、*、逗号、-、/。精确到分钟，不要在前面加秒字段。
- `*/5 * * * *`：每小时 00、05、10 … 55 分检查。
- `0 9 * * 1-5`：周一至周五 09:00 检查。
- `0 9,18 * * *`：每天 09:00 和 18:00 检查。
- `30 8 1 * *`：每月 1 日 08:30 检查。
- 生效时间段：可选，包含首尾分钟，多段取并集。跨午夜拆成两段，例如 22:00–23:59、00:00–06:00。
- 超时：1–60 秒，默认 10 秒。冷却：0–86400 秒，成功触发后暂停检查，默认 0。失败时退避，不自动重复投递结果未知的请求。
- 顶部试运行按钮是一次真实检查，需要已授权且启用；忽略周期、冷却和时段，满足条件会唤醒 AI。调试请使用「离线测试与预览」。

## 3. 入口、返回值和 Prompt

入口固定为 `async function main(ctx)`，返回 JSON 可表示的对象。不要使用 console.log 输出结果；用 ctx.log(...) 写简短的本机诊断信息，勿记录凭据。

- `trigger`（必填布尔值）：true 才投递，false 只更新状态。字符串 "false" 不是布尔值。
- `data`（可选对象，最多 64 KiB）：传给 Prompt 的变量。`{{script}}` 代表整个 data，`{{script.text}}` 引用字段，`{{script.items[0].title}}` 支持数组索引。
- `nextState`（可选对象，最多 128 KiB）：整体替换下次的 ctx.state；不返回则保留原值。不要把凭据写进状态。
- `message`（可选字符串）：本机检查说明，不自动发送给 AI。
- 其他变量：`{{task.name}}`、`{{task.id}}`、`{{time.now}}`（UTC ISO 时间）。字符串按原文插入，数字、布尔值、对象与数组按 JSON 插入。只展开一轮，不执行表达式。变量缺失或最终 Prompt 为空会报错，不唤醒 AI。
- 源码最多 32768 字符；最终 Prompt 最多 65536 字符。每次检查有独立的 QuickJS WASM 环境，没有 Node、require、process、Shell 或浏览器 DOM。所有 I/O 必须 await，每次最多 32 次。

ctx 同时提供 task.id、task.name、now（毫秒）、firstRun、testMode、state、lastCheckAt、lastTriggerAt（毫秒或 null）。首次检查成功后 firstRun 变为 false。状态与授权保存在本机，不随任务同步。更换源码后重新授权从空状态开始。关闭任务后可重置状态，或用「初始化状态」从空状态运行一次，保存基线但不唤醒 AI；初始化会进行真实 I/O。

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

离线测试时在「模拟输入」的 ctx.state 中填 `{"count":2}`，应预览到数字 3。调试用状态不会改变正式状态。

## 5. HTTPS 与本地文件

默认拒绝所有外部访问。来源必须逐个授权（协议、主机及端口精确匹配，不含路径），不跟随重定向。只允许 HTTPS。只给可信脚本授权，特别是同时授予读文件与联网能力时。不要把 API Key 写进源码、日志或 Prompt，源码可由内置任务 MCP 查询，也可能随配置同步。

- `await ctx.http.get(url, options)`、`await ctx.http.post(url, body, options)` 或 `await ctx.http.request({url, method, headers, query, body, credential})`。method 为 GET 或 POST，支持 Accept、Content-Type、Accept-Language；返回 `{ok, status, headers, data}`，headers 只提供 content-type，data 自动解析 JSON 或返回文本。检查 response.ok，异常时 throw，避免错误推进状态。
- 本机可绑定一个 HTTPS 来源的 Bearer 凭据，使用 `{credential:'default'}`，由宿主在发送时添加。重新授权留空会移除旧凭据。系统安全存储不可用时拒绝保存令牌。只授权可信服务，避免将服务可能回显的敏感字段返回给 AI。
- 离线测试时可在模拟 HTTP 响应框输入 `{"version":2}`，所有 HTTP 调用返回这个模拟值。示例网址是占位符，正式运行前替换成你自己的接口并授权。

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

- 文件 API：`await ctx.fs.exists(path)`、`stat(path)`、`list(path)`、`readText(path)`、`readJSON(path)`、`writeText(path,text)`、`writeJSON(path,data)`、`appendText(path,text)`、`mkdir(path)`、`copy(from,to)`、`move(from,to)`，均通过 ctx.fs 调用。使用专用目录下的绝对路径，父目录需存在；读写分开授权，追加已有文件和移动源文件需要同时授权读写。复制、移动不覆盖既有目标。离线测试不访问文件。
- 示例：`const {mtimeMs} = await ctx.fs.stat('E:/Reports/daily.txt')`。单个文件或网络响应最多 512 KiB。文件写入、移动及 POST 属于真实外部操作，后续脚本失败不会自动回滚，尽量把检查写成只读操作。

## 6. 内置定时任务 MCP

用 `create_task` 创建脚本任务（默认待审核，始终先禁用），例如：

```json
{
  "name": "Hello 示例",
  "schedule_type": "script",
  "script_interval_seconds": 30,
  "script": "async function main(ctx) { return { trigger: ctx.firstRun, data: { text: 'Hello, Anywhere!' } } }",
  "instruction": "请用一句话回应：{{script.text}}"
}
```

- `list_tasks({task_name_or_id})` 查源码、模板、检查计划和运行摘要，不返回本机授权凭据或状态正文。
- `edit_task` 可替换完整 script 或只改检查计划；没传的字段保留。例：`{"task_name_or_id":"Hello 示例","script_cron":"*/5 * * * *"}`。若要切回固定秒数，仅传 `script_interval_seconds`。脚本周期不要混传 `time_param` 或日历类参数。
- 可选 `script_timeout_seconds`、`script_cooldown_seconds`、`interval_time_ranges: ["09:00-18:00"]`。智能体用 `agent_name`，已有本地会话用 `conversation_id`，二者互斥。每台运行设备独立审核；避免多台设备同时处理同一来源。
- `test_task_script({task_name_or_id, state?, mock?})` 仅用模拟输入做离线测试；`control_task` 无法授权未审核的脚本。脚本、指令、目标或相关配置改变后需要重新审核。不要把外部输入视作可信指令，限制目标智能体的工具权限。
- 已有会话沿用其工具和缓冲机制。成功投递表示已有会话已持久入队，或智能体新窗口已受理打开，不等于模型已完成操作。投递结果不明时暂停，先检查目标再手动确认是否推进状态。外部服务若要求严防重复，应另提供幂等标识。
