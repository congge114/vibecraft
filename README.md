# VibeCraft (`vibecraft`)

> **让 AI 写代码既不粗暴复制粘贴，也不乱造复杂框架；同时支持 Google Antigravity 与 OpenAI Codex，在对话页右侧栏实时审查并白话解释代码改动。**

VibeCraft 是一个零运行时第三方依赖的开源代码工艺 Skill + 双端右侧栏插件（核心引擎纯 Node.js ≥ 20，桌面总览同步建议 Node.js ≥ 22），同时面向 **Google Antigravity** 与 **OpenAI Codex** 提供三大核心能力：

1. **VibeCraft 编程工艺 Skill（`skills/vibecraft/SKILL.md` + `rules/AGENTS.md`）**
   - **自动触发**：在对话中提及「审核」「代码审核」「检测代码」「审查代码」「检查代码」「代码体检」等指令即自动激活双轴审查。
   - **防粗暴堆积（复用与封装）**：识别重复代码块、长条件分支链、长 `switch`、重复硬编码字面量与超长/深嵌套函数，引导抽离为内聚、扁平的纯函数或映射表。
   - **防过度封装（简洁与克制）**：拦截单实现 `AbstractBase*`、`Factory`、`StrategyRegistry`、`Manager`、无状态单方法空壳类、参数/解构过宽与无用配置层。
   - **19 条静态代码异味规则（稳定规则 ID + 抗行移指纹）+ 同类聚合与精准忽略**：除重复与过度抽象外，还覆盖空 `catch` 静默吞异常、异步函数混用同步阻塞 I/O、高危动态执行 / 原生 HTML 注入、疑似硬编码密钥、复杂单行条件、嵌套三元及残留 `debugger` / `TODO`；同类命中自动折叠聚合（保留高危优先），支持单条「本次忽略」与项目级受限忽略（规则 + 位置，不污染仓库，可随时撤销，始终诚实披露已忽略条数且不冒充已解决）。
   - **跨轮次诚实三态复查**：基于稳定指纹与全量文件源码校验，对比上轮发现给出严格三态反馈——**仍存在 / 本次未检出 / 无法确认**（绝不盲目宣称「已修复」）。

2. **Antigravity + Codex 双端右侧栏总览卡片**
   - 无需手动切出对话，直接在右侧栏展示：**一句话改动结论、饱和双轴评分与覆盖范围披露、按严重级别排序的审查建议、单条/一键「复制全部指令」、文件列表与内联 Diff 预览**；查看旧轮次时自动提示「已有 N 轮新改动 [回到最新]」，支持单会话「静音本会话 / 恢复显示」（不影响全局自动 AI 审查设置）。
   - **内置三模式可控只读工作区审查**：支持「整个项目」「指定文件（或点击文件卡片一键审查）」与「按业务描述」，支持**随时取消、真实阶段/计时反馈、失败重试、复制结果、复制为「待核实修复指令」**、保留最近 3 份结果以及**代码变更后过期报告提醒**。
   - **三层轻量 CDP 同步 + 校验式在线更新**：渲染器按版本一次性挂载，稳态轮询仅发送极小探针；卡片底部「检查更新」读取 [congge114/vibecraft](https://github.com/congge114/vibecraft/releases) 稳定标签，自动校验 Tag SHA、`HEAD` 提交一致性与 `plugin.json` 后安装。

3. **Antigravity 与 Codex 能力对比**

| 能力 | Google Antigravity | OpenAI Codex（桌面版 / 插件） |
| :--- | :--- | :--- |
| **改动来源** | 按会话轮次实时追踪（Hook + `transcript.jsonl` + Git） | 桌面右栏自动识别本地会话、Git 工作区与非 Git 源码快照 |
| **右侧栏展示** | 右侧「总览」原生卡片 + Aux Pane 独立面板 + 产物 `vibecraft-turn-review.md` + 对话末尾零 Token 内联卡 | 右侧「更改 / 来源」下方原生卡片 + MCP 独立标签页 |
| **只读工作区审查** | 调用 `agy` CLI（整个项目 / 指定文件 / 业务逻辑） | 调用 `codex exec --sandbox read-only`（右侧卡片 & MCP 面板均支持） |
| **重构指令复制** | 支持一键发给当前对话、单条复制、一键「复制全部指令」 | 支持单条复制、一键「复制全部指令」、报告「复制结果」（兼容 Electron 剪贴板回退） |
| **审查驱动模式** | `manual`（默认零打扰）/ `auto-agent`（内置只读子 Agent）/ `byok-silent`（外置 API） | 即时静态体检 + 按需 Codex CLI 只读深审 |
| **在线更新方式** | 校验后调用 `agy plugin install` 更新，重启 Antigravity 生效 | 校验后 `codex-runtime` 更新本机运行目录，重开启动器生效 |

---

## 快速安装

先克隆仓库：

```bash
git clone https://github.com/congge114/vibecraft.git
cd vibecraft
```

### 一、在 Google Antigravity 中使用

#### 1. 安装插件
- **macOS / Linux**：
  ```bash
  sh ./scripts/install.sh
  # 开发者可用软链模式（改源码即时生效）：
  sh ./scripts/install.sh --link
  ```
- **Windows (PowerShell)**：
  ```powershell
  .\scripts\install.ps1
  ```
- **或直接用 npm**：
  ```bash
  npm run install:plugin
  # 卸载：
  npm run uninstall:plugin
  ```

安装后插件位于 `~/.gemini/config/plugins/vibecraft`，Antigravity 会自动加载 `vibecraft` Skill、`vibecraft-reviewer` 子 Agent、`rules/AGENTS.md`、`hooks.json` 以及右侧栏 MCP 面板 `VibeCraft 改动解释`（桌面版 2.34+）。

#### 2. 开启右侧「总览」自动卡片（推荐）
- **由 Antigravity 托管**：在 `~/.gemini/config/config.json` 的 `sidecars` 中加入：
  ```json
  "vibecraft/overview": { "enabled": true }
  ```
- **或手动运行**：当 Antigravity 已开放本机调试接口时（例如通过 Agy Powertools 启动），运行：
  ```bash
  npm run overview
  ```
  0.3.1 支持 AGY 2.40 使用的本机 HTTP 会话页和原有 HTTPS 会话页。默认自动适配 macOS / Windows / Linux 的 `DevToolsActivePort` 路径，也可用环境变量 `ANTIGRAVITY_CDP_PORT_FILE` 指定。打开会话右侧「总览」即可实时看到改动解释、双轴评分、审查建议与工作区审查入口。

#### 3. 独立右侧栏标签页（Aux Pane）
在 Antigravity 桌面版 2.34+ 对话中发送「在右栏打开 VibeCraft 改动解释」，或从「总览 → 插件」打开并点击「加载当前会话」，右上角齿轮可切换 `manual` / `auto-agent` / `byok-silent`（支持 OpenAI / Gemini / Anthropic / 本地 Ollama，切换服务商自动清空旧 Key）。

---

### 二、在 OpenAI Codex 中使用

VibeCraft 为 Codex 提供**以下使用方式**，可按需任选或同时启用：

#### 方式 A：Codex 本地插件 & MCP 交互面板（推荐，跨平台）
在仓库根目录执行：

```bash
codex plugin marketplace add "$PWD"
codex plugin add vibecraft@vibecraft-local
```

安装后打开新会话：
1. 在右侧「新建标签页 → 更多工具」中选择 **「VibeCraft 改动解释」**，顶部常驻紧凑项目切换器（记忆最近 5 个项目 + 已登记清单 + 自定义路径），支持在「未提交改动 / 最近一次提交 / 自手动基线以来」之间一键切换（手动基线纯内存只读，不碰 `.git/index` 与 `stash`，严格预算并披露超限跳过数）。
2. 也可在对话中直接让 Codex 调用工具，例如发送「用 VibeCraft 查看当前项目的 Git 改动」。
3. 面板内支持直接发起 **只读工作区审查**（MCP 工具 `start_workspace_audit` / `get_workspace_audit` / `cancel_workspace_audit`，底层运行 `codex exec --sandbox read-only --ephemeral`），支持取消、重试、过期提示、最近 3 份结果切换，并一键「复制结果」或「复制为待核实修复指令」。

### Windows 和 macOS 桌面右栏自动识别

从 **Codex - VibeCraft** 启动后打开本地会话的右侧总览。无需预先登记项目。右栏根据当前可见会话的 ID 读取本机 `$CODEX_HOME/sessions`（默认 `~/.codex/sessions`）中的对应记录，获取工作目录。旧的 `projects.json` 仅在会话目录无法识别时按唯一项目名回退。不会根据聊天标题猜测目录。独立 MCP 面板仍按传入的 Git 路径工作。

- **Git 项目**　优先识别当前目录所属的仓库。普通聊天的工作目录若本身不在仓库内，会检查下一层及 `work/` 下的直接子目录，仅自动选取唯一的仓库。工作区展示未提交的整体差异，包括手工编辑。已提交后可从下拉框切换到有成功文件补丁或可验证提交记录的轮次。如果工作区干净且没有会话记录，则单独标注仓库最近一次可读取的提交，不把它认作当前会话的修改。
- **非 Git 目录**　没有历史差异时，显示当前源码快照、静态评分与文件清单，不把已有文件算成新增。会话可见且同步程序运行时约每 6 秒采样一次，比较本轮观察到的变化。0.3.3 起自动保存最近一次快照和历史记录，重启后打开原会话即可恢复。最多读取 3 层子目录、40 个目录、100 个文件，每个文件不超过 128 KiB，总计不超过 2 MiB。跳过隐藏目录、符号链接、常见依赖和部分敏感文件。
- **历史与边界**　最多显示 12 条记录，读取会话文件末尾最多 16 MiB。较长会话的轮次编号以读取范围为准。没有成功补丁、提交记录或先前快照时，无法复原旧文件的精确差异。快照对比使用首尾相同内容之间的变化区间，可能包含手动编辑。补丁体检只依据记录中的代码片段。静态体检在本地完成，手动点选深度审查才会调用 Codex CLI。
### 非 Git 历史（0.3.3）

在 **Codex - VibeCraft** 中打开本地会话并展开总览。首次采样建立基线，有改动后，右栏显示记录时间、评分和差异预览。存在多条记录时，通过下拉框选择轮次与时间。同一轮内持续更新，重启后会保留上次记录，并对比关闭期间的净变化。关闭期间没有持续监控，无法还原每一步编辑。

| 平台 | 本地历史目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\VibeCraft\history` |
| macOS | `~/Library/Application Support/VibeCraft/history` |

- 记录按会话 ID 与项目真实路径隔离，最多保存 12 条近期变更，超出大小限制会优先移除旧记录。右栏合并显示最近 12 条会话补丁和本地变化。换目录或新建会话不会自动沿用旧历史。
- 历史文件包含最近一次采样的源码正文、变更时间、文件名、评分和差异预览。文件经 gzip 压缩，**未加密**，默认留在本机，不写入项目。敏感文件过滤无法覆盖所有情况，请勿分享历史目录。差异预览不能代替完整备份。
- 如需清空全部非 Git 快照和本地记录，先完全退出同步程序，再删除上表中的 `history` 文件夹。项目文件、Git 和 Codex 自有会话记录不受影响。重新启动时会自动建立新的基线。
- 从 0.3.2 升级可在右栏点击「检查更新」并安装，然后完全退出并重开独立实例和同步程序。也可按下方说明重新运行安装脚本。旧版本未保存的内存快照无法追溯。

#### 方式 B：Windows 桌面右栏（0.3.3）

适用于 Microsoft Store 版 Codex。需 Windows PowerShell 和 Node.js 22+，可使用 Codex 自带的 Node.js。解压完整源码后在仓库根目录运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-codex-windows.ps1
```

安装时会优先读取本机客户端内的蓝紫色 Codex 图标，找不到时使用桌面程序图标。再次运行安装命令可刷新快捷方式图标，保留项目清单。

1. 从桌面 **Codex - VibeCraft** 快捷方式启动独立窗口，打开会话右侧总览。原先打开的普通窗口不受影响。保留最小化的 PowerShell 同步窗口。
2. 右栏会自动显示项目或本地目录。可选的备用清单位于 `%LOCALAPPDATA%\VibeCraft\projects.json`，示例为 `["D:/code/shop","C:/src/tools"]`。修改后重新启动该实例。
3. 启动器使用 `%LOCALAPPDATA%\VibeCraft\CodexProfile` 独立配置，可能需要重新登录。运行时仅在 127.0.0.1 的随机端口开放桌面调试，其他本机程序也可能访问，请仅在可信设备使用，使用后完全退出该实例。安装目录是 `%LOCALAPPDATA%\VibeCraft\runtime`，再次安装会保留项目清单。
4. 非默认安装可设置 `VIBECRAFT_CODEX_APP` 指向桌面程序。诊断时可直接运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\VibeCraft\runtime\scripts\codex-windows.ps1"` 查看日志。

#### 方式 C：Codex 桌面版原生右侧栏卡片（macOS）
可在 Codex / ChatGPT Desktop 对话右侧 **「更改 / 来源」** 下方直接挂载与 Antigravity 同款的 VibeCraft 卡片（含三模式工作区审查、复制全部指令与底部在线检查更新）：

**安装带图标的 Mac 启动器**　用 Node.js 22+，在源码目录执行 `bash scripts/install-codex-macos.sh`。安装后打开 Finder，按 ⇧⌘G 前往 `~/Applications`，双击 **Codex - VibeCraft.app**。可将它拖到 Dock。它使用独立配置，保留已有项目清单。启动日志位于 `~/Library/Application Support/VibeCraft/launcher.log`。

安装器优先从本机客户端读取 Codex 专用图标，缺少该资源时使用原应用图标。若安装位置特殊，运行安装命令前先设置 `VIBECRAFT_CODEX_APP` 为可执行文件的完整路径。启动器图标只影响 Finder 和固定的入口，正在运行的官方客户端仍使用自己的图标。原有命令行启动方式仍可用。

1. 默认自动识别；也可随时用命令登记备用项目（**热重载，免重启 Codex**；若存在同名目录，右栏会弹出显式单选消歧）：
   ```bash
   # 在任意目录登记当前目录或指定绝对路径
   npm run codex:project -- add /path/to/your-project
   npm run codex:project -- list
   npm run codex:project -- remove /path/to/your-project
   ```
   （也可直接运行 `node ~/Library/Application\ Support/VibeCraft/runtime/scripts/codex-project.mjs add "$PWD"`。）
2. 先完全退出使用同一配置目录的 ChatGPT / Codex 窗口，然后启动：
   ```bash
   # 使用独立的 VibeCraft CodexProfile（默认）
   node scripts/codex-daily.mjs

   # 或复用你原来的默认 Codex 配置
   node scripts/codex-daily.mjs --default-profile
   ```
   - 如 ChatGPT / Codex 应用不在默认路径 `/Applications/ChatGPT.app/Contents/MacOS/ChatGPT`，可通过 `VIBECRAFT_CODEX_APP` 指定可执行文件路径。
   - 如需将卡片挂载到已开启调试端口的独立实例单个对话窗口，也可运行：
     ```bash
     node scripts/codex-overview.mjs "<独立实例配置目录>" "<目标对话标题>"
     ```
     （更新目标目录默认指向 `~/Library/Application Support/VibeCraft/runtime`，可用 `VIBECRAFT_CODEX_RUNTIME` 覆盖。）

> **更新说明**：官方 Codex 更新后，照常更新应用并通过上述启动方式打开即可；点击卡片底部「检查更新」会将 VibeCraft 更新到本机运行目录，重开启动器生效。若官方客户端改版导致右栏 DOM 结构变化，等待 VibeCraft 发布适配版后一键更新即可。

---

## 本地调试与测试

```bash
# 运行完整单元测试与 UI / 更新冒烟测试
npm test

# 登记 / 查看 / 移除 Codex 备用项目清单（热重载免重启）
npm run codex:project -- list

# 只读环境自检（排查 Node、Git、插件、CDP、Codex CLI 与启动器）
npm run doctor

# 严格校验 Antigravity 插件清单
agy plugin validate . --strict

# 启动右侧栏独立预览服务（默认 http://127.0.0.1:4418）
npm run standalone
# 预览指定 Antigravity 会话：
# http://127.0.0.1:4418/?conversationId=<your-conversation-id>&workspace=/path/to/repo

# 在 Codex 右侧内置浏览器本地预览工作区面板
node scripts/codex-preview.mjs
```

---

## 目录结构

```text
vibecraft/
├── plugin.json                         # Antigravity 插件清单
├── .codex-plugin/plugin.json           # Codex 插件清单
├── .agents/plugins/marketplace.json    # Codex 本地插件市场索引
├── hooks.json                          # Antigravity PostToolUse / PostInvocation / Stop 钩子
├── mcp_config.json                     # Antigravity MCP 配置
├── codex-mcp.json                      # Codex MCP 配置
├── skills/vibecraft/                   # 防重复 / 防过度封装 Skill 与正反例决策表
├── agents/vibecraft-reviewer.md        # 只读代码审查与白话讲解子 Agent
├── rules/AGENTS.md                     # 轻量常驻代码工艺规则
├── lib/                                # 零依赖核心引擎
│   ├── paths.mjs                       # 跨平台目录解析、安全路径边界校验与原子 JSON 读写
│   ├── settings.mjs                    # 审查模式与 BYOK 设置存储
│   ├── transcript-parser.mjs           # Antigravity transcript.jsonl 轮次与编辑提取
│   ├── craft-analyzer.mjs              # 19 条双轴静态体检规则、稳定规则 ID 与抗行移指纹
│   ├── finding-groups.mjs              # 浏览器/节点共享纯函数同类问题折叠聚合
│   ├── ignore-store.mjs                # 受限项目级/轮次级忽略存储与诚实披露
│   ├── turn-recheck.mjs                # 基于指纹与源码覆盖校验的跨轮次诚实三态复查
│   ├── workspace-baseline.mjs          # 纯内存只读手动对比基线（零 Git 写入 + 严格预算披露）
│   ├── review-store.mjs                # Hook + Transcript + AI Review 状态融合与 ETag
│   ├── review-presenter.mjs            # 原生 Artifact 文档同步与零 Token 内联卡片渲染
│   ├── ai-reviewer.mjs                 # BYOK LLM 调用、Schema 校验与本地兜底解释
│   ├── codex-projects.mjs              # Codex projects.json 跨平台读写、重名分组与登记引擎
│   ├── codex-workspace-review.mjs      # Codex Git 工作区 / 最近一次提交（严格 Git Blob）分析引擎
│   ├── safe-markdown.mjs               # 双端共享纯 DOM 安全 Markdown 渲染器
│   └── workspace-review-task.mjs       # 双端共享三模式只读工作区审查提示构造
├── scripts/                            # 钩子、双端总览卡片、MCP 服务与安装脚本
│   ├── codex-project.mjs               # Codex 项目登记 CLI（add / list / remove）
│   ├── doctor.mjs                      # 只读环境自检 CLI（npm run doctor）
│   ├── hook.mjs                        # Antigravity 生命周期钩子入口
│   ├── vibecraft-cli.mjs               # 审查读取 / 写入 / 状态管理 CLI
│   ├── turn-lens-mcp.mjs               # 双端 MCP App 服务（含 Codex 工作区审查工具）
│   ├── overview.mjs                    # Antigravity 右侧总览卡片同步进程
│   ├── overview-card.js                # Antigravity / Codex 共享右侧栏 Shadow DOM 卡片
│   ├── overview-review.mjs             # Antigravity 只读工作区审查（agy CLI）
│   ├── overview-updates.mjs            # 双端在线检查与校验更新（agy / codex-runtime）
│   ├── codex-daily.mjs                 # macOS Codex 桌面版调试管道启动器与右栏同步
│   ├── codex-overview.mjs              # Codex 独立调试实例右栏同步脚本
│   ├── codex-workspace-audit.mjs       # Codex 只读工作区审查（codex exec）
│   ├── codex-preview.mjs               # Codex 本地工作区面板预览入口
│   └── install.{mjs,sh,ps1}            # 跨平台插件安装 / 软链 / 卸载脚本
├── sidecars/
│   ├── turn-lens/                      # 右侧栏交互面板后端与前端 UI
│   └── overview/                       # Antigravity 右侧总览 Sidecar 清单
└── tests/                              # 单元与接口/UI 冒烟测试套件
```

## License

MIT
