# Anywhere Desktop 提示词框架

基于 1.6.3（7d4182b）。这次借鉴 Codex 的做法是**把当轮能力、工具说明、历史交接分开**，不是照搬 Codex 的工作区授权。以下编号与用户提供的 100 项基线清单对应。查看当轮系统词的实际样例，运行 `npm run prompts:preview`；无需 Electron、API Key 或联网。

## 先看三种请求

- **普通聊天**：用户配置的 Agent 系统词原样保留；此轮没有解析出任何工具，就不附加工具规则。涉及附件的用户 Agent 选项仍然生效。
- **工具聊天**：聊天窗口为本轮生成临时消息 → 获取 MCP 工具和实际解析成功的 Skill → 补充简短的时间、平台、审批状态和使用规则 → 转交供应商。自动批准时直接调用，不要求先选目录；切为手动时照常走原审批 UI。时间用本地日期、时分、IANA 时区。规则不写入原始历史，也不根据用户提示里是否含有某个标题来跳过。
- **后台子代理**：只用宿主实际绑定给该 worker 的工具生成独立规则，不继承父聊天的工具或审批文案。无工具时仍保留 worker 的任务角色；没有交互 UI，不假定能弹窗提问。步数耗尽时请求不带工具，先报告已验证结果，再报告未完成事项。

“无需授权工作目录”不等于“不存在当前路径”。例如内置 Shell 每次创建新进程，但主进程的 Shell 工具会记住单独一条前台 `cd` 设置的路径，从用户主目录起步。它是路径解析状态，不是项目授权。单次命令需要指定目录时，可使用显式路径，或把切目录和命令写成两行。原来的“每次回到默认目录”和单行串接示例与实现不符，现已纠正。工具自身限制、用户选择、禁用配置、操作系统及供应商权限仍然有效。

## 审阅索引

| 基线编号 | 触发和作用 | 新版来源 / 改动 |
|---|---|---|
| 01–05 | Agent 基础词、工具运行时、记忆、去重、空文本时间 | `render/window/App.vue` 的 `askAI`、`estimateCurrentDynamicToolPrompt` 与 [runtime.js](../shared/prompts/runtime.js)。只在确有工具时组装；记忆索引和派发子代理规则依内置来源、启用状态、真实工具名按需加入，不凭外部工具碰巧同名。01、05 的用户配置不变。 |
| 06–08 | 快捷输入、供应商批量测试、消息角色映射 | `main/core/fastInput.js`、`main/core/chat.js`、`main/core/anthropic.js`；沿用供应商协议。Chat Completions 保留 system；Responses/Codex 把 system 投影为 developer；Anthropic 单独收集系统文字。 |
| 09–12 | 手动／自动压缩及恢复 | [tasks.js](../shared/prompts/tasks.js)、`main/core/compact.js` 的 `requestSummaryOnce`、`runConversationCompaction` 与 `App.vue`。13 个强制段落改成四类可选信息：任务约束、已验证进度、关键上下文、下一步。保留归档、顺序和工具消息配对；压缩指令仍作为末尾 user 消息发送，压缩调用不带工具。旧标记有前缀就继续用它；新前缀说明摘要是历史资料。 |
| 13–16 | 自动命名、定时任务两种入口 | [tasks.js](../shared/prompts/tasks.js)、`App.vue` 的 `buildAutoNamingUserContent` 和调度入口。命名使用首条用户文字（最多末尾 1000 字符）、最多 10 个去路径文件名；无文字和文件名才给一张图。不再把 Agent 系统词复制给命名模型。定时请求统一包装，原指令和调度时间仍保留。 |
| 17–21 | 子代理角色、任务、步数、总结和兜底 | [tasks.js](../shared/prompts/tasks.js)、`main/core/mcp_builtin.js: runSubAgent`。独立绑定规则；保留异步回执、取消、日志、工具隔离；兜底里把最后一段可见回复标为「最后一条回复」而非内部思考。 |
| 22–24 | Skill 虚拟工具，direct / fork | `main/core/skill.js: generateSkillToolDefinition, resolveSkillInvocation`。按需使用而非凡是可能相关就必须先阻塞；禁用模型调用的技能不列入模型菜单。模型调用对应可用名字；`$ARGUMENTS` 按字面替换；资源路径不是目录授权。`custom_steps` 更正为整数 10–100，默认 20。 |
| 25–29 | Agent 目录、会话 ID、记忆目录、Agent 详情、跨窗读取 | `main/core/mcp.js`、`mcp_builtin.js`、`memory.js`、`App.vue: getRequestMcpTools`。保留动态工具描述，不常驻重复目录；子代理的记忆索引描述按实际绑定别名刷新，不按外部工具名称识别。 |
| 30–40 | 图片／PDF／附件、选择、清单、拒绝、中断、截断等回执 | `render/window/App.vue`、`render/window/utils/attachmentPathContext.js`、`main/core/subAgentRequest.js`、`message_normalize.js`、`mcp_builtin.js`。保留原回执和消息形状；运行时提醒不要把受理回执当完成，遇到不确定的写入先核实再重试。 |
| 41–52 | Python、文件 | `main/core/mcp_builtin.js: BUILTIN_TOOLS`。保留平台/路径、读取上限和真实工具说明。 |
| 53–59 | Shell、网络 | 同上；改 Shell 的当前目录说明，保留后台 shell_id、日志、抓取等真实行为。 |
| 60–70 | Super-Agent | 同上；更正子代理步数 schema，不变更召唤、查询和终止接口。 |
| 71–78 | Task Manager、Time | 同上及 `shared/scriptTrigger.js`；保留调度、脚本和时间工具契约。 |
| 79–93 | Memory | `main/core/memory.js: MEMORY_TOOLS, memorySummaryDescription`。改为有相关性再读索引；不默认打开全部笔记，保留动态索引和精确查询。 |
| 94–96 | Better Work：选择与当前会话清单 | `main/core/mcp_builtin.js`。普通步骤无需弹窗；任务清单是整表替换，不确定现状或可能被改过时先读再写。 |
| 97–100 | 服务展示、Linux/macOS 差异、脚本指南 | `mcp_builtin.js`、`shared/scriptTrigger.js`；保留平台分支和脚本指南，使用同一条改正后的 Shell 说明。 |

## 如何改、如何验证

修改模型读到的文本优先改 `shared/prompts/`。需要描述一个工具才能生效的细节放在其 schema；审批、路径保护、调度、归档和工具分发仍由代码负责。没有做懒加载工具、裁剪历史归档等协议/存储迁移，也没有开启原先未开启的工具。完整旧出厂压缩词、前缀按精确摘要值无损识别为新默认；**手工改动一个字符也保留**，不因读取重写缓存或旧摘要。

```sh
npm run prompts:preview
npm run test:prompt-framework
node tests/remote-renderer-adapter.test.mjs
node tests/subagent-view-image.test.mjs
node tests/agent-conversation-description.test.mjs
npm run build
```

构建前需按项目约定从锁文件安装依赖。以上是本地构造器、真实请求组装和供应商协议适配的验证入口，并不代表已连接真实 AI 供应商。
