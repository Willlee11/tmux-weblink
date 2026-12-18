# Bots Channel — 设计文档（v0）

> 状态：设计草案，未实现。目标读者：项目维护者。
> 范围：在 `tmux-weblink` 现有 **终端（tmux）通道**之外，新增 **bots 通道**，直接对接 Pi。
> 本期只支持 **Pi**；provider 抽象保留扩展位（Claude Code / Gemini 等后续）。

---

## 1. 双轨制总览

```
                     ┌──────────────────────────────┐
   浏览器  ──WS/REST──▶│  hub (tmux-weblink server)   │
                     │  ├─ 终端通道：tmux attach     │──▶ tmux server（现状，不变）
                     │  └─ bots 通道：BotManager     │──▶ pi --mode rpc（每 bot 一个进程）
                     └──────────────────────────────┘
```

两条通道**互不影响**：同一个项目目录可以同时"在终端里看"和"和 bot 聊"。
bots 通道的会话、进程、资源全部落在 hub 自己的数据目录，不写项目目录。

---

## 2. 已确认的决策

| # | 决策 | 值 |
|---|---|---|
| D1 | Pi 二进制 | **使用宿主机安装的 `pi`**（可在模板/实例上覆盖 `binaryPath`）；启动时探测版本，低于最低版本给出警告 |
| D2 | HOME | **保留宿主 HOME**（让 git / ssh 正常工作） |
| D3 | 项目资源 | **默认 `ignore`**：不加载项目 `.pi`（`--no-approve`）且不加载 `AGENTS.md`/`CLAUDE.md`（`--no-context-files`）；模板可改为 `inherit` |
| D4 | 模板资源 | **引用共享库**（`library/…` 的绝对路径写进 settings 数组），不拷贝；实例内的修改写实例自己的 agent dir |
| D5 | UI | **复刻 T3code 的交互与视觉**（不 vendor 其代码库，必要时局部搬运 MIT 组件） |
| D6 | bots 语义 | 模板 = 一套 agent 目录；实例 = 模板在某个项目路径下的"切片"，同模板可多次实例化，**session 互相独立** |
| D7 | 凭证 | 所有 bot **共享** `auth.json` / `models.json`（软链到 `/data/bots/shared/`） |
| D8 | super bot | 可以**全权管理**子 bot（改模型/工具/停止/发消息）；**不能把子 bot 的权限模式提到超过自己**（要提权需开启 D9 的委托开关） |
| D9 | 审批 | 所有审批进 **Needs-you 收件箱**；设置项"允许 super bot 代为批准"（**默认关**），开启后 super bot 必须**带理由**，人仍看到 Allow/Deny，**先答先得**，全程留痕 |
| D10 | 深度/并发 | 嵌套深度默认 **4**（root=0，硬护栏，子 bot 不能自己抬高）；**无并发上限**（每项目不再设槽位，创建/恢复即启动）；`wait` 超时 **45s**（超时不取消子 bot） |
| D11 | 默认工作区 | `shared`（复用项目 cwd）；`worktree` 可选（hub 自动 `git worktree add`，完成后可看 diff） |

---

## 3. 数据模型

```ts
type Template = {
  id: string;                 // 目录名，稳定标识
  name: string;
  runtime: string;            // 记录的 pi 版本（信息用途，实际用宿主 pi）
  manifest: TemplateManifest; // 见 §4
  createdAt: string;
};

type BotInstance = {
  id: string;
  templateId: string;
  title: string;
  projectPath: string;        // 用户选择的工作目录
  isolation: 'shared' | 'worktree';
  workspacePath: string;      // worktree 时的实际路径，否则 = projectPath
  parentBotId?: string;       // super bot 关系
  depth: number;              // root=0
  runtimeMode: 'supervised' | 'auto-accept-edits' | 'full-access';
  approvalPolicy: 'human' | 'delegate-to-parent';
  status: BotStatus;
  sessionFile: string;        // <bot>/sessions/<id>.jsonl
  pid?: number;
  createdAt: string;
  budget?: { maxTokens?: number; maxMinutes?: number };
};

type BotStatus =
  | 'queued' | 'starting' | 'running'
  | 'waiting_input' | 'waiting_approval'
  | 'completed' | 'failed' | 'cancelled' | 'stale';

type Approval = {
  id: string; botId: string; kind: 'tool' | 'question';
  toolName?: string; summary: string; detail?: string;
  state: 'pending' | 'allowed' | 'denied';
  decidedBy?: 'human' | 'parent-bot'; reason?: string; decidedAt?: string;
};

type BotTask = {            // 编排视图（Orca 的 Task/Dispatch 简化版）
  id: string; parentBotId: string; childBotId: string;
  title: string; brief: string;
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  result?: { text?: string; tokens?: number; diffStat?: string; error?: string };
};
```

事件（推给前端，持久化到 bot 事件日志）：

```ts
type BotEvent =
  | { type: 'status'; status: BotStatus; at: string }
  | { type: 'message'; role: 'user'|'assistant'|'system'|'tool'; item: MessageItem }
  | { type: 'delta'; messageId: string; kind: 'text'|'thinking'|'tool-args'; delta: string }
  | { type: 'tool'; phase: 'start'|'update'|'end'; callId: string; name: string; args?: unknown; output?: string; isError?: boolean; durationMs?: number }
  | { type: 'approval'; approval: Approval }
  | { type: 'usage'; tokens?: Usage; contextWindow?: { used: number; total: number } }
  | { type: 'notice'; level: 'info'|'warn'|'error'; text: string };
```

---

## 4. 模板清单（`template.json`）

```jsonc
{
  "schema": 1,
  "name": "reviewer",
  "description": "只读审查：解释代码、指出风险，不改文件",
  "agent": {
    "system": "SYSTEM.md",                  // 相对模板目录
    "appendSystem": ["APPEND_SYSTEM.md"],   // 可多个
    "agents": "AGENTS.md"                   // 可选：注入到 agent dir 的上下文文件
  },
  "resources": {
    "skills":     ["library/skills/code-review", "library/skills/team/py-*", "!library/skills/team/py-legacy"],
    "extensions": ["builtin:mcp", "-builtin:llama.cpp", "library/extensions/approval-hook"],
    "prompts":    ["library/prompts/review-checklist"],
    "packages":   ["npm:@acme/pi-review@1.2.0"]
  },
  "mcp": {
    "servers": { "github": { "command": "npx", "args": ["-y", "@acme/mcp-github"] } }
  },
  "tools": {
    "allow": ["read", "grep", "find", "ls"],
    "deny":  ["bash", "edit", "write"]
  },
  "model": { "provider": "anthropic", "id": "…", "thinking": "high" },
  "permissions": { "runtimeMode": "supervised", "approvalPolicy": "human" },
  "projectResources": "ignore",   // 默认 ignore；可设 inherit
  "meta": { "icon": "🔍", "accent": "#7aa2f7" }
}
```

字段规则（依据 Pi 文档）：

- settings 里的 `skills` / `extensions` / `prompts` 数组支持：
  - `!pattern` glob 排除、`+path` 精确包含、`-path` 精确排除
  - `builtin:<name>` 引用内置扩展（`builtin:mcp`、`builtin:codemode`、`builtin:llama.cpp`、`builtin:tool-search`），`-builtin:<name>` 关闭
- `tools.allow` 写入 `defaultTools`（完整列表，最可控）；`tools.deny` 同时映射到启动参数 `--exclude-tools`（硬约束）
- `projectResources: "ignore"` → 启动加 `--no-approve --no-context-files`
- `permissions.runtimeMode` 映射到我们注入的审批扩展的 `runtimeMode`（`supervised` / `auto-accept-edits` / `full-access`）

---

## 5. 目录布局

```
/data/bots/                          # 可用 TMUX_WEB_BOTS_ROOT 覆盖
  shared/
    auth.json -> 宿主的 pi 认证       # 共享凭证（软链）
    models.json -> 宿主的模型配置
  library/                            # 只读资源库（模板引用）
    skills/ extensions/ prompts/ mcp/
  templates/<templateId>/             # template.json + SYSTEM.md 等
  instances/<botId>/
    agent/
      settings.json                   # 物化生成
      mcp.json
      skills/ -> ../../library/...    # 软链（或直接写绝对路径，见 §6）
      extensions/ -> ...
      SYSTEM.md -> ../../templates/...
      trust.json                      # 本项目路径的信任决定（inherited 模式）
      npm/node_modules/               # pi install 的包落点（随 agent dir 自动隔离）
    sessions/*.jsonl
    events.jsonl                      # 我们自己的事件日志（用于 UI 回放/状态重建）
```

---

## 6. 启动与隔离

```bash
PI_CODING_AGENT_DIR=<bot>/agent \
PI_CODING_AGENT_SESSION_DIR=<bot>/sessions \
PI_OFFLINE=<按需> \
PI_TELEMETRY=0 \
pi --mode rpc \
   --session-dir <bot>/sessions \
   --session   <bot>/sessions/<id>.jsonl \
   --no-approve --no-context-files        # projectResources=ignore 时
   --tools <allow...> --exclude-tools <deny...> \
   --provider <p> --model <m>
```

环境变量处理：

- **清空**所有继承的 `PI_*`，再显式设置上表中的项（避免宿主 `PI_CODING_AGENT_DIR` 等泄漏）
- **不要设置 `PI_PACKAGE_DIR`**：它是 Pi **程序自身**的安装目录（Nix/Guix 用途），指向 bot 目录会让 Pi 找不到自己的 `package.json`/themes/docs。已安装的包实际落在 `<agent-dir>/npm/node_modules`，随 `PI_CODING_AGENT_DIR` 自动隔离
- 保留宿主 `HOME`（D2），因此 `~/.gitconfig`、`~/.ssh` 可用；`npm_config_cache` 建议指向 `<bot>/npm-cache` 以免污染宿主
- 二进制路径：默认 `pi`（PATH 查找），模板可覆盖 `binaryPath`；启动前 `pi --version` 探测，低于 **0.84.3** 只告警不阻断，并记录到 bot 事件

宿主机影响矩阵（D1/D2 前提）：

| 层 | 结果 |
|---|---|
| 宿主 `~/.pi/agent` 的 settings/skills/extensions/prompts | 被 `PI_CODING_AGENT_DIR` 完全绕过 |
| 宿主 `pi install` 的包 | 落在 `<agent-dir>/npm/node_modules`，被 `PI_CODING_AGENT_DIR` 隔离（已实测：隔离环境 `pi list` 看不到宿主包） |
| 宿主已登录的凭证 | **共享**（D7，软链） |
| 内建扩展 | 随宿主 Pi 版本；按模板 `-builtin:*` 开关 |
| 项目 `.pi` / `AGENTS.md` | 默认关闭（D3），模板可开 |
| Pi 版本 | 随宿主（D1），我们只探测+告警 |

---

## 7. 会话生命周期与事件

状态机：

```
queued → starting → running ⇄ waiting_input / waiting_approval
                 → completed | failed | cancelled
                 → stale（进程没了但 session 文件在，可 resume）
```

事件来源（Pi RPC，`docs/json.md`）：

- `agent_start` / `agent_end` / **`agent_settled`**（真正的收尾；`agent_end` 后可能还有重试/压缩/队列）
- `message_start` / `message_update`（`text_delta` / `thinking_delta` / `toolcall_delta`）/ `message_end`（权威内容）
- `tool_execution_start` / `update` / `end`
- `queue_update`、`thinking_level_changed`、compaction、retry

映射要点：

- 前端增量渲染只吃 `delta`；最终以 `message_end` 校准（避免丢字/重影）
- 每 bot 一个事件日志（`events.jsonl`），hub 重启后从 session 文件 + 事件日志重建 UI
- `stale` 检测：进程消失但 session 未正常结束 → UI 标灰，可一键 resume

---

## 8. 编排（super bot）

super bot = 普通 bot 的模板 + 编排 MCP 工具（hub 提供），并用 `tools.deny` 去掉 `bash/edit/write`。

MCP 工具签名（v0）：

```ts
bot_create({ templateId, projectPath?, isolation?, title, brief, runtimeMode? })
  → { botId, status }
bot_list({ parentBotId?, projectId?, status? })
  → BotSummary[]
bot_status({ botId }) → { status, lastEventAt, usage?, pendingApprovals, result? }
bot_message({ botId, text, mode: 'steer'|'follow_up' })
bot_wait({ botIds: string[], timeoutMs? }) → { botId, status }   // 45s 上限
bot_result({ botId }) → { text, toolSummary, diffStat? }
bot_done({ botId, outcome: 'succeeded'|'failed', summary })       // 子 bot 主动汇报
bot_ask({ botId, question, options? })                            // 子 bot 提问 → Needs-you
bot_abort({ botId, cascade?: true, text? })   // 中断当前回合；cascade 递归子 bot；text 中断后立刻投递新指令
bot_diff({ botId }) → { stat, patch? }
```

护栏：

- `depth >= 4` 拒绝 `bot_create`，提示"在当前 bot 内完成"
- 无并发上限：`queued` 只表示「还没轮到启动」（创建/恢复后由 pump 立即拉起），不会因为同项目里已有其他 bot 而排队
- `bot_abort` 中断（`cascade:true` 时父 → 子 → 孙）；没有单独的 stop：中断保留会话（`cancelled`），彻底清理用 `bot_delete`
- 子 bot 的 `runtimeMode` 不得超过父（D8）；提升需要显式的人为操作
- 子 bot 启动时注入 **dispatch preamble**（`botId`/`taskId`/汇报方式/停止方式），否则它不知道要调 `bot_done`
- 子 bot 进入终态时，hub 会自动把结果摘要作为 **follow-up 消息**推给父 bot（父 busy 时排队，父已被 stop/delete 时跳过），父不需要轮询 `bot_wait`

---

## 9. 审批与 Needs-you 收件箱

- 我们注入一个 Pi 扩展，在 `pi.on('tool_call')` 里做阻塞审批：
  - `full-access` → 直接放行（模板/人可设）
  - `auto-accept-edits` → 仅工作区内置 `edit`/`write` 放行
  - 其余 → `ctx.ui.confirm(...)` → `extension_ui_request` → hub → 前端审批卡
- 审批统一进收件箱（跨 bot 聚合），支持"同类批量批准"
- D9 开关开启时，super bot 也可通过 `bot_approve({approvalId, allow, reason})` 作答；**先答先得**，人的按钮仍然可见
- 全部审批写入审计日志（谁、何时、理由、结果）

---

## 10. HTTP / WS 接口（草案）

```
GET    /api/bots/templates               模板列表
GET    /api/bots/templates/:id           模板详情（manifests + 解析后的资源）
POST   /api/bots/templates               创建/更新模板
GET    /api/bots/catalog?runtime=...     可选项清单（skills/extensions/prompts/mcp/tools）
POST   /api/bots                         创建实例 { templateId, projectPath, isolation, title }
GET    /api/bots?project=&parent=        实例列表（供侧边栏树）
GET    /api/bots/:id                     实例详情（状态/用量/审批）
POST   /api/bots/:id/input               发送用户消息（steer/follow_up）
POST   /api/bots/:id/abort               中断当前回合（body: cascade? / text?）
POST   /api/bots/:id/resume              从 session 恢复
GET    /api/bots/approvals               Needs-you 收件箱
POST   /api/bots/approvals/:id           作答 { allow, reason }
WS     /ws/bots/:id                      事件流（BotEvent）
```

---

## 11. UI 复刻清单（照 T3 交互，我们的实现）

| T3 要素 | 我们的落点 | 阶段 |
|---|---|---|
| 线程列表（按项目分组、状态点） | 复用现有 Sidebar，新增 "Bots" 段；状态点：running/waiting/done/failed | M0 |
| 消息时间线（文本/推理/工具卡） | 新 chat 面板；工具卡折叠、显示参数/输出/耗时 | M0 |
| Composer（@文件、/命令、附件） | 复用现有输入组件；@ 走 `/api/fs/*`，/ 走模板 prompts + 我们内置命令 | M0 |
| 审批卡（Allow/Deny + 理由） | 收件箱 + 内嵌卡片 | M0 |
| Diff 视图 | 读 worktree 的 `git diff`，逐文件折叠（可搬 T3 MIT 组件） | M1 |
| 模型/thinking/速度选择器 | `/api/bots/catalog` + `set_model`/`set_thinking_level` RPC | M1 |
| 子代理条（父对话下挂子任务卡 + 停止按钮） | `bot_list(parent)` 渲染 | M1 |
| Needs-you 收件箱（跨 bot） | 顶部徽标 + 抽屉；批量批准 | M2 |
| 上下文窗口/用量指示 | usage 事件 | M2 |

视觉基线：等宽字体、卡片化工具输出、低饱和状态色（与现有 shell 的主题变量对齐）。

---

## 12. 里程碑

- **M0（单 bot 可用）**：模板/实例 CRUD、RPC 进程管理、聊天 UI、审批卡、session resume
- **M1（编排最小闭环）**：MCP 编排工具（create/list/status/wait/abort/message/result）、父子分组 UI、深度护栏
- **M2（生产化）**：worktree 隔离 + diff/合并、Needs-you 收件箱 + 委托批准、事件日志回放、预算与告警

---

## 13. 风险与待验证项

1. **宿主 Pi 版本**（D1）——已验证：`pi --version` 输出纯版本号（本机 `1.5.2`），可稳定解析；低于 0.84.3 时只告警不阻断。
2. **已安装包的落点**——已验证：`pi install` 写到 `<agent-dir>/npm/node_modules`，隔离 agent dir 后宿主包不可见；`PI_PACKAGE_DIR` 不是包目录，**不要设置**。
3. **AGENTS.md 取舍**（D3）：默认 `ignore` 会让 bot 看不到项目约定；建议在创建实例的 UI 上把"继承项目上下文（AGENTS.md）"作为显式勾选（默认关）。
4. **`pi install`/`update` 的网络与锁**：多个 bot 共用 library 时，包安装需要串行化，避免并发写坏缓存。
5. **进程回收**：hub 崩溃后 pi 子进程仍在跑；需要用进程组/父子关系（T3 用 detached 进程组 + 信号）保证可清理，并在启动时对账 `pid`。
6. **一个 session 只能有一个活跃进程**：resume 前必须确认旧进程已退出，否则 Pi 会拒绝（T3 用固定 `--session` + 空闲释放绕开）。
7. **JSONL framing**：只按 `\n` 分帧，禁止 `readline`（会把 U+2028/2029 当行分隔）。
8. **UI 工作量**：复刻 T3 是最大的一块；M0 只做"能读能发能批"，避免一开始追平所有细节。

---

## 14. 下一步

1. ~~验证 `PI_PACKAGE_DIR` 落点与版本探测~~ → 已完成，见 §15。
2. 按 M0 拆分任务：数据层（templates/instances）→ 进程管理（spawn/resume/回收）→ 事件规范化 → UI（列表/聊天/审批）。
3. 编排队列（M1）先只做 `bot_create/list/status/wait/abort`，`diff/合并` 留到 M2。
4. 待补的实测项：`pi config` 的 builtin 列表是否可非交互读取（目前用文档名单兜底）、npm 包安装的并发锁行为。

---

## 15. 验证记录（2026-12）

在真实宿主机（`pi 1.5.2`）上做的只读验证，结论已回写 §6：

| 验证项 | 命令 | 结果 |
|---|---|---|
| 配置隔离 | `PI_CODING_AGENT_DIR=/tmp/t1/agent pi install /tmp/pi-pkg-test` | 声明写入隔离的 `settings.json`；宿主 `~/.pi/agent/settings.json` md5 未变、无新文件 |
| 包隔离 | `PI_CODING_AGENT_DIR=/tmp/t1/agent pi list` | 只列出测试包；宿主的 `pi-subagents` / `pi-context-view` 等不可见 |
| 包的真实落点 | 检查宿主 agent dir | `<agent-dir>/npm/node_modules`（故随 agent dir 隔离） |
| `PI_PACKAGE_DIR` 语义 | 读 dist 源码 | 是 **Pi 程序自身**的安装目录（Nix/Guix），**不能**指向 bot 目录 |
| 版本探测 | `pi --version` | `1.5.2`（纯版本号，可解析） |
| 模型目录 | `pi --list-models` | 固定列 `provider model context max-out thinking images`，可解析（无 `--json`） |
| 内置扩展名单 | 文档 + `pi --help` | `builtin:mcp`、`builtin:codemode`、`builtin:llama.cpp`、`builtin:tool-search`；`-e builtin:<name>` 可显式加载 |
| 项目 trust 无交互 | 文档 §Project trust | RPC 模式不能弹窗：`inherit` 时需 `--approve` 或 `trust.json`；`ignore` 时用 `--no-approve --no-context-files` |

---

## 16. 使用说明（当前实现）

1. 打开侧边栏 **Bots** 分组 → 点 **⚙** 打开模板编辑器
   - 勾选 skills / extensions / prompt 模板 / 工具允许列表，填写 system prompt
   - 选择模型与 thinking 等级、审批模式（supervised / auto-accept-edits / full-access）
   - 勾选 **Super bot** 即获得编排工具（创建/停止/查询子 bot）
2. 新建 bot 的入口（**不含** session 编辑弹窗）：
   - 侧边栏**文件夹分组标题**右侧的 **＋**（在该目录里新建）
   - **Files** 视图里任意目录行右侧的 **＋**（直接用该目录作为项目路径，免手输）
   - Files 视图顶部的 "**+ Create bot in this folder**" 行（当前目录）
   之后选模板、确认路径、选择 `shared` 或 `worktree`
3. 点击 bot 进入对话：流式文本、思考过程、工具卡片（可展开参数与输出）、审批卡片
4. 顶部 **Needs you** 汇总所有 bot 的待审批请求；也支持批量处理
5. 回合结束后 bot 进程可能退出，**再发消息会自动用同一 session 恢复**（无需手动 Resume）
6. 模板列表每行有 **Edit / Copy / Delete**：Copy 复制出一个 `<名字> copy`，改两下就是一套相似模板
7. 侧边栏把 **bot 和 tmux session 放在同一个文件夹分组里**：bot 用蓝色机器人图标 + 状态点区分，分组标题的 `+` 直接在该目录建 bot
7. 审批控制（bot 视图右上角）：
   - **模式下拉**（三档，含只读工具自动放行的语义）：
     - **默认**：只读工具（read/grep/find/ls/tool_search）直接放行，其余（bash/edit/write/扩展/MCP 工具）问人
     - **Super agent 监管**：其余工具转给上级 bot 决定（它用 `bot_approve` 带理由回答）；人仍然能看到并回答，先答先得；没有上级时回落为"默认"
     - **Full access**：全部放行，不弹审批（包含前两档放行的一切）
     —— 立即生效（审批扩展每次调用读取 `<agent>/.runtime-mode`，不重启会话）
   - **Allow all (n)**：一键批准该 bot 当前所有待审批
   - 单张审批卡上的 **Always allow <tool>**：把该工具加入 `<agent>/.allowed-tools`，以后不再询问

环境变量：

| 变量 | 用途 |
|---|---|
| `TMUX_WEB_BOTS_PI_HOME` | 共享凭证的 Pi 配置目录（默认 `~/.pi/agent`），只软链 `auth.json`/`models.json` |
| `TMUX_WEB_DATA_DIR` | 数据根（bots 目录在 `<data>/bots`） |

已实现范围：模板/实例 CRUD、Pi RPC 会话、事件流（WS `/ws/bots/:id`）、审批、中断/恢复/删除、worktree 隔离、编排工具（create/list/status/message/wait/result/abort/approvals/approve）、深度 4 的限制（并发不设上限）、成本为 0 的本地事件日志回放。

尚未实现（M2 剩余）：Needs-you 的"同类批量批准"、diff/合并 UI、预算告警、模板导入导出。

---

## 17. 数据存放与升级安全

模板是用户内容，**永远不放在 npm 包里**（包目录只有代码）。默认位置：

```
<dataRoot>/bots/
  templates/<id>.json          # 模板正文
  templates/.history/<id>/     # 每次编辑/删除前的快照（保留最近 10 份）
  instances.json + instances/  # bot 实例与会话
  library/                     # 技能/扩展/prompt/MCP 预设（模板引用这里）
  api-token                    # 编排工具用的内部令牌
```

- 生产 `<dataRoot>` = `~/.tmux-web`；开发模式 = `~/.dev/.tmux-web`
- 可用 **`TMUX_WEB_BOTS_DIR`** 固定 bots 目录（例如指向备份盘），dev/prod 切换也不会分叉
- `npm install -g tmux-weblink@新版本` 与 `systemctl restart` 都不会触碰这些文件
- 编辑/删除模板会**自动留快照**：`templates/.history/<id>/<时间戳>.json`（可直接复制回去恢复）
- **导出/导入**（模板编辑器里 Export / Import）：一个 JSON 包含全部模板 + library 文件，用于换机器迁移或灾备；导入时已存在的 library 文件默认保留（不覆盖团队更新的共享技能）

恢复方式（任选）：
1. UI：模板编辑器 → Import 选择导出的 JSON
2. 命令行：把 `.history/<id>/` 里最新的一份复制为 `templates/<id>.json`
3. 整体迁移：`TMUX_WEB_BOTS_DIR=/path/to/backup/bots` 指向备份目录后重启
