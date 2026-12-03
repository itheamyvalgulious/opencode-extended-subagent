# opencode-extended-subagent

[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](./LICENSE)
[![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-black)](https://opencode.ai)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://www.typescriptlang.org)

OpenCode v2 的 subagent 编排插件。原生 subagent 工具负责运行子会话; 本插件补上编排层: 强约束的 spawn 契约、
批量 fan-out、只在整组完成时唤醒一次父会话的反馈组、带用户同意门控的 agent 间通信、可跨重启的定时唤醒, 以及
带递归成本的实时侧边栏。

[English](./README.md) | 简体中文

## 特性

- **显式 `spawn`** — `name`、`model`、`variant`、`group`(以及可选的 `agent`)全部必填并记录, mesh 始终知道每个
  subagent 是谁、跑在什么模型上、属于哪个批次。
- **`swarm` 批量派生** — 一个提示词模板 + N 个条目, 每个条目替换 `{{fill}}`, 生成 `name-1..N`, 自动同组。
- **反馈组** — 同组所有成员到达终态(`idle` / `error` / `interrupted` / `stopped`)后, 父会话只被唤醒一次并收到
  完整状态列表; 之后再次 `agent_send` / `broadcast` 会重置组状态, 全员完成后再次通知。
  每个 location 只驱动自己目录下的会话, 完成声明记在共享存储里, 因此多开目录、插件重载都不会重复唤醒。
- **Agent mesh** — 列出、读取、发消息、中断、强行停止任意 agent; subagent 可以主动向父会话上报。
- **需用户同意的互通门控** — 未经主 agent 开启, subagent 之间的消息会被拒绝; 而主 agent 只有在用户明确同意后才
  能开启。
- **持久定时器** — `set_timer` 在 N 秒后唤醒所属会话一次; timer 跨 server 重启存活。
- **实时侧边栏** — 状态符号、名称、模型、组别、单 agent 成本与递归成本; 点击行进入该 subagent 的会话, 点击 `✕`
  强行停止。
- **重启恢复** — mesh 注册表与 timer 都会持久化, 重启后对账一次。
- **无构建步骤** — 插件宿主直接加载 TypeScript 源码; 运行时只依赖 OpenCode 已提供的 OpenTUI / Solid 包。

## 环境要求

- 支持插件与 TUI 侧边栏的 OpenCode v2。按 `@opencode/plugin` 2.0.18 开发, 在 OpenCode 2.2.3 上测试; 预览版 API
  可能随 OpenCode 版本变化。
- 一个 subagent 型 OpenCode agent(默认 `general`, 可在 spawn 时用 `agent` 覆盖)。

## 安装

### 从 GitHub 安装(推荐)

```bash
opencode plugin add github:itheamyvalgulious/opencode-extended-subagent
opencode reload
```

### 本地克隆安装

```bash
git clone https://github.com/itheamyvalgulious/opencode-extended-subagent.git \
  ~/.config/opencode/plugins/opencode-extended-subagent
```

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": ["/home/you/.config/opencode/plugins/opencode-extended-subagent"]
}
```

TUI 侧边栏通过包内的 `./tui` 导出自动加载, 无需单独安装。

## 配置

插件选项写在 `~/.config/opencode/opencode.json` 的插件条目里。纯字符串条目无法传选项, 需要改成对象形式:

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": [
    {
      "package": "/home/you/.config/opencode/plugins/opencode-extended-subagent",
      "options": {
        "mesh_models": ["anthropic/*", "google/gemini-3-pro"]
      }
    }
  ]
}
```

`mesh_models` 用于限制 `mesh_models()` 工具只列出一部分模型, 避免把全部 provider 的模型都塞进上下文:

- `"provider/model-id"` — 精确匹配一个模型;
- `"provider/*"` — 该 provider 的全部模型;
- `"provider"` — 同上(等价于 `provider/*`);
- `"prefix*"` — 按 `provider/model-id` 前缀匹配;
- `"*"` — 全部模型。

也接受逗号分隔的字符串, 例如 `"anthropic/*, openai/gpt-6"`。不配置时列出全部模型。
该选项只影响 `mesh_models()` 的展示, `spawn` / `swarm` 仍按真实可用的模型校验。

## 快速上手

直接要求主 agent 批量处理, 例如:

> 并行重构 auth、API 和数据库三个模块, 每个都用高推理档模型, 三个全部完成后告诉我一次。

agent 会调用插件工具:

```text
spawn(prompt: "重构 src/auth ...", name: "auth-refactor",
      model: "anthropic/claude-sonnet-4-5", variant: "high", group: "refactors")

spawn(prompt: "重构 src/api ...",  name: "api-refactor",
      model: "anthropic/claude-sonnet-4-5", variant: "high", group: "refactors")

spawn(prompt: "重构 src/db ...",   name: "db-refactor",
      model: "anthropic/claude-sonnet-4-5", variant: "high", group: "refactors")
```

三个成员同在 `refactors` 组。父会话会一直休眠到整组结束, 然后收到一次通知。用
`agent_read("auth-refactor", tail: 10)` 查看某个成员的最近工作。

用模板批量派生:

```text
swarm(prompt: "审计 {{fill}} 的注入与越权问题。只报告, 不要修改文件。",
      items: ["src/auth.ts", "src/api/", "src/db.ts"],
      name: "audit",
      model: "anthropic/claude-sonnet-4-5",
      variant: "medium",
      group: "security-audit")
```

这会创建 `audit-1`、`audit-2`、`audit-3`, 同属一个反馈组。

## 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `spawn` | `prompt`, `name`, `model`, `variant`, `group`, `agent?` | 创建一个 subagent。`name` 在 mesh 内唯一; `model` 为 `provider/model-id`; `variant` 必须是该模型支持的档位; `agent` 默认 `general`。 |
| `swarm` | `prompt`, `items`, `name`, `model`, `variant`, `group`, `agent?` | 批量创建 `items.length` 个 subagent。`prompt` 中的每个 `{{fill}}` 被一个条目替换, 成员命名为 `name-1..N`。 |
| `broadcast` | `group`, `text` | 向同组全部成员发送一条消息, 并重置该组的完成通知。从 subagent 内调用时需互通门控已开启。 |
| `agent_list` | — | 列出 mesh 内全部 agent(含 root)的实时状态、活跃 timer 与互通门控状态。用于发现成员, **不要**用它轮询完成情况。 |
| `agent_read` | `target`, `tail?`, `limit?` | 读取某个 agent 的最近上下文。`target` 为 subagent 名/ID, 或在 subagent 内使用 `parent` / `main` / `self`。 |
| `agent_send` | `target`, `text` | 给任意 agent 发消息。主 → 子: steering 输入, 在对方下一个 step 边界读取 (忙时也送达); 子 → `parent`: 主动上报; 子 → 同伴: 受 `allow_peer_messaging` 门控。 |
| `agent_interrupt` | `target` | 中断当前轮, subagent 保留完整上下文继续存活。 |
| `agent_stop` | `target` | 强行停止 subagent(终态, 会话保留)。 |
| `allow_peer_messaging` | `enabled`, `group?` | 仅主 agent 可调用的 subagent 互通门控。省略 `group` 表示全部组。只有用户明确同意后才能调用。 |
| `mesh_models` | — | 列出可用于 spawn/swarm 的模型 id(`provider/model-id`)与 subagent 型 agent id。不发起 API 调用, 不消耗 token。可用插件选项 `mesh_models` 限制只列一部分。 |
| `set_timer` | `time`, `message` | `time` 秒后唤醒调用方会话一次。持久化, server 重启后自动重建。 |

插件还会向每个主会话注入编排规则、向每个 subagent 会话注入 mesh 规则, 因此 agent 无需额外配置就能理解组语义、
"禁止轮询"约定与互通门控。

## 侧边栏

`sidebar.content` 槽位显示:

- 每个已跟踪 subagent 一行: 状态符号、名称、模型、组别、递归成本;
- 当前 root 下其他子会话的链接行(例如中间原生会话): 标题、agent、模型与成本, 可点击进入但只读;
- 头部显示 agent 总数、总成本、互通门控状态与链接会话数;
- **点击行**进入对应会话;
- **点击已跟踪 subagent 行尾 `✕`** 强行停止该 subagent。

状态符号: `○` 启动中, `●` 运行中, `↻` 重试中, `✓` 空闲/完成, `⚠` 出错, `✕` 被中断, `■` 已停止。

## 工作原理

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 服务端插件: 工具、RPC handler、系统提示词 hook、mesh 注册表、timer、重启对账。 |
| `tui.ts` | TUI 插件: 侧边栏视图与 RPC 客户端。 |
| `rpc.ts` | 共享 RPC 契约(`extended-subagent`)。 |

- **会话**: `spawn` 创建带 `parentID` 的真实子会话, 记录请求的 agent/model/variant, 然后发送初始指令。因此
  subagent 会话不会出现在 TUI / Web 的根会话选择器中。
- **注册表**: 每个 mesh agent 独立持久化在 `mesh.agent.v2.<sessionID>` storage key; 通知、timer、互通门控、
  恢复声明与主实例选举各走各的 per-entity key, 不再有共享元数据 blob。`spawn` 先写 agent 记录再广播 `updated`
  事件, 侧边栏不会看到半创建状态。旧的整体注册表 (`mesh.registry.v1`、`mesh.meta.v2`) 在加载时一次性迁移到
  per-entity key 后删除。
- **Mesh root**: root 沿真实 OpenCode 会话父链解析, 而不是只沿已跟踪 mesh agent 回溯。经过中间原生会话派生的
  mesh agent 仍属于同一个 root mesh。
- **多插件实例**: host 为每个 location 各加载一个实例, 各自持有内存 mesh。RPC `list` / `stop`、消息工具与
  `agent_list` 读取共享 storage 中的单 agent 记录并合并服务实例的实时状态, 因此侧边栏可以路由到任意实例。
- **成本**: 单 agent 成本来自会话记录; 递归成本加上全部后代; 侧边栏总计为可见树之和。

## 互通门控

双重保障:

1. **提示词层** — 注入规则写明 subagent 互通需要主 agent 许可, 而主 agent 只有在用户明确同意后才能开启。
2. **技术层** — 未经同一 mesh root 上的 `allow_peer_messaging(true, group?)`, subagent 发给同伴的消息会被拒绝。
   subagent → parent 的上报不受影响。

## 重启恢复

- **Timer** 连同触发时间一起持久化。重启后按剩余时间重建; 超长 timer 分片重建; 停机期间已过期的 timer 在启动后
  立即触发一次; timer id 基于时间戳, 两个实例不会撞号。
- **Agent** 连同组状态与初始指令一起持久化。启动后插件对账一次:
  - 终态 agent(`idle` / `error` / `interrupted` / `stopped`)一律不动 — 用户亲手中断的不复活;
  - 会话已删除的 agent 从 mesh 除名;
  - 从未收到首条指令的 agent 重发初始指令;
  - 之前在忙的 agent 对比 token/cost 推进: 有推进说明确实跑完了 → `idle`; 零推进说明被重启杀死 → 发送重启通知让
    它从完整会话历史继续, 保持 `busy`。
- 对账只跑一次。恢复期间正常事件流照常工作, 先到的终态事件获胜, 不会重复发送完成通知。

## 多实例安全

OpenCode 按 location 加载插件实例, 且插件重载会把上一代实例继续留在内存里。因此同一位置会同时存在多个实例, 它们都
收到同一份会话事件, 任何副作用都必须能承受被重复执行 N 次。状态一律一个实体一个 key, 重复性副作用一律走共享 claim:

- **存储布局** — `mesh.agent.v2.<id>`、`mesh.notify.v2.<parent>.<group>`、`mesh.timer.v2.<id>`、
  `mesh.timer.fire.v2.<id>`、`mesh.peer.v2.<root>`、`mesh.recover.v2.<agent>`、`mesh.leader.v2.<location>`。不再有单体元数据 blob:
  N 个实例共写一个 blob 必然互相覆盖(不认识某组的实例会抹掉它的已通知标记, 不认识某 timer 的实例会抹掉 timer)。
- **主实例 (leader)** — 每个 location 只有一个实例(`mesh.leader.v2.<location>`, 新一代立即抢占, 20s 僵死超时)
  执行重启对账和补发漏掉的通知; 其余工作保持各实例独立。
- **组完成** — 签名基于"第几轮完成"(`group|成员:turns`, 成员顺序归一化), 不再带 status/`updatedAt`。claim key 同时
  充当持久的"已通知"记录, 因此重载既不会重复通知也不会漏通知。旧版本写下的 claim 在首次使用时被接管, 不会把历史组
  全部重播一遍。
- **Timer** — 每个 timer 一个 key; 触发前先抢该 timer 的 claim, 所以 N 份已武装副本只会通知一次。
- **状态写入** — 状态没变的事件是 no-op。此前每个实例对每条事件都重写记录(刷新 `updatedAt`), 正是通知签名不稳定的
  根源。
- **发消息** — `agent_send` 走 steering(对方下一个 step 边界读取), 不再用 queue。排队消息只在回合正常结束时投递, 任何
  中断都会让它永久搁浅。

## 注意与限制

- 原生 `task`/`subagent` 工具不在 mesh 内: 没有 name/model/variant/group, 也没有跟踪状态、停止操作与组完成唤醒。
  如果它们是当前 root 的子会话, 侧边栏会显示为只读链接会话。需要编排时请使用 `spawn` / `swarm`。
- mesh 子会话带 `parentID`, 因此 TUI 与 Web 的根会话选择器会隐藏它们; 请从侧边栏进入。原始 `GET /api/session`
  接口仍返回全部会话(含子会话)。1.1.0 之前创建的 subagent 会话没有 `parentID`, 仍可能出现在根列表。
- `model` 必须是可用模型, `variant` 必须是该模型支持的档位; 先调用 `mesh_models()` 查询。
- 组完成要求成员到达终态。一个永远等待的 agent 会让整组(以及父会话)一直等待。
- 插件不对 subagent 做沙箱隔离: 每个 subagent 使用其 OpenCode agent 的权限运行。
- subagent 只能给同一 mesh 内的 agent 发消息, 跨 mesh 会被拒绝。
- 侧边栏依赖 TUI; 服务端工具在无 TUI 时仍可用, 但没有界面。

## 开发

```bash
npm install
npm run typecheck   # tsc --noEmit
```

没有构建步骤 — 插件宿主直接消费 `index.ts`、`tui.ts` 与 `rpc.ts`。本地开发时把插件配置指向本目录, 然后执行
`opencode reload`。

## 许可证

GPL-3.0-only, 见 [LICENSE](./LICENSE)。
