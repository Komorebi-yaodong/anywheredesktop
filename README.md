# Anywhere Desktop

> 面向桌面工作流的本地 AI 工具，提供多模型接入、MCP 与 Skill、独立对话、历史管理、定时任务和 WebDAV 同步，定义专属于你的智能体（Agent）！

<p align="center">
  <a href="https://github.com/Komorebi-yaodong/anywheredesktop">
    <img src="https://img.shields.io/badge/GitHub-anywheredesktop-black?style=flat-square&logo=github" alt="GitHub Repo">
  </a>
  <a href="https://github.com/Komorebi-yaodong/anywhere_doc">
    <img src="https://img.shields.io/badge/Docs-anywhere__doc-blue?style=flat-square&logo=readme" alt="Docs Repo">
  </a>
  <a href="https://github.com/Komorebi-yaodong/Anywhere">
    <img src="https://img.shields.io/badge/Origin-Anywhere%20uTools%20Plugin-1677ff?style=flat-square&logo=github" alt="Original Plugin Repo">
  </a>
  <a href="https://www.u-tools.cn/plugins/detail/AI%20Anywhere/">
    <img src="https://img.shields.io/badge/uTools-Plugin-4F8EF7?style=flat-square&logo=utools" alt="uTools Plugin">
  </a>
</p>

AI Anywhere Desktop 是一个深度定制化的桌面 AI 智能体工作站。它不仅聚合了多种大模型接口，更提供了完整的本地 AI 自动化能力：主控台、独立对话窗口、快捷输入、快捷召唤、全局追问、MCP 工具系统、Skill 技能库、定时任务与 WebDAV 多端同步，均以桌面端原生体验重新实现。

## 功能预览

### 快捷输入

**快捷输入**：极速启动的悬浮输入条，适合划词翻译、临时提问、轻量文本处理等“阅后即焚”的高频任务。

![快捷输入模式](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/%E5%BF%AB%E6%8D%B7%E8%BE%93%E5%85%A5%E6%A8%A1%E5%BC%8F-%E6%B7%B1%E8%89%B2.gif)

### 独立对话窗口、Better Work 与全局追问

**独立对话窗口**：提供完整的多轮对话体验，支持文件拖拽、图片粘贴、Markdown / 代码高亮、Token 用量展示、历史恢复与自定义背景。编辑按钮右侧的 Fork 可将该消息及之前的上下文复制为新会话，依次命名为 `fork-原名`、`fork1-原名`，并打开新会话。同端重复打开会复用已有窗口；不再启用跨客户端数据库冲突锁，请勿同时在插件与桌面编辑同一会话。

**Better Work**：在对话内提供选择卡片与会话临时任务面板，适合让 AI 在长任务中边确认、边执行、边展示进度。

**全局追问与消息缓冲**：可将任意软件中的文本、图片或文件继续发送到已打开的目标窗口；当 AI 正在回复或调用工具时，后续消息会先进入缓冲队列，当前任务结束后自动续接。

![独立对话窗口](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/%E7%8B%AC%E7%AB%8B%E5%AF%B9%E8%AF%9D%E7%AA%97%E5%8F%A3%E7%95%8C%E9%9D%A2.gif)
![全局追问展示](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/%E8%BF%BD%E9%97%AE%E5%B1%95%E7%A4%BA.gif)

---

## 核心特性

### 手机远程

在「手机远程」启用智能连接，用 Anywhere Mobile 扫码并输入 6 位验证码。换网络后，设备通过 `pp.141277.xyz` 重新会合，建立设备间直连。聊天与附件直接在两台设备间传输。原有局域网和自定义 Tunnel 仍可独立使用。


### 通过会话 ID 协作

* 对话底部的“会话”打开“当前会话”面板；已保存到本地的会话可点击“当前会话”标题旁的复制图标，复制 `[会话名称-ID](真实会话ID)`。历史列表中聊天按钮右侧的信息按钮也可复制同一引用；未本地保存或仅云端的会话不显示。
* 在输入框任意一行的起始位置输入 `>`，可按项目名/会话名筛选已保存的本地会话，用方向键选择、Tab 插入引用。候选仅供用户选择，不会自动向 AI 披露其他会话 ID。
* `summon_agent({conversation_id: "用户披露的ID"})` 只打开或复用已有会话，返回 `window_id` 和 `conversation_id`。复用不会改变可见性或焦点（隐藏到托盘的窗口仍保持隐藏）；不会发送初始提示词或覆盖历史、草稿、模型和工具设置。随后用 `read_agent_chats` 读取、`continue_agent_chats` 投递任务。新建空白 Agent 仍使用 `agent_name + text`，不能与 `conversation_id` 混用。新召唤最多等待两秒以附带已保存的本地 `conversation_id`；来不及时，发起会话可在后续 `read_agent_chats` 的结果中拿到，无需重新召唤。
* `list_agent_chats` 仅列当前打开的窗口（包括隐藏到托盘的窗口），有名称时附 `conversation_name`，已保存到当前本地会话目录且可以按 ID 重开时附 `conversation_id`。`summon_agent` 回执也逐行返回这两个字段（若有），`Window ID` 另列一行。
* 目标忙碌时，协作来信先进入缓冲区，在完整工具结果后的下一次请求前合并，或本轮结束后续发；Desktop 即使由 Mobile/Remote 控制也可接收，不接管控制权、不启动并发回合。可据此让定时唤醒的路由 AI 将任务投递给用户指定的长期会话。

### MCP 支持（内置强大工具满足智能体（Agent）基本功能）

通过 MCP，Anywhere Desktop 可以把文件、Shell、Python、联网搜索、任务调度等能力真正接到模型手上，让 AI 从“会聊”变成“会做事”。

* `view_image` 支持通过 `file_paths` 一次查看最多 10 张本地或 HTTP(S) 图片，作为一条消息返回，单图仍兼容 `file_path`；远程图片支持 HTTP(S) 地址（包括不带扩展名的下载链接），远程读取沿用应用网络代理。输入框粘贴/添加的图片与工具返回的图片统一在发送前单轮压缩，保留原尺寸与透明度，仅采用更小的编码；模型请求与会话历史使用同一份优化结果，不修改原文件。
* 当前会话启用内置 **File Operations** 时，从本机选取的附件路径会随模型上下文保存；聊天气泡不显示原路径。现有文本/PDF/图片等内容照常发送，ZIP、视频等无法直接解析的文件只发送路径，不上传原件给模型。只附带应用能取得的本机绝对路径，移动或删除原文件后工具可能无法再读。
* `execute_bash_command` 不再在命令结果前附加启动目录 `[CWD: ...]`，避免与命令实际切换后的目录混淆；需要确认目录时可显式输出 `Get-Location`。

![MCP 管理界面](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/MCP%E7%AE%A1%E7%90%86%E7%95%8C%E9%9D%A2.png)

### 本地配置保护

* 完整配置数据库（含本机目录、任务配置和记忆）每天本地时间 **03:00** 自动备份；首次启用先建立一份，错过夜间时在下次启动或唤醒后补做，保留最近 **3 份有效备份**。文件位于应用数据目录的 `config-backups`，仅保存在本机，含私密配置，请勿公开分享。
* 启动时若配置数据库损坏，会先保留损坏原件到 `config-recovery`，再从最新有效备份恢复并提示；没有有效备份时显示错误，不自动重置为空配置。外部会话和附件不包含在此配置快照内，仍建议保留独立备份。
* 项目索引写入失败不会先删除旧文件；并发修改按当前索引合并，过期目录编辑要求刷新后重试。定时会话任务不依赖远程访问开关，任务排队后在下一次模型请求前消费；有工具调用时先完整写入本批工具结果，不必等待整个 AI 回合结束。

### 记忆笔记本（Memory MCP）

* 笔记本独立存在，不绑定 Agent 或名称，也不需要用户分配。AI 根据当前角色、名称和自由文本用途说明，自主选择相关记忆。
* `get_memory_summary` 的工具描述直接列出所有笔记本的名称、用途和稳定 ID；不再提供 `list_memories`。正文按需读取，下一次模型请求会刷新索引，不向聊天历史追加更新记录。
* `create_memory` 支持可选 `description`；`update_memory` 可改名/修改用途且 ID 不变。旧数据无需迁移，备份导入导出保留用途字段。
* 支持章节改名/删除、`replace_memory_text` 字面精确替换及列表项删除；多处命中默认拒绝，列表可使用唯一 `item_identifier` 或刚读取的零基 `item_index`。
* `search_within_memory` 使用 `memory_id` 或 `memory_ids` 明确搜索范围；支持 `limit`、`offset`、`snippet_length`、`max_chars`，返回命中片段及分页/截断状态，不默认搜索全部笔记本。
* 不做后台提炼、自动人格分类或修改历史。两端记忆专项测试：`pnpm run test:memory`（插件在 `backend` 目录运行）。


### Skill 技能库（SOP 编排）

将复杂任务沉淀为可复用的 Skill，让桌面端能够以更稳定的方式执行标准流程，并支持子智能体静默执行复杂任务。

![Skill 下载示例](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/skill%E4%B8%8B%E8%BD%BD%E7%A4%BA%E4%BE%8B.gif)

### 全天候定时任务

- 每日支持一个任务配置多个时间，例如 `09:00、14:00、18:00`；每月支持独立日期与时间项，例如 `1日 09:00、2日 13:00`，不会交叉组合。按运行电脑本地时区触发，当月不存在的日期跳过，重复时间自动去重。
- [脚本触发：标准文档与示例](docs/script-trigger.md)：按固定秒数或五段 Cron 检查 JavaScript，只有 `trigger: true` 才唤醒智能体或已有本地会话。用 `{{script.text}}` 把 `data.text` 插入指令。内置任务 MCP 可创建、编辑和查询脚本；点击「立即运行此任务」即可执行一次。
- 旧任务和备份无需重建。内置 MCP 的 `create_task` / `edit_task` 支持 `daily_times`、`monthly_schedules: [{day, time}]`；旧 `time_param`、`monthly_days` 继续可用，新列表与同类旧参数不能混传，避免误改时间。
- 已有会话忙碌时，定时指令持久入队后在下一次模型请求前并入；工具结果先完整写入，不中断当前请求、不并发生成。每条任务独立记录结果，插入已有回合的任务不会自动关闭用户窗口。
- 关闭「启用任务」左侧的眼睛，可让任务新开的会话在托盘中后台执行，不弹窗、不抢焦点。眼睛默认开启；复用已有会话时保持它原来的显示状态。兼容的 Mobile 可在任务编辑页修改同一设置。
- 目标为「智能体」时，可开启自动保存并选择保存项目或不分组；目标为「本地会话」时，结果直接保存回原会话，不需要额外开启自动保存，也不会移动会话。
- 会话标题栏的「更多选项」合并了失焦自动关闭、窗口置顶和隐藏到托盘。移动窗口不会触发隐藏。托盘右键可恢复隐藏会话，手机/电脑图标表示当前控制方；恢复不接管。隐藏时卸载聊天界面和显示资源，但保留后台执行器和会话状态。
- macOS：点 Dock 的 Anywhere 应用图标打开主界面；点会话的最小化缩略图或从顶部 Anywhere 菜单选择会话，只恢复对应窗口。


支持本地调度执行，让 AI 在后台自动完成日报生成、监控巡检、资料整理与定时通知等工作。目标可选择智能体或已有本地会话，两者互斥；会话目标需要开启本地存储，执行时复用窗口并延续历史，忙碌或受 Mobile 控制时不会抢占。

![定时任务界面](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/%E5%AE%9A%E6%97%B6%E4%BB%BB%E5%8A%A1%E7%95%8C%E9%9D%A2.png)

---

## 界面概览

<details>
<summary><b>点击展开更多桌面端界面截图</b></summary>

|                                                                      智能体管理                                                                      |                                                                 服务商配置                                                                 |
| :----------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------: |
| ![智能体（Agent）管理](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/%E5%BF%AB%E6%8D%B7%E5%8A%A9%E6%89%8B%E7%95%8C%E9%9D%A2.png) | ![服务商界面](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/%E6%9C%8D%E5%8A%A1%E5%95%86%E7%95%8C%E9%9D%A2.png) |

|                                                             设置中心                                                             |
| :------------------------------------------------------------------------------------------------------------------------------: |
| ![设置界面](https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/image/%E8%AE%BE%E7%BD%AE%E7%95%8C%E9%9D%A2.png) |

</details>

---

## 软件主要功能

### 多模式交互窗口

1. **主控制台 (Main)**
   * 全局设置、服务商配置、MCP 管理、Skill 管理、定时任务与历史对话入口都集中在这里。
2. **独立对话窗口 (Window)**
   * 支持多轮对话、文件拖拽、图片粘贴、Markdown / 代码高亮、Token 用量展示、历史恢复、导出与自定义背景。
   * 支持 Better Work 选择卡片与任务面板，让 AI 可在长任务中请求确认、展示待办、实时更新执行状态。
3. **快捷输入与快捷召唤 (Fast / Quick)**
   * 适合高频轻任务与快速投递内容。
   * 图片类智能体可接入截图捕获与截图后标注工作流。
4. **全局追问与消息缓冲 (Append / Follow-up)**
   * 可将任意软件中的文本、图片或文件直接继续发送到已打开的目标窗口中。
   * 请求进行中继续发送的消息会进入缓冲区，等待当前 AI 回复或工具调用完成后自动续接。

在 Desktop 窗口内按 `Ctrl+Shift+I` 可打开或关闭该窗口的开发者工具（DevTools）；macOS 也支持 `⌘+⌥+I`。

### MCP 与工具调用

* 原生支持 **Model Context Protocol (MCP)**；
* 内置文件操作、Python、Shell、联网搜索、网页抓取、时间、任务管理与 Better Work 交互工具；
* 内置文件编辑工具支持变更片段回显、失败诊断与误带行号容错；
* `grep_search` 支持输出限流，减少长结果占用上下文；
* `builtin_web_fetch` 支持通过 `markitdown-js` 增强网页内容到 Markdown 的转换效果；
* 支持 Super-Agent / Sub-Agent 多智能体协作。
* 后台 Sub-Agent 在显式获授 `view_image` 且自身模型支持图像时，可在私有上下文查看单张或一次最多 10 张图。它不能使用内置 Super-Agent 的任务管理和会话协作工具；主 Agent 不受影响。

### Skill 技能库（SOP 编排）

* 将复杂任务封装为标准作业程序；
* 支持子智能体后台静默执行复杂技能，减少主对话上下文污染。

### 全天候定时任务

* 基于本地桌面端调度器运行；
* 当前会话已保存到本地时，内置 Super-Agent 的 `list_agents` 工具描述会附带本会话的 `conversation_id`，AI 可将其用于 `create_task` / `edit_task` 的会话目标；未保存或仅云端会话不展示该 ID。
* 目标为已有会话时，空闲直接执行；正在生成、压缩、准备发送、控制交接或运行其他任务时加入消息缓冲队列。手机控制期间也能接收，不抢控制权、不打断当前请求。
* 队列保存成功即确认受理，避免调度重复投递；任务指令/配置独立，按顺序开启各自回合，待发队列随会话恢复。不覆盖草稿，不额外激活已打开或隐藏的窗口；待发消息存在时不自动关闭。
* 可让 AI 在后台持续进行日报生成、信息抓取、文件整理与自动化执行。

### 模型协议与请求配置

* 支持 OpenAI 兼容协议，并新增 **Codex API** 协议类型；
* 支持 **Claude / Anthropic API** 协议，可直接配置 Anthropic 风格服务；
* Provider 支持自定义请求 Header，可为不同服务商配置 `User-Agent`、网关鉴权等附加请求头；
* 助手回复可展示输入 / 输出 Token 与推理 Token 用量，便于观察消耗与调优模型选择。

### 数据同步、聊天项目与隐私

* 本地优先的数据存储方案；
* 支持 WebDAV 配置同步与历史对话同步；
* 历史对话支持按项目分组、折叠、拖拽归档、批量拖拽与未分组管理；
* 保存、云端保存、重命名会话时可选择所属项目；
* 本地与云端可同步聊天项目归属，适合多台电脑间迁移与续接工作流。

---

## 文档与用户指南

Anywhere Desktop 的用户指南已从主程序仓中拆分出来，统一维护在独立文档仓：

- GitHub 文档仓：[https://github.com/Komorebi-yaodong/anywhere_doc](https://github.com/Komorebi-yaodong/anywhere_doc)
- Gitee 文档镜像：[https://gitee.com/Komorebi-yaodong/anywhere_](https://gitee.com/Komorebi-yaodong/anywhere_)

### 文档模块导航

| 模块                   | 说明                                                             | 文档链接                                                                                   |
| :--------------------- | :--------------------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| **定时任务**     | 创建自动化任务，让 AI 定时执行并生成结果。                       | [查看文档](https://github.com/Komorebi-yaodong/anywhere_doc/blob/main/docs/task_doc.md)     |
| **历史对话**     | 管理本地与云端会话记录，支持项目分组、恢复、清理与导出。         | [查看文档](https://github.com/Komorebi-yaodong/anywhere_doc/blob/main/docs/chat_doc.md)     |
| **智能体（Agent）** | 创建不同类型的智能体，掌握快捷召唤、全局追问、消息缓冲与截图标注。 | [查看文档](https://github.com/Komorebi-yaodong/anywhere_doc/blob/main/docs/ai_doc.md)       |
| **MCP 服务**     | 启用内置工具、Better Work 交互工具，并接入第三方 MCP 服务。      | [查看文档](https://github.com/Komorebi-yaodong/anywhere_doc/blob/main/docs/mcp_doc.md)      |
| **Skill 技能库** | 编写 SOP、封装技能、使用子智能体模式。                           | [查看文档](https://github.com/Komorebi-yaodong/anywhere_doc/blob/main/docs/skill_doc.md)    |
| **服务商管理**   | 配置 API 服务商、模型协议、多 Key 轮询与自定义 Header。          | [查看文档](https://github.com/Komorebi-yaodong/anywhere_doc/blob/main/docs/provider_doc.md) |
| **设置与同步**   | 配置桌面行为、快捷键、语音与 WebDAV 同步。                       | [查看文档](https://github.com/Komorebi-yaodong/anywhere_doc/blob/main/docs/setting_doc.md)  |

> 主控台顶部左侧的“使用指南”会直接从独立文档仓拉取这些文档内容。

---

## 项目架构

本项目抛弃了原有的 uTools 兼容层，采用现代化的 **Electron + Vue 3 + Vite** 从零原生构建。项目严格按照进程与功能职责进行目录划分：

```text
Anywhere_desktop/
├── main/                   # 【后端】Electron 主进程代码
│   ├── index.js            # 主进程入口 (生命周期、托盘管理)
│   ├── windowManager.js    # 窗口管理器
│   ├── ipcHandler.js       # IPC 通信注册中心
│   ├── dataConverter.js    # 前后端数据转换器
│   ├── core/               # 核心业务逻辑
│   └── ...
├── preload/                # 【桥梁】预加载脚本
├── render/                 # 【前端】渲染进程代码
│   ├── main/
│   ├── window/
│   ├── fast_input/
│   └── quick/
├── package.json
└── vite.config.js
```

### 数据流与转换规范

由于脱离了原插件运行时的自动序列化机制，主进程与渲染进程之间的所有数据交互，都必须通过 `preload` 安全暴露，并经过 `main/dataConverter.js` 进行格式转换（例如 File 对象路径提取、Buffer / Base64 转换、错误对象序列化等），确保接口行为一致、稳定、可维护。

---

## 开发环境

* **操作系统**：Windows 11（主要开发平台，兼容 macOS / Linux）
* **Node.js**：>= 24.x
* **包管理器**：`pnpm`
* **核心框架**：
  * `Electron`
  * `Vue 3`
  * `Vite`
  * `Element Plus`

---

## 本地开发指导

### 1. 环境准备

克隆项目并安装依赖：

```bash
# 克隆桌面版项目
git clone https://github.com/Komorebi-yaodong/anywheredesktop.git Anywhere_desktop
cd Anywhere_desktop

# 安装依赖
pnpm install
```

### 2. 运行与调试

```bash
# 启动开发环境
pnpm dev
```

### 3. 项目构建

```bash
# 执行构建
pnpm build
```

### 4. 文档联动说明

如果你修改了主控台“使用指南”的文档内容，请不要直接改本仓 README 之外的旧内嵌文档，而应前往独立文档仓维护：

```text
https://github.com/Komorebi-yaodong/anywhere_doc
```

桌面端帮助系统当前会优先从以下地址拉取：

* GitHub raw：`https://raw.githubusercontent.com/Komorebi-yaodong/anywhere_doc/main/`
* Gitee raw：`https://gitee.com/Komorebi-yaodong/anywhere_/raw/main/`

---

## 社区与支持

Anywhere Desktop 是一个持续进化的开源项目，欢迎交流、反馈与贡献：

* **主程序仓库**：[https://github.com/Komorebi-yaodong/anywheredesktop](https://github.com/Komorebi-yaodong/anywheredesktop)
* **文档仓库**：[https://github.com/Komorebi-yaodong/anywhere_doc](https://github.com/Komorebi-yaodong/anywhere_doc)
* **Gitee 文档镜像**：[https://gitee.com/Komorebi-yaodong/anywhere_](https://gitee.com/Komorebi-yaodong/anywhere_)

如果你发现“主程序行为”和“文档描述”不一致，建议同时提及对应代码仓与文档仓，便于同步修正。

---

## 说明

本仓库承载 **Anywhere Desktop 主程序代码**。用户指南与帮助文档已经独立拆分到文档仓维护。二者分工如下：

* `Anywhere_desktop`：负责桌面端功能实现与发布；
* `Anywhere_doc`：负责官方用户指南、帮助文档与截图资源维护。

欢迎一起把 Anywhere Desktop 打磨成更稳定、更强大、更适合真实桌面工作流的本地 AI 智能体（Agent）平台。

---

## 链接

- [**Linux Do** **真诚、友善、团结、专业**，共建你我引以为荣之社区。](https://linux.do)
- [**QQ官方机器人**转为MCP，接入本地Harness~](https://github.com/Komorebi-zyd/qq_bot_bridge)

---

## 致谢

感谢以下贡献者与开源项目对本项目的支持与贡献：

- [@gsy44355](https://github.com/gsy44355) — PR [#17](https://github.com/Komorebi-yaodong/Anywhere/pull/17)：增加聊天记录自动保存
- [@gsy44355](https://github.com/gsy44355) — PR [#20](https://github.com/Komorebi-yaodong/Anywhere/pull/20)：MCP 工具加载逻辑调整
- [@caodaqian](https://github.com/caodaqian) — PR [#24](https://github.com/Komorebi-yaodong/Anywhere/pull/24)：MCP 登录认证功能完善
- [kalino](https://github.com/anycua/kalino) — computer-use 功能设计

---

## 开源协议

本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0-or-later）**。

这意味着：

- 你可以在遵守 AGPL 的前提下使用、修改与分发本项目；
- 你可以商用，但**如果你分发了修改版，或基于修改版对外提供网络服务**，则必须按 AGPL 要求公开对应源码；
- 任何衍生版本不得绕过 AGPL 的开源义务进行闭源再发布。

完整协议文本见仓库根目录下的 [LICENSE](./LICENSE) 文件。

版权所有 © 2026 Komorebi
