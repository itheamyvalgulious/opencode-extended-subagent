// SPDX-FileCopyrightText: 2026 ItheaValgulious
// SPDX-License-Identifier: GPL-3.0-only

/**
 * opencode-extended-subagent — server plugin
 *
 * A complement to OpenCode v2's native subagent system:
 *  - spawn / swarm / broadcast with FORCED agent name, model, variant and group
 *  - agent-mesh communication: any agent can read any agent's recent context,
 *    list every agent in the mesh, and send messages to any agent
 *    (subagent-to-subagent messaging is gated behind allow_peer_messaging,
 *    which the main agent may only enable with explicit user consent)
 *  - feedback groups: one notification to the parent when the whole group
 *    reaches a terminal state. The plugin is loaded once per location while the
 *    session event stream is server-wide, so each instance only drives sessions
 *    of its own location and the completion claim itself lives in shared
 *    storage — a completion is announced exactly once across instances and
 *    across plugin reloads
 *  - set_timer for self-wakeups
 *  - RPC surface (list/stop + updated events) consumed by the sidebar UI (tui.ts)
 *
 * Zero runtime package dependencies: only node builtins + type-only imports,
 * so the local plugin loads without any package resolution.
 */

import type { Plugin as PluginNS } from "@opencode/plugin"
import { MeshRpc } from "./rpc.ts"
import type { MeshAgentInfo, MeshAgentStatus } from "./rpc.ts"

// ── Constants ─────────────────────────────────────────────────────────────

const PLUGIN_ID = "extended.subagent"
const PLUGIN_VERSION = "1.4.0"
const DEFAULT_AGENT = "general"
const PART_LIMIT = 300
const DEFAULT_TAIL = 6
const NAME_LIMIT = 40
const FILL_TOKEN = "{{fill}}"
const VARIANTS = ["low", "medium", "high", "xhigh", "max"] as const
const COST_CACHE_TTL = 2500
const LEGACY_REGISTRY_KEY = "mesh.registry.v1"
const AGENT_KEY_PREFIX = "mesh.agent.v2."
/**
 * Legacy monolithic metadata key. Written by <= 1.2.1 and read once at boot,
 * then migrated into the per-entity keys below and removed. New code never
 * writes it: a single blob shared by N instances is a clobber magnet (one
 * instance that does not know a group wipes its `notified` flag, one instance
 * that does not know a timer wipes it, and so on).
 */
const LEGACY_META_KEY = "mesh.meta.v2"
/** Per-group notification state; also the cross-instance claim. */
const NOTIFY_KEY_PREFIX = "mesh.notify.v2."
/** One key per timer, so unrelated writes can never drop a pending timer. */
const TIMER_KEY_PREFIX = "mesh.timer.v2."
/** One key per fired timer, so only one instance announces a given timer. */
const TIMER_FIRE_KEY_PREFIX = "mesh.timer.fire.v2."
/** One key per mesh root holding the peer-messaging allowlist. */
const PEER_KEY_PREFIX = "mesh.peer.v2."
/** One key per agent holding the post-restart re-drive claim. */
const RECOVER_KEY_PREFIX = "mesh.recover.v2."
/** Per-location leadership: exactly one instance drives recovery. */
const LEADER_KEY_PREFIX = "mesh.leader.v2."
const LEADER_HEARTBEAT_MS = 5_000
/** A leader that stops heartbeating this long is replaced by any survivor. */
const LEADER_STALE_MS = 20_000
/** A completion already claimed within this window is not notified again. */
const NOTIFY_CLAIM_MS = 5_000
/** Grace period after writing the claim, so concurrent instances see it. */
const NOTIFY_CLAIM_WAIT_MS = 350
/** Window in which a second instance may not re-drive the same agent. */
const RECOVER_CLAIM_MS = 10 * 60_000
/** Same, for one timer firing. */
const TIMER_FIRE_CLAIM_MS = 60_000
/** A completion older than this is never re-announced after a restart. */
const MISSED_NOTIFY_WINDOW_MS = 10 * 60_000
/** How long a resolved session ownership is trusted. */
const OWNERSHIP_TTL_MS = 30_000
const MAX_SCAN_PAGES = 100
const MAX_SCAN_LIMIT = 500
/** Node setTimeout ceiling (~24.8d); longer timers are re-armed in chunks. */
const MAX_TIMEOUT_MS = 2147483647

// ── Types ─────────────────────────────────────────────────────────────────

type ModelRef = {
  providerID: string
  id: string
  variant?: string
}

type MeshAgent = {
  /** OpenCode session id of the subagent. */
  id: string
  /** Unique semantic name. */
  name: string
  group: string
  title: string
  agent: string
  model: string
  modelRef: ModelRef
  variant?: string
  parentID: string
  status: MeshAgentStatus
  error?: string
  retry?: { attempt: number; message: string }
  turns: number
  failures: number
  createdAt: number
  updatedAt: number
  cost: number
  /** Exact first prompt, retained while the agent may still need redelivery. */
  initialPrompt?: string
}

type GroupState = {
  members: Set<string>
  notified: boolean
}

type TimerState = {
  id: string
  sessionID: string
  message: string
  fireAt: number
  timer: ReturnType<typeof setTimeout>
  /** True when re-armed from storage after a restart (shown in agent_list). */
  restored: boolean
}

/** JSON-safe timer record persisted to storage (native handle excluded). */
type PersistedTimer = {
  id: string
  sessionID: string
  message: string
  fireAt: number
}

type SessionInfo = {
  id: string
  parentID?: string
  title?: string
  agent?: string
  model?: ModelRef
  cost?: number
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number; write?: number }
  }
  location?: { directory?: string; workspaceID?: string }
}

type SessionMessage = {
  id?: string
  type?: string
  agent?: string
  model?: ModelRef
  content?: Array<{
    type?: string
    text?: string
    tool?: string
    state?: {
      status?: string
      input?: unknown
      output?: unknown
      error?: unknown
      title?: unknown
    }
  }>
  time?: { created?: number; completed?: number }
  error?: unknown
}

type MeshEvent = {
  type?: string
  created?: number
  data?: Record<string, unknown>
}

// ── Text helpers ──────────────────────────────────────────────────────────

const trunc = (s: unknown, n = PART_LIMIT): string => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n) + `…(+${t.length - n} chars)` : t
}

const errMsg = (e: unknown): string => {
  if (!e) return "unknown error"
  if (typeof e === "string") return e
  const obj = e as Record<string, unknown>
  const msg = String(
    obj.message ?? (obj.data as Record<string, unknown> | undefined)?.message ?? obj.name ?? "",
  )
  return msg || trunc(JSON.stringify(e), 200)
}

const slugify = (name: string): string => {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, NAME_LIMIT)
  return s || "subagent"
}

const parseModelRef = (model: string): ModelRef | undefined => {
  const idx = model.indexOf("/")
  if (idx <= 0 || idx === model.length - 1) return undefined
  return { providerID: model.slice(0, idx), id: model.slice(idx + 1) }
}

const shortModel = (model: string): string => {
  const slash = model.lastIndexOf("/")
  return slash >= 0 ? model.slice(slash + 1) : model
}

/**
 * Compile the optional `mesh_models` plugin option into a predicate.
 * Accepted forms: a string (comma-separated) or an array of entries, where an
 * entry is `*`, `provider/*`, `provider`, a `prefix*`, or an exact
 * `provider/model-id`. Returns undefined when nothing is configured, meaning
 * mesh_models() lists everything.
 */
const compileModelFilter = (value: unknown): ((model: string) => boolean) | undefined => {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : []
  const patterns = raw.map((v) => String(v ?? "").trim()).filter(Boolean)
  if (patterns.length === 0) return undefined
  return (model: string) => {
    const slash = model.indexOf("/")
    const provider = slash > 0 ? model.slice(0, slash) : ""
    return patterns.some((p) => {
      if (p === "*") return true
      if (p.endsWith("/*")) return provider === p.slice(0, -2)
      if (p.endsWith("*")) return model.startsWith(p.slice(0, -1))
      if (!p.includes("/")) return provider === p
      return model === p
    })
  }
}

const statusGlyph = (status: MeshAgentStatus): string => {
  switch (status) {
    case "busy":
    case "starting":
      return "●"
    case "idle":
      return "✓"
    case "error":
      return "⚠"
    case "interrupted":
      return "✕"
    case "stopped":
      return "■"
    default:
      return "·"
  }
}

const fmtCost = (cost: number): string => {
  if (cost === 0) return "$0"
  if (cost < 0.01) return `$${cost.toFixed(4)}`
  if (cost < 1) return `$${cost.toFixed(3)}`
  return `$${cost.toFixed(2)}`
}

// ── System rules ──────────────────────────────────────────────────────────

const MAIN_RULES = `<extended-subagent-system>
## Extended Subagent System (main agent)

You orchestrate subagents through the extended-subagent plugin:

- \`spawn(prompt, name, model, variant, group, agent?)\` — Spawn one subagent and give it an initial instruction. NON-BLOCKING. \`name\`, \`model\`, \`variant\` and \`group\` are REQUIRED. \`model\` is 'provider/model-id' (e.g. \`anthropic/claude-sonnet-4-5\`); use \`mesh_models()\` for the model list. \`agent\` is the OpenCode agent id the subagent runs as (default "${DEFAULT_AGENT}"; subagent-capable only). Unlike the native task/subagent tool, this spawn always records the group, model and variant you choose.
- \`swarm(prompt, items, name, model, variant, group, agent?)\` — Spawn a whole group at once: every entry of \`items\` replaces \`${FILL_TOKEN}\` in \`prompt\`, producing one subagent per item, all in the same feedback group, named name-1..N.
- \`broadcast(group, text)\` — Send one message to every subagent of one of your groups at once.
- \`agent_list()\` — List every agent in your mesh (subagents + root) with live status, plus your active timers. NEVER poll it to check completion: group completion wakes you automatically.
- \`agent_read(target, tail?, limit?)\` — Read the recent conversation of any agent (subagent, or "parent"/"main" when you run as a subagent). \`tail\` = last N messages (default ${DEFAULT_TAIL}).
- \`agent_send(target, text)\` — Send a message to any agent: to a subagent (steering input, read at its next step boundary even mid-turn), or to your own parent when you run as a subagent ("parent"). Subagent-to-subagent sending is only permitted after you call \`allow_peer_messaging\`.
- \`agent_interrupt(target)\` — Interrupt a subagent's current turn; it stays alive with full context.
- \`agent_stop(target)\` — Force-stop a subagent (terminal state, kept in the list as stopped).
- \`allow_peer_messaging(enabled, group?)\` — Gate for subagent-to-subagent messaging. ONLY call it after the user EXPLICITLY consented to subagents talking to each other; the tool is the technical gate, the consent rule is yours to enforce. Omit \`group\` to allow all groups, or pass one group id.
- \`mesh_models()\` — List the models ('provider/model-id' only) and subagent-capable agent ids for spawn/swarm.
- \`set_timer(time, message)\` — Async: after \`time\` seconds, wake this session once with \`message\`. Persisted: survives server restarts.

## 派生方式 (必须用 spawn)

- 派生 subagent 时必须使用本插件的 \`spawn\` / \`swarm\`, 不要使用原生 \`task\`. 反馈组唤醒、\`agent_send\`/\`agent_read\` 的 mesh 通信、侧边栏 subagent 面板和递归成本统计, 都依赖本插件在 spawn 时记录的 name/model/variant/group; 用 \`task\` 派生的子会话不在 mesh 内, 这些功能全部用不上.

## Feedback groups

- 同 group 的一组 subagent 全部到达终态 (idle / error / interrupted / stopped) 后, 你被唤醒一次, 通知里列出各 subagent 的名称与状态.
- 需要等一批独立子任务全部完成后再继续时, 给它们相同的 group (\`swarm\` 自动同组).
- 组通知发出后, 对组内任一成员再次发消息 (agent_send / broadcast) 会重置组状态, 全员再次完成后会再通知一次.
- 单个 subagent 出错只静默记录; 全组终态时统一汇报.
- server 重启后自动对账：终态成员一律不动；重载时未完成的成员，有进展则正常收尾，无进展则自动续跑（保持 busy）。

## Waiting rules (default)

- 禁止用 sleep 或 \`set_timer\` 等待 subagent 完成.
- 当前没有可做的事时, 直接结束本轮动作, 静待组完成通知唤醒; 不要空转等待.
- 禁止轮询 \`agent_list\` 检查完成情况.
- 默认情况下, \`set_timer\` 用于某个 subagent 正在执行超长任务 (预计超过 1 小时) 且用户明确要求监控时, 用它中途查看是否跑偏; 用户明确要求其他用途时遵循用户.

## Peer messaging consent (IMPORTANT)

- subagent 之间的互通只有在用户明确同意后才可开启: 你只能在获得用户明确同意后调用 \`allow_peer_messaging\`, 且只按用户同意的范围 (某组或全部) 开启.
- 未开启时, subagent 之间的 \`agent_send\` 会被技术性拒绝; subagent → parent 的上报不受影响.

## User override

- 本段提示词中的所有规则均为默认行为指导. 用户的明确要求优先于本段提示词, 可以覆盖其中的任意规则.
</extended-subagent-system>`

const SUBAGENT_RULES_HEADER = `<extended-subagent-system>
## Extended Subagent System (subagent)`

const SUBAGENT_RULES_FOOTER = `
## Rules

- \`agent_list()\` — List every agent in the mesh (the root/main agent and all subagents) with live status. This is how you discover who exists.
- \`agent_send(target, text)\` — Send a message to another agent. \`target\` "parent" (or "main") reaches the main agent orchestrating your group; a subagent's name or session id reaches that subagent. Use \`agent_send("parent", ...)\` to proactively report a blocker, a needed decision, or early completion — the parent is woken with your message.
- \`agent_read(target, tail?, limit?)\` — Read the recent conversation of any agent in the mesh, including "parent".
- Subagent-to-subagent messaging is restricted: it only works when the main agent has enabled it via \`allow_peer_messaging\` (which itself requires the user's explicit consent). If your send to a peer is rejected, do not retry it; message the parent instead.
- 你和同 group 的其他 subagent 全部到达终态后, 主 agent 会被自动唤醒一次; 普通进度无需反复上报.
- 遇到不明确的需求, 阻塞, 或无法自行解决的问题时, 用 \`agent_send("parent", ...)\` 说明情况; 不要猜测或擅自假设.
- 本段提示词中的所有规则均为默认行为指导; 用户的明确要求优先.
</extended-subagent-system>`

const subagentRules = (name: string, group: string): string =>
  [
    SUBAGENT_RULES_HEADER,
    "",
    `You are subagent "${name}" in feedback group "${group}".`,
    "The parent agent is woken once your whole group reaches a terminal state; use agent_send(\"parent\", ...) to reach it earlier when needed.",
    SUBAGENT_RULES_FOOTER,
  ].join("\n")

// ── Plugin ────────────────────────────────────────────────────────────────

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    /** Optional allowlist (plugin option `mesh_models`) for mesh_models() output. */
    const modelFilter = compileModelFilter(options.mesh_models)

    const agents = new Map<string, MeshAgent>()
    const byName = new Map<string, string>()
    const groups = new Map<string, Map<string, GroupState>>()
    /** meshRoot -> Set of allowed groups ("*" = all) for peer messaging. */
    const peerAllowed = new Map<string, Set<string>>()
    /** sessionID -> initial spawn prompt, for exact re-delivery after a restart. */
    const initialPrompts = new Map<string, string>()
    const timers = new Map<string, TimerState>()
    /** Live status of root (non-tracked) sessions, for agent_list completeness. */
    const rootStatus = new Map<string, MeshAgentStatus>()
    /** Cached parent pointers while walking the real OpenCode session tree. */
    const sessionParents = new Map<string, string | null>()
    /** Set at the start of plugin cleanup; queued storage writes must not run after it. */
    let disposed = false
    /**
     * Instance identity for cross-instance coordination. Every (re)load of the
     * plugin creates a new generation; leaked generations of the same location
     * keep running, so anything with a side effect needs a shared claim.
     */
    const instanceId = `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`
    const instanceGen = Date.now()
    let isLeader = false
    let leaderLogged = false
    let leaderTimer: ReturnType<typeof setTimeout> | undefined
    const costCache = new Map<string, { at: number; cost: number; tokens?: MeshAgentTokensShape }>()

    type MeshAgentTokensShape = {
      input: number
      output: number
      reasoning: number
      cacheRead: number
      cacheWrite: number
    }

    const log = (message: string) => {
      try {
        console.log(`[opencode-extended-subagent] ${message}`)
      } catch { /* ignore */ }
    }

    const logWarn = (message: string, e?: unknown) => {
      try {
        console.error(`[opencode-extended-subagent] ${message}${e ? `: ${errMsg(e)}` : ""}`)
      } catch { /* ignore */ }
    }

    // ── Location ownership ────────────────────────────────────────────────

    /**
     * One plugin instance is loaded per location (a directory + workspace), yet
     * every instance receives the server-wide session event stream and restores
     * the same global mesh records. Only the instance that hosts a session may
     * drive it: otherwise every other location reacts to the same event (status
     * flips, group-complete notifications, restart re-drives) and duplicates it.
     */
    const locationMatches = (
      observed: { directory?: unknown; workspaceID?: unknown } | null | undefined,
    ): boolean => {
      if (!observed || !ctx.location) return false
      if (typeof observed.directory !== "string" || observed.directory !== ctx.location.directory) return false
      const own = typeof ctx.location.workspaceID === "string" ? ctx.location.workspaceID : null
      const seen = typeof observed.workspaceID === "string" ? observed.workspaceID : null
      return own === seen
    }

    const ownershipCache = new Map<string, { at: number; owned: boolean }>()
    const ownershipInFlight = new Map<string, Promise<boolean>>()

    /**
     * True when this instance hosts the session. Unresolvable lookups are not
     * cached, so a transient failure recovers on the next event. Without a
     * location (bare hosts, tests) every session is considered local.
     */
    const ownsSession = async (sessionID: string): Promise<boolean> => {
      if (!ctx.location) return true
      const cached = ownershipCache.get(sessionID)
      if (cached && Date.now() - cached.at < OWNERSHIP_TTL_MS) return cached.owned
      const inFlight = ownershipInFlight.get(sessionID)
      if (inFlight) return inFlight
      const resolution = (async () => {
        try {
          const info = (await ctx.session.get({ sessionID })) as SessionInfo
          const observed = info?.location
          // Unknown location (older host, bare test context): keep the old
          // behaviour instead of silently disabling the plugin. Not cached.
          if (!observed || typeof observed.directory !== "string") return true
          const owned = locationMatches(observed)
          ownershipCache.set(sessionID, { at: Date.now(), owned })
          return owned
        } catch {
          return false
        } finally {
          ownershipInFlight.delete(sessionID)
        }
      })()
      ownershipInFlight.set(sessionID, resolution)
      return resolution
    }

    /**
     * Cross-instance idempotency for group-complete notifications. The
     * in-memory `notified` flag only covers one plugin instance: reloads and
     * leaked generations of the same location keep their own flags, so a single
     * completion could be delivered many times — and every delivery wakes the
     * parent agent and costs a whole model turn. The claim record lives in
     * shared storage: whoever wrote it last and still sees its own id after a
     * short grace period is the only sender.
     */
    const claimGroupNotification = async (
      parentID: string,
      group: string,
      signature: string,
    ): Promise<boolean> => {
      const key = `${NOTIFY_KEY_PREFIX}${parentID}.${group}`
      try {
        const prev = (await ctx.storage.get(key)) as
          | { id?: string; at?: number; sig?: string; v?: number }
          | undefined
        if (prev) {
          if (prev.v === 3) {
            // This exact completion round is already on record (possibly
            // written by a previous load of this location): stay silent.
            if (prev.sig === signature) return false
          } else {
            // Claim written by an older generation (<= 1.2.1 carried status and
            // updatedAt in the signature, and even the first iteration of the
            // new scheme did not sort members). Those change constantly, so
            // re-computing them would make every historical group look
            // un-announced and wake its parent session for nothing. Adopt the
            // old claim for the current round and switch it to the new scheme.
            await ctx.storage.set(key, { ...prev, v: 3, sig: signature })
            return false
          }
        }
      } catch {
        // Unreadable storage: fall through to the claim below.
      }
      return claimOnce(key, NOTIFY_CLAIM_MS, NOTIFY_CLAIM_WAIT_MS, { sig: signature, v: 3 })
    }
    let persistChain = Promise.resolve()
    const agentKey = (id: string): string => `${AGENT_KEY_PREFIX}${id}`
    const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
    const asStorageJson = <T extends object>(value: T): Parameters<typeof ctx.storage.set>[1] => {
      const record = cloneJson(value) as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (record[key] === undefined) delete record[key]
      }
      return record as Parameters<typeof ctx.storage.set>[1]
    }

    /**
     * Queue one storage write behind earlier writes. The payload is snapshotted
     * now: a write queued before cleanup/dispose must persist the pre-cleanup
     * state, never an emptied in-memory map.
     */
    const queuePersistedWrite = (work: () => Promise<void>): Promise<void> => {
      const run = persistChain
        .then(async () => {
          if (disposed) return
          await work()
        })
        .catch((e) => logWarn("failed to persist mesh registry", e))
      persistChain = run
      return run
    }

    const persistAgentRecord = (entry: MeshAgent): Promise<void> => {
      const record = asStorageJson({ ...entry, initialPrompt: initialPrompts.get(entry.id) })
      return queuePersistedWrite(async () => {
        await ctx.storage.set(agentKey(entry.id), record)
      })
    }

    const removeAgentRecord = (id: string): Promise<void> =>
      queuePersistedWrite(async () => {
        await ctx.storage.remove(agentKey(id))
      })

    const timerKey = (id: string): string => `${TIMER_KEY_PREFIX}${id}`
    const timerFireKey = (id: string): string => `${TIMER_FIRE_KEY_PREFIX}${id}`
    const peerKey = (root: string): string => `${PEER_KEY_PREFIX}${root}`
    const timerRecord = (t: {
      id: string
      sessionID: string
      message: string
      fireAt: number
    }): PersistedTimer => ({ id: t.id, sessionID: t.sessionID, message: t.message, fireAt: t.fireAt })

    const persistTimerRecord = (t: PersistedTimer): Promise<void> =>
      queuePersistedWrite(async () => {
        await ctx.storage.set(timerKey(t.id), asStorageJson(timerRecord(t)))
      })

    const removeTimerRecord = (id: string): Promise<void> =>
      queuePersistedWrite(async () => {
        await ctx.storage.remove(timerKey(id))
      })

    const persistPeer = (root: string, allowed: Set<string> | undefined): Promise<void> =>
      queuePersistedWrite(async () => {
        if (!allowed || allowed.size === 0) {
          await ctx.storage.remove(peerKey(root))
          return
        }
        await ctx.storage.set(peerKey(root), { groups: [...allowed] })
      })

    /**
     * A tiny cross-instance mutex: write a claim, wait, then confirm we are the
     * last writer. Every side effect that N live instances could all attempt
     * (notify, fire a timer, re-drive an agent) goes through one of these,
     * because a plugin reload leaves older generations running and each one
     * would otherwise produce its own copy of the effect.
     */
    const claimOnce = async (
      key: string,
      windowMs: number,
      graceMs: number,
      extra?: Record<string, unknown>,
    ): Promise<boolean> => {
      const id = `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`
      try {
        const prev = (await ctx.storage.get(key)) as { id?: string; at?: number } | undefined
        if (prev && typeof prev.at === "number" && Date.now() - prev.at < windowMs) return false
        await ctx.storage.set(key, { id, at: Date.now(), gen: instanceGen, ...extra })
      } catch {
        // Storage unavailable: staying silent is worse than a rare duplicate.
        return true
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, graceMs)
        const maybeUnref = timer as unknown as { unref?: () => void }
        if (typeof maybeUnref.unref === "function") maybeUnref.unref()
      })
      if (disposed) return false
      try {
        const now = (await ctx.storage.get(key)) as { id?: string } | undefined
        return now?.id === id
      } catch {
        return true
      }
    }

    // ── Leadership (per location, generation-aware) ────────────────────────

    /**
     * Exactly one instance per location drives work that must not be repeated:
     * post-restart reconciliation and the re-delivery of missed notifications.
     * A newer generation (plugin reload) takes over immediately; an older leader
     * that stops heartbeating is replaced after LEADER_STALE_MS. Storage is
     * shared across instances, so it is the coordination point.
     */
    const refreshLeadership = async (): Promise<boolean> => {
      if (disposed) return false
      const locationDir = ctx.location?.directory ?? "?"
      const key = LEADER_KEY_PREFIX + locationDir.replace(/[^a-z0-9]/gi, "_")
      try {
        const raw = (await ctx.storage.get(key)) as { id?: string; gen?: number; at?: number } | undefined
        const cur =
          raw && typeof raw.gen === "number" && typeof raw.at === "number"
            ? (raw as { id: string; gen: number; at: number })
            : undefined
        const claim = { id: instanceId, gen: instanceGen, at: Date.now() }
        if (!cur || cur.id === instanceId) {
          await ctx.storage.set(key, claim)
          isLeader = true
        } else if (Date.now() - cur.at > LEADER_STALE_MS || cur.gen < instanceGen) {
          await ctx.storage.set(key, claim)
          isLeader = true
        } else {
          isLeader = false
        }
      } catch (e) {
        // Without storage we cannot coordinate; assume leadership so a broken
        // storage layer does not deadlock recovery entirely.
        isLeader = true
        logWarn("leadership refresh failed", e)
      }
      if (isLeader && !leaderLogged) {
        leaderLogged = true
        log(`leader for ${locationDir} (${instanceId})`)
      }
      return isLeader
    }

    const armLeadership = () => {
      void refreshLeadership()
      const tick = () => {
        if (disposed) return
        void refreshLeadership()
        leaderTimer = setTimeout(tick, LEADER_HEARTBEAT_MS)
        const maybeUnref = leaderTimer as unknown as { unref?: () => void }
        if (typeof maybeUnref.unref === "function") maybeUnref.unref()
      }
      leaderTimer = setTimeout(tick, LEADER_HEARTBEAT_MS)
      const maybeUnref = leaderTimer as unknown as { unref?: () => void }
      if (typeof maybeUnref.unref === "function") maybeUnref.unref()
    }

    // ── Timer helpers (persisted + re-armed across restarts) ───────────────

    const fireTimer = (id: string) => {
      const state = timers.get(id)
      if (!state) return
      timers.delete(id)
      clearTimeout(state.timer)
      void (async () => {
        // Every live instance armed the same timer from storage; the claim
        // decides which one actually announces it.
        if (!(await claimOnce(timerFireKey(id), TIMER_FIRE_CLAIM_MS, 250))) return
        await removeTimerRecord(id)
        if (disposed) return
        const text = [
          "<mesh-notification>",
          "<type>timer</type>",
          `<timer-id>${id}</timer-id>`,
          `<message>${state.message}</message>`,
          "</mesh-notification>",
        ].join("\n")
        await notifySession(state.sessionID, text)
      })()
    }

    const onTimerWake = (id: string) => {
      const state = timers.get(id)
      if (!state) return
      const remaining = state.fireAt - Date.now()
      if (remaining > 0) {
        // A re-arm chunk elapsed before the deadline; keep waiting silently.
        state.timer = setTimeout(() => onTimerWake(id), Math.min(remaining, MAX_TIMEOUT_MS))
        return
      }
      fireTimer(id)
    }

    const scheduleTimer = (init: PersistedTimer, restored: boolean) => {
      const delay = init.fireAt - Date.now()
      const handle =
        delay <= 0
          ? setTimeout(() => onTimerWake(init.id), 0)
          : setTimeout(() => onTimerWake(init.id), Math.min(delay, MAX_TIMEOUT_MS))
      timers.set(init.id, { ...init, restored, timer: handle })
    }

    // ── Mesh helpers ──────────────────────────────────────────────────────

    const isTerminal = (entry: MeshAgent): boolean =>
      entry.status === "idle" ||
      entry.status === "error" ||
      entry.status === "interrupted" ||
      entry.status === "stopped"

    const resolveAgent = (idOrName: string): MeshAgent | undefined => {
      const sid = byName.get(idOrName) ?? idOrName
      return agents.get(sid)
    }

    /**
     * Adopt a persisted cross-instance record into this instance so tools can
     * message, read, interrupt, or stop it even when another instance spawned
     * it. Live entries always win.
     */
    const resolveLiveAgent = async (idOrName: string): Promise<MeshAgent | undefined> => {
      const live = resolveAgent(idOrName)
      if (live) return live
      const pool = await readMergedMeshPool()
      const stored = pool.find((entry) => entry.id === idOrName || entry.name === idOrName)
      if (!stored) return undefined
      return adoptPersistedAgent(stored)
    }

    const uniqueName = (raw: string): string => {
      const base = slugify(raw)
      if (!byName.has(base)) return base
      let n = 2
      while (byName.has(`${base}-${n}`)) n += 1
      return `${base}-${n}`
    }

    const groupOf = (entry: MeshAgent): GroupState => {
      let gmap = groups.get(entry.parentID)
      if (!gmap) {
        gmap = new Map()
        groups.set(entry.parentID, gmap)
      }
      let g = gmap.get(entry.group)
      if (!g) {
        g = { members: new Set(), notified: false }
        gmap.set(entry.group, g)
      }
      return g
    }


    const isRecord = (value: unknown): value is Record<string, unknown> =>
      Boolean(value) && typeof value === "object" && !Array.isArray(value)

    const asString = (value: unknown): string | undefined =>
      typeof value === "string" && value ? value : undefined

    const isMeshAgentStatus = (value: unknown): value is MeshAgentStatus =>
      value === "starting" ||
      value === "busy" ||
      value === "idle" ||
      value === "retry" ||
      value === "error" ||
      value === "interrupted" ||
      value === "stopped"

    const agentKeySuffix = (key: unknown): string | undefined => {
      if (typeof key !== "string") return undefined
      // Storage backends may return either the plugin-relative key
      // ("mesh.agent.v2.<id>") or the fully namespaced key. Accept both and
      // use the part after the final agent prefix.
      const index = key.lastIndexOf(AGENT_KEY_PREFIX)
      if (index < 0) return undefined
      const suffix = key.slice(index + AGENT_KEY_PREFIX.length)
      return suffix ? suffix : undefined
    }

    const normalizePersistedAgent = (value: unknown): MeshAgent | undefined => {
      if (!isRecord(value)) return undefined
      const id = asString(value.id)
      const name = asString(value.name)
      const parentID = asString(value.parentID)
      const group = asString(value.group)
      const title = asString(value.title)
      const agent = asString(value.agent)
      const model = asString(value.model)
      const initialPrompt = persistedInitialPrompt(value)
      const modelRef = isRecord(value.modelRef)
        ? {
            providerID: asString(value.modelRef.providerID) ?? "",
            id: asString(value.modelRef.id) ?? "",
            ...(typeof value.modelRef.variant === "string" && value.modelRef.variant
              ? { variant: value.modelRef.variant }
              : {}),
          }
        : undefined
      const status = asString(value.status)
      if (
        !id ||
        !name ||
        !parentID ||
        !group ||
        !title ||
        !agent ||
        !model ||
        !modelRef?.providerID ||
        !modelRef.id ||
        !isMeshAgentStatus(status)
      ) {
        return undefined
      }
      const variant = typeof value.variant === "string" && value.variant ? value.variant : undefined
      const error = typeof value.error === "string" && value.error ? value.error : undefined
      const retry = isRecord(value.retry) &&
        (typeof value.retry.attempt === "number" || typeof value.retry.message === "string")
        ? {
            attempt: Number((value.retry as { attempt?: unknown }).attempt ?? 0) || 0,
            message: String((value.retry as { message?: unknown }).message ?? ""),
          }
        : undefined
      return {
        id,
        name,
        group,
        title,
        agent,
        model,
        modelRef,
        variant,
        parentID,
        status,
        error,
        retry,
        turns: Number((value as { turns?: unknown }).turns ?? 0) || 0,
        failures: Number((value as { failures?: unknown }).failures ?? 0) || 0,
        createdAt: Number((value as { createdAt?: unknown }).createdAt ?? 0) || 0,
        updatedAt: Number((value as { updatedAt?: unknown }).updatedAt ?? 0) || Date.now(),
        cost: Number((value as { cost?: unknown }).cost ?? 0) || 0,
        ...(initialPrompt ? { initialPrompt } : {}),
      }
    }

    const persistedInitialPrompt = (value: unknown): string | undefined => {
      if (!isRecord(value)) return undefined
      const prompt = value.initialPrompt
      return typeof prompt === "string" && prompt ? prompt : undefined
    }

    const readPersistedAgents = async (): Promise<MeshAgent[]> => {
      const found = new Map<string, MeshAgent>()
      try {
        let after: string | undefined
        for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
          const result = (await ctx.storage.scan(
            after === undefined
              ? { prefix: AGENT_KEY_PREFIX, limit: MAX_SCAN_LIMIT }
              : { prefix: AGENT_KEY_PREFIX, after, limit: MAX_SCAN_LIMIT },
          )) as { entries?: ReadonlyArray<{ key?: unknown; value?: unknown }>; next?: unknown }
          for (const entry of result.entries ?? []) {
            if (agentKeySuffix(entry?.key) === undefined) continue
            const normalized = normalizePersistedAgent(entry.value)
            if (normalized) found.set(normalized.id, normalized)
          }
          const next = typeof result.next === "string" && result.next ? result.next : undefined
          if (!next) break
          after = next
        }
        if (found.size > 0) return [...found.values()]
      } catch (e) {
        logWarn("failed to scan persisted mesh agents", e)
      }

      // One-time fallback for registries written by the pre-1.2 monolithic key.
      try {
        const raw = (await ctx.storage.get(LEGACY_REGISTRY_KEY)) as { agents?: unknown } | undefined
        const legacy = Array.isArray((raw as { agents?: unknown } | undefined)?.agents)
          ? ((raw as { agents?: unknown[] }).agents as unknown[])
          : []
        for (const item of legacy) {
          const normalized = normalizePersistedAgent(item)
          if (normalized) found.set(normalized.id, normalized)
        }
      } catch (e) {
        logWarn("failed to read legacy mesh registry", e)
      }
      return [...found.values()]
    }

    const readPersistedAgent = async (id: string): Promise<MeshAgent | undefined> => {
      try {
        const record = (await ctx.storage.get(agentKey(id))) as unknown
        return normalizePersistedAgent(record)
      } catch (e) {
        logWarn(`failed to read persisted mesh agent ${id}`, e)
        return undefined
      }
    }

    const rememberSessionParent = (id: string, parent: string | null): void => {
      if (parent) sessionParents.set(id, parent)
      else sessionParents.set(id, null)
    }

    const getSessionParent = async (sessionID: string): Promise<string | null> => {
      if (sessionParents.has(sessionID)) return sessionParents.get(sessionID) ?? null
      try {
        const info = (await ctx.session.get({ sessionID })) as SessionInfo
        const parent = info?.parentID ?? null
        rememberSessionParent(sessionID, parent)
        return parent
      } catch {
        return null
      }
    }

    /**
     * Resolve the true mesh root through the OpenCode session tree, not only
     * through tracked mesh agents. Intermediate native sessions (for example a
     * goal-plugin verification child) no longer split one mesh into fragments.
     */
    const resolveSessionRoot = async (
      sessionID: string,
      pool: Map<string, MeshAgent> = agents,
    ): Promise<string> => {
      let cur = sessionID
      const seen = new Set<string>()
      let guard = 0
      while (guard++ < 64) {
        if (seen.has(cur)) break
        seen.add(cur)
        const entry = pool.get(cur)
        if (entry?.parentID) {
          rememberSessionParent(cur, entry.parentID)
          cur = entry.parentID
          continue
        }
        const parent = await getSessionParent(cur)
        if (!parent) break
        cur = parent
      }
      return cur
    }

    /** Live entries win ties; storage wins when its record is newer. */
    const readMergedMeshPool = async (): Promise<MeshAgent[]> => {
      const persisted = await readPersistedAgents()
      const merged = new Map<string, MeshAgent>()
      for (const entry of persisted) merged.set(entry.id, entry)
      for (const [id, entry] of agents) {
        const stored = merged.get(id)
        if (!stored || entry.updatedAt >= stored.updatedAt) merged.set(id, entry)
      }
      return [...merged.values()]
    }

    const readPeerRecords = async (): Promise<Map<string, Set<string>>> => {
      const found = new Map<string, Set<string>>()
      try {
        let after: string | undefined
        for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
          const result = (await ctx.storage.scan(
            after === undefined
              ? { prefix: PEER_KEY_PREFIX, limit: MAX_SCAN_LIMIT }
              : { prefix: PEER_KEY_PREFIX, after, limit: MAX_SCAN_LIMIT },
          )) as { entries?: ReadonlyArray<{ key?: unknown; value?: unknown }>; next?: unknown }
          for (const entry of result.entries ?? []) {
            const key = typeof entry?.key === "string" ? entry.key : ""
            const index = key.lastIndexOf(PEER_KEY_PREFIX)
            if (index < 0) continue
            const root = key.slice(index + PEER_KEY_PREFIX.length)
            const value = entry?.value as { groups?: unknown } | undefined
            const groups = Array.isArray(value?.groups)
              ? value.groups.filter((group): group is string => typeof group === "string")
              : []
            if (root && groups.length > 0) found.set(root, new Set(groups))
          }
          const next = typeof result.next === "string" && result.next ? result.next : undefined
          if (!next) break
          after = next
        }
      } catch (e) {
        logWarn("failed to scan the peer allowlist", e)
      }
      return found
    }

    const readTimerRecords = async (): Promise<PersistedTimer[]> => {
      const found: PersistedTimer[] = []
      try {
        let after: string | undefined
        for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
          const result = (await ctx.storage.scan(
            after === undefined
              ? { prefix: TIMER_KEY_PREFIX, limit: MAX_SCAN_LIMIT }
              : { prefix: TIMER_KEY_PREFIX, after, limit: MAX_SCAN_LIMIT },
          )) as { entries?: ReadonlyArray<{ key?: unknown; value?: unknown }>; next?: unknown }
          for (const entry of result.entries ?? []) {
            const value = entry?.value as Partial<PersistedTimer> | undefined
            if (!value || typeof value.id !== "string") continue
            if (typeof value.sessionID !== "string" || typeof value.message !== "string") continue
            if (!Number.isFinite(value.fireAt)) continue
            found.push({
              id: value.id,
              sessionID: value.sessionID,
              message: value.message,
              fireAt: Number(value.fireAt),
            })
          }
          const next = typeof result.next === "string" && result.next ? result.next : undefined
          if (!next) break
          after = next
        }
      } catch (e) {
        logWarn("failed to scan persisted timers", e)
      }
      return found
    }

    const mergedPeerAllowed = async (): Promise<Map<string, Set<string>>> => {
      const merged = await readPeerRecords()
      for (const [root, allowed] of peerAllowed) {
        if (allowed.size > 0) merged.set(root, new Set(allowed))
        else merged.delete(root)
      }
      return merged
    }

    const completionSignature = (group: string, members: MeshAgent[]): string =>
      `${group}|${[...members]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((member) => `${member.id}:${member.turns}`)
        .join("|")}`

    const adoptPersistedAgent = (entry: MeshAgent): MeshAgent => {
      agents.set(entry.id, entry)
      const mappedId = byName.get(entry.name)
      if (mappedId === undefined || mappedId === entry.id || !agents.has(mappedId)) {
        byName.set(entry.name, entry.id)
      }
      groupOf(entry).members.add(entry.id)
      rememberSessionParent(entry.id, entry.parentID)
      const prompt = initialPrompts.get(entry.id) ?? entry.initialPrompt
      if (prompt && !isTerminal(entry)) {
        initialPrompts.set(entry.id, prompt)
        entry.initialPrompt = prompt
      } else {
        initialPrompts.delete(entry.id)
        entry.initialPrompt = undefined
      }
      return entry
    }

    const restorePersistedTimer = (t: PersistedTimer): boolean => {
      if (!t?.id || typeof t.sessionID !== "string" || typeof t.message !== "string") return false
      if (!Number.isFinite(t.fireAt)) return false
      if (timers.has(t.id)) return false
      scheduleTimer({ id: String(t.id), sessionID: t.sessionID, message: t.message, fireAt: t.fireAt }, true)
      return true
    }

    /** One-time upgrade from the pre-1.2 monolithic storage key. Idempotent. */
    const migrateLegacyRegistry = async (): Promise<boolean> => {
      if (disposed) return false
      let raw: {
        agents?: unknown
        peerAllowed?: unknown
        initialPrompts?: unknown
        groupNotified?: unknown
        timers?: unknown
      } | undefined
      try {
        raw = (await ctx.storage.get(LEGACY_REGISTRY_KEY)) as typeof raw
      } catch (e) {
        logWarn("failed to read legacy mesh registry", e)
        return false
      }
      if (!raw) return false
      const legacyAgents = Array.isArray(raw.agents) ? raw.agents : []
      const legacyPrompts = Array.isArray(raw.initialPrompts) ? raw.initialPrompts : []
      const hasMeta =
        Array.isArray(raw.peerAllowed) || Array.isArray(raw.groupNotified) || Array.isArray(raw.timers)
      if (legacyAgents.length === 0 && legacyPrompts.length === 0 && !hasMeta) return false
      if (disposed) return false

      const promptById = new Map<string, string>()
      for (const item of legacyPrompts) {
        if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string" && item[1]) {
          promptById.set(item[0], item[1])
        }
      }
      for (const item of legacyAgents) {
        const entry = normalizePersistedAgent(item)
        if (!entry) continue
        entry.initialPrompt = promptById.get(entry.id) ?? entry.initialPrompt
        adoptPersistedAgent(entry)
      }
      // Agents from the v1 blob are now in per-agent keys; the remaining
      // metadata (peer allowlist, timers, group-notified) is migrated below,
      // once the `agents`/`groups` patch is in place.
      try {
        await Promise.all(
          [...agents.values()].map((entry) => ctx.storage.set(agentKey(entry.id), asStorageJson(entry))),
        )
      } catch (e) {
        logWarn("failed to migrate legacy mesh agents", e)
        return false
      }
      if (agents.size > 0) log(`migrated ${agents.size} mesh agent(s) to per-agent storage`)
      return true
    }

    /**
     * Move legacy metadata (either the v1 blob or the <= 1.2.1 `mesh.meta.v2`
     * blob) into one storage key per entity, then drop the blobs. The blobs
     * were shared by every instance of the location: one instance that did not
     * know a group could wipe its `notified` flag, one that did not know a
     * timer could wipe the timer, and every write raced every other write.
     * Runs after the agent registry is adopted, because the group-notified
     * seeds are keyed by the completion signature of the restored members.
     */
    /**
     * Claims written before the round-based signature are keyed by a signature
     * that is impossible to recompute (it carried `updatedAt`). Rather than
     * guess, freeze the *current* state of every finished group as "already
     * announced": adopting lazily at check time would swallow the next real
     * completion of that group. Groups with a member that is not terminal are
     * not frozen (their next completion must still fire), and neither are
     * groups whose members are gone.
     */
    const adoptLegacyClaims = async (): Promise<void> => {
      if (disposed) return
      let after: string | undefined
      let adopted = 0
      let dropped = 0
      try {
        for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
          const result = (await ctx.storage.scan(
            after === undefined
              ? { prefix: NOTIFY_KEY_PREFIX, limit: MAX_SCAN_LIMIT }
              : { prefix: NOTIFY_KEY_PREFIX, after, limit: MAX_SCAN_LIMIT },
          )) as { entries?: ReadonlyArray<{ key?: unknown; value?: unknown }>; next?: unknown }
          for (const entry of result.entries ?? []) {
            const fullKey = typeof entry?.key === "string" ? entry.key : ""
            const value = entry?.value as { sig?: unknown; v?: unknown } | undefined
            if (!fullKey || value?.v === 3) continue
            const index = fullKey.lastIndexOf(NOTIFY_KEY_PREFIX)
            if (index < 0) continue
            const rest = fullKey.slice(index + NOTIFY_KEY_PREFIX.length)
            const dot = rest.indexOf(".")
            if (dot <= 0 || dot === rest.length - 1) continue
            const parentID = rest.slice(0, dot)
            const group = rest.slice(dot + 1)
            const g = groups.get(parentID)?.get(group)
            const members = g
              ? [...g.members].map((id) => agents.get(id)).filter((m): m is MeshAgent => Boolean(m))
              : []
            if (members.length === 0 || !members.every(isTerminal)) {
              // Unknown or still running: drop the stale claim so the next
              // completion of this group is announced normally.
              await ctx.storage.remove(fullKey)
              dropped += 1
              continue
            }
            await ctx.storage.set(fullKey, {
              id: "legacy",
              at: 0,
              gen: instanceGen,
              sig: completionSignature(group, members),
              v: 3,
            })
            adopted += 1
          }
          const next = typeof result.next === "string" && result.next ? result.next : undefined
          if (!next) break
          after = next
        }
      } catch (e) {
        logWarn("failed to adopt legacy notification claims", e)
      }
      if (adopted > 0 || dropped > 0) log(`notification claims: ${adopted} adopted, ${dropped} dropped`)
    }

    const migrateLegacyStorage = async (): Promise<void> => {
      if (disposed) return
      const blobs: Array<{ key: string; raw: Record<string, unknown> }> = []
      for (const key of [LEGACY_REGISTRY_KEY, LEGACY_META_KEY]) {
        try {
          const raw = (await ctx.storage.get(key)) as Record<string, unknown> | undefined
          if (raw && typeof raw === "object") blobs.push({ key, raw })
        } catch (e) {
          logWarn(`failed to read legacy storage ${key}`, e)
        }
      }
      if (blobs.length === 0) return

      const peerRecords = await readPeerRecords()
      const timerRecords = new Map((await readTimerRecords()).map((t) => [t.id, t]))
      let timersMigrated = 0
      let peersMigrated = 0
      let groupsMigrated = 0

      for (const { raw } of blobs) {
        if (Array.isArray(raw.peerAllowed)) {
          for (const item of raw.peerAllowed) {
            if (!Array.isArray(item) || typeof item[0] !== "string" || !Array.isArray(item[1])) continue
            const root = item[0]
            if (peerRecords.has(root)) continue
            const groups = item[1].filter((group): group is string => typeof group === "string")
            if (groups.length === 0) continue
            peerRecords.set(root, new Set(groups))
            peerAllowed.set(root, new Set(groups))
            await persistPeer(root, new Set(groups))
            peersMigrated += 1
          }
        }
        if (Array.isArray(raw.timers)) {
          for (const item of raw.timers) {
            const timer = item as PersistedTimer
            if (!timer || typeof timer.id !== "string" || timerRecords.has(timer.id)) continue
            if (typeof timer.sessionID !== "string" || typeof timer.message !== "string") continue
            if (!Number.isFinite(timer.fireAt)) continue
            timerRecords.set(timer.id, timer)
            await persistTimerRecord(timerRecord(timer))
            if (restorePersistedTimer(timer)) timersMigrated += 1
          }
        }
        if (Array.isArray(raw.groupNotified)) {
          for (const item of raw.groupNotified) {
            if (!Array.isArray(item) || typeof item[0] !== "string" || !Array.isArray(item[1])) continue
            const parentID = item[0]
            const gmap = groups.get(parentID)
            if (!gmap) continue
            for (const state of item[1]) {
              if (!Array.isArray(state) || typeof state[0] !== "string") continue
              const group = state[0]
              const wasNotified = state[1] === true
              const g = gmap.get(group)
              if (!g) continue
              if (wasNotified) {
                // Seed the per-group claim with the current completion
                // signature so the upgrade does not re-announce old groups and
                // wake their parent sessions for nothing.
                const members = [...g.members]
                  .map((id) => agents.get(id))
                  .filter((m): m is MeshAgent => Boolean(m))
                if (members.length > 0) {
                  const key = `${NOTIFY_KEY_PREFIX}${parentID}.${group}`
                  try {
                    const prev = (await ctx.storage.get(key)) as { sig?: string } | undefined
                    if (!prev?.sig) {
                      await ctx.storage.set(key, {
                        id: "legacy",
                        at: 0,
                        sig: completionSignature(group, members),
                      })
                      groupsMigrated += 1
                    }
                  } catch (e) {
                    logWarn(`failed to seed group notification state for ${group}`, e)
                  }
                }
              }
              g.notified = wasNotified
            }
          }
        }
      }

      for (const { key } of blobs) {
        try {
          await ctx.storage.remove(key)
        } catch (e) {
          logWarn(`failed to remove legacy storage ${key}`, e)
        }
      }
      if (peersMigrated + timersMigrated + groupsMigrated > 0) {
        log(
          `migrated legacy storage: ${peersMigrated} peer allowlist(s), ${timersMigrated} timer(s), ${groupsMigrated} group state(s)`,
        )
      }
    }

    const restoreRegistry = async () => {
      try {
        const migrated = await migrateLegacyRegistry()
        if (disposed) return
        const pool = await readMergedMeshPool()
        if (disposed) return
        for (const entry of pool) adoptPersistedAgent(entry)
        await migrateLegacyStorage()
        if (disposed) return
        await adoptLegacyClaims()
        if (disposed) return

        for (const [root, allowed] of await readPeerRecords()) peerAllowed.set(root, allowed)

        let restoredTimers = 0
        for (const timer of await readTimerRecords()) {
          if (restorePersistedTimer(timer)) restoredTimers += 1
        }
        if (agents.size > 0) log(`restored ${agents.size} mesh agent(s) from storage`)
        if (restoredTimers > 0) log(`restored ${restoredTimers} timer(s) from storage`)
        if (migrated) log("legacy mesh registry migrated")
        // Drop retained first prompts for agents that are already terminal.
        // Restart reconciliation never re-drives them, so keeping the prompt
        // would only grow per-agent storage.
        await Promise.all(
          [...agents.values()]
            .filter((entry) => isTerminal(entry) && entry.initialPrompt)
            .map((entry) => {
              entry.initialPrompt = undefined
              return persistAgentRecord(entry)
            }),
        )
      } catch (e) {
        logWarn("failed to restore mesh registry", e)
      }
    }

    await restoreRegistry()
    armLeadership()

    const reactivateGroup = (entry: MeshAgent) => {
      const g = groups.get(entry.parentID)?.get(entry.group)
      // In-memory only. The durable "already announced" record lives in the
      // per-group claim key and is keyed by completion round (`turns`), so a
      // reload can neither lose an announcement nor repeat one.
      if (g) g.notified = false
      // Persist the turns increment made by sendToSubagent.
      void persistAgentRecord(entry)
    }

    const emitMeshUpdated = async (
      sessionID: string,
      reason: string,
      pool: Map<string, MeshAgent> = agents,
    ): Promise<void> => {
      try {
        const root = await resolveSessionRoot(sessionID, pool)
        await rpcEvents?.emit("updated", { root, reason })
      } catch (e) {
        logWarn("rpc emit failed", e)
      }
    }

    const notifySession = async (sessionID: string, text: string) => {
      try {
        // Default (steering) delivery on purpose: opencode only promotes a
        // `delivery: "queue"` inbox item when a turn ends normally, and an
        // interrupt resumes steering input only — queued items stay parked
        // forever. Steering input is delivered at the next step boundary, which
        // is what "tell the agent this now" actually needs.
        await ctx.session.synthetic({ sessionID, text })
      } catch (e) {
        logWarn(`failed to deliver notification to ${sessionID}`, e)
      }
    }

    const checkGroup = async (entry: MeshAgent) => {
      if (disposed) return
      const g = groups.get(entry.parentID)?.get(entry.group)
      if (!g || g.notified) return
      const members = [...g.members]
        .map((id) => agents.get(id))
        .filter((m): m is MeshAgent => Boolean(m))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      if (members.length === 0) return
      if (!members.every(isTerminal)) return
      // The parent session has its own plugin instance: only that one notifies.
      if (!(await ownsSession(entry.parentID))) return
      // Identity of *this completion round*: one send per member starts a new
      // round, so `turns` changes exactly when a re-run happens and stays put
      // for incidental transitions (idle -> stopped, repeated idle events,
      // restarts). It must not include `updatedAt`/`status` churn: N live
      // instances would then compute N different signatures for the one
      // completion and every one of them would win its own claim.
      const signature = completionSignature(entry.group, members)
      if (!(await claimGroupNotification(entry.parentID, entry.group, signature))) {
        // Either this exact completion was already announced (our claim key
        // still carries the same signature) or another instance is announcing
        // it right now. Either way this instance must not try again later.
        g.notified = true
        return
      }
      g.notified = true
      if (disposed) return
      const lines = members.map(
        (m) => `- ${m.name} (${m.id}): ${m.status}${m.error ? ` — ${trunc(m.error, 300)}` : ""}`,
      )
      const text = [
        "<mesh-notification>",
        "<type>group-complete</type>",
        `<group>${entry.group}</group>`,
        `<summary>All ${members.length} subagents in group "${entry.group}" have finished.</summary>`,
        "<agents>",
        ...lines,
        "</agents>",
        "<retrieval>Use agent_read with each agent's name to inspect its result, agent_send to follow up, or agent_stop to retire it.</retrieval>",
        "</mesh-notification>",
      ].join("\n")
      await notifySession(entry.parentID, text)
      void emitMeshUpdated(entry.id, `group-complete:${entry.group}`)
    }

    const updateAgentStatus = (entry: MeshAgent, status: MeshAgentStatus, error?: string) => {
      entry.status = status
      entry.updatedAt = Date.now()
      if (error !== undefined) entry.error = error
      if (status === "busy") {
        entry.error = undefined
        entry.retry = undefined
      }
      if (isTerminal(entry)) {
        initialPrompts.delete(entry.id)
        entry.initialPrompt = undefined
      }
    }

    const setAgentStatus = async (entry: MeshAgent, status: MeshAgentStatus, error?: string) => {
      updateAgentStatus(entry, status, error)
      costCache.delete(entry.id)
      await persistAgentRecord(entry)
    }

    const removeAgent = async (id: string, reason: string) => {
      const entry = agents.get(id)
      if (!entry) return
      const parentID = entry.parentID
      const g = groups.get(parentID)?.get(entry.group)
      if (g) {
        g.members.delete(id)
        if (g.members.size === 0) groups.get(parentID)?.delete(entry.group)
        else if (!g.notified) {
          const survivor = [...g.members].map((sid) => agents.get(sid)).find((m): m is MeshAgent => Boolean(m))
          if (survivor) void checkGroup(survivor)
        }
      }
      agents.delete(id)
      byName.delete(entry.name)
      initialPrompts.delete(id)
      await removeAgentRecord(id)
      void emitMeshUpdated(parentID, `${reason}:${entry.name}`)
    }

    /**
     * Post-restart reconciliation. Terminal entries (idle/error/interrupted/
     * stopped) are never touched — a user-interrupted agent stays interrupted.
     * Non-terminal entries are settled against live evidence and either finish
     * (they really completed) or are re-driven (killed by the restart, keep
     * them busy). Runs once in the background; never throws.
     */
    const reconcileMesh = async () => {
      if (disposed) return
      // Only the current leader reconciles: a reload leaves the previous
      // generation running, and if every instance re-drove every unfinished
      // agent the agent would wake up to a pile of identical "server
      // restarted" prompts.
      if (!(await refreshLeadership())) return
      const snapshot = [...agents.values()]
      if (snapshot.length === 0 || disposed) return
      let resumed = 0
      let finished = 0
      /** Token/cost footprint of a session for progress comparison. */
      const footprintOf = async (sessionID: string) => {
        const info = (await ctx.session.get({ sessionID })) as SessionInfo
        const t = info?.tokens
        return {
          tokens: Number(t?.input ?? 0) + Number(t?.output ?? 0) + Number(t?.reasoning ?? 0),
          cost: Number(info?.cost ?? 0) || 0,
        }
      }
      /** Keep the agent busy: re-drive it so it continues from its history. */
      const redrive = async (entry: MeshAgent, text: string) => {
        // Belt and braces under leadership: a leaked generation that still
        // believes it leads must not produce a second prompt for the same
        // agent. The claim is per agent and lasts for the whole recovery window.
        if (!(await claimOnce(`${RECOVER_KEY_PREFIX}${entry.id}`, RECOVER_CLAIM_MS, 200))) {
          log(`skip re-drive of ${entry.name}: another instance owns its recovery`)
          return
        }
        const r = await sendToSubagent(entry, text, "main")
        log(`re-drove ${entry.name} after restart (${r})`)
      }
      const probe = async (entry: MeshAgent) => {
        if (disposed || isTerminal(entry)) return
        if (!(await ownsSession(entry.parentID))) return
        let before
        try {
          before = await footprintOf(entry.id)
        } catch {
          await removeAgent(entry.id, "missing")
          return
        }
        if (entry.turns === 0) {
          // Spawned but never received its first prompt: re-deliver it.
          const original = initialPrompts.get(entry.id) ?? entry.initialPrompt
          if (!original) {
            entry.retry = undefined
            await setAgentStatus(entry, "error", "mesh restarted before the first prompt was delivered and the prompt was not persisted; respawn this subagent")
            await checkGroup(entry)
            return
          }
          await redrive(entry, original)
          resumed += 1
          return
        }
        try {
          // Resolves when the session settles: at once when the tracked run
          // was killed by the restart, or when a surviving run finishes.
          await ctx.session.wait({ sessionID: entry.id })
        } catch {
          if (agents.has(entry.id)) await removeAgent(entry.id, "missing")
          return
        }
        if (disposed) return
        const current = agents.get(entry.id)
        if (!current || isTerminal(current)) return
        let after
        try {
          after = await footprintOf(current.id)
        } catch {
          await removeAgent(current.id, "missing")
          return
        }
        if (after.tokens !== before.tokens || after.cost !== before.cost) {
          // The run survived the restart and finished for real.
          current.retry = undefined
          await setAgentStatus(current, "idle")
          await checkGroup(current)
          finished += 1
          return
        }
        // Killed by the restart with no further progress: keep it busy and
        // let it continue from its intact session history.
        await redrive(
          current,
          `The mesh server restarted while your previous turn was running, so that turn was killed. Your session history is intact. Continue your task from where you left off and report the result as usual. (group "${current.group}")`,
        )
        resumed += 1
      }
      await Promise.all(
        snapshot.map((entry) => probe(entry).catch((e: unknown) => logWarn(`reconcile failed for ${entry.name}`, e))),
      )
      // Re-deliver group-complete notifications missed during downtime.
      // Only for groups that completed recently: a completion from days ago is
      // not a missed notification, it is ancient history, and waking its
      // parent session would cost a whole model turn for nothing. The
      // per-group claim key still suppresses anything already announced.
      const seen = new Set<string>()
      for (const entry of agents.values()) {
        if (disposed) break
        if (!Number.isFinite(entry.updatedAt) || Date.now() - entry.updatedAt > MISSED_NOTIFY_WINDOW_MS) continue
        const key = `${entry.parentID}\n${entry.group}`
        if (seen.has(key)) continue
        seen.add(key)
        await checkGroup(entry)
      }
      if (resumed > 0 || finished > 0) log(`reconciled after restart: ${resumed} resumed, ${finished} finished`)
    }

    const costOf = async (sessionID: string): Promise<{ cost: number; tokens?: MeshAgentTokensShape }> => {
      const cached = costCache.get(sessionID)
      if (cached && Date.now() - cached.at < COST_CACHE_TTL) {
        return { cost: cached.cost, tokens: cached.tokens }
      }
      try {
        const info = (await ctx.session.get({ sessionID })) as SessionInfo
        const cost = Number(info?.cost ?? 0) || 0
        const t = info?.tokens
        const tokens: MeshAgentTokensShape | undefined = t
          ? {
              input: Number(t.input ?? 0) || 0,
              output: Number(t.output ?? 0) || 0,
              reasoning: Number(t.reasoning ?? 0) || 0,
              cacheRead: Number(t.cache?.read ?? 0) || 0,
              cacheWrite: Number(t.cache?.write ?? 0) || 0,
            }
          : undefined
        costCache.set(sessionID, { at: Date.now(), cost, tokens })
        return { cost, tokens }
      } catch {
        return { cost: agents.get(sessionID)?.cost ?? 0 }
      }
    }

    /** Cost of a session plus every tracked descendant, recursively. */
    const recursiveCost = async (
      sessionID: string,
      seen = new Set<string>(),
      pool: Iterable<MeshAgent> = agents.values(),
    ): Promise<number> => {
      if (seen.has(sessionID)) return 0
      seen.add(sessionID)
      let total = (await costOf(sessionID)).cost
      for (const entry of pool) {
        if (entry.parentID === sessionID) total += await recursiveCost(entry.id, seen, pool)
      }
      return total
    }

    const meshInfo = async (
      entry: MeshAgent,
      pool: Iterable<MeshAgent> = agents.values(),
    ): Promise<MeshAgentInfo> => {
      const { cost, tokens } = await costOf(entry.id)
      entry.cost = cost
      return {
        id: entry.id,
        name: entry.name,
        group: entry.group,
        title: entry.title,
        agent: entry.agent,
        model: entry.model,
        variant: entry.variant ?? null,
        status: entry.status,
        error: entry.error ?? null,
        turns: entry.turns,
        cost,
        costRecursive: await recursiveCost(entry.id, new Set<string>(), pool),
        tokens: tokens ?? null,
        parentID: entry.parentID,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }
    }

    // ── Messaging ─────────────────────────────────────────────────────────

    const meshMessage = (from: string, to: string, text: string, group?: string): string =>
      [
        "<mesh-message>",
        `<from>${from}</from>`,
        `<to>${to}</to>`,
        ...(group ? [`<group>${group}</group>`] : []),
        `<text>${text}</text>`,
        "</mesh-message>",
      ].join("\n")

    /** Display label for a caller session: subagent name or "main". */
    const callerLabel = (callerID: string): string => {
      const entry = agents.get(callerID)
      return entry ? entry.name : "main"
    }

    /** Send an instruction to a subagent (from any agent). Delivered as steering input. */
    const sendToSubagent = async (
      entry: MeshAgent,
      text: string,
      fromLabel: string,
    ): Promise<"sent" | "failed"> => {
      const wasBusy = entry.status === "busy" || entry.status === "retry" || entry.status === "starting"
      if (!wasBusy) await setAgentStatus(entry, "busy")
      entry.turns += 1
      reactivateGroup(entry)
      try {
        // Never send `delivery: "queue"`. A queued item is promoted only when a
        // turn finishes normally, so every interrupt (agent_interrupt, a user
        // stop, a time-box kill) parks it permanently: opencode's interrupt
        // resumes steering input and control items, not queued prompts. Steering
        // input is delivered at the target's next step boundary even while it is
        // busy, so it is both safer and faster.
        await ctx.session.prompt({
          sessionID: entry.id,
          text: meshMessage(fromLabel, entry.name, text, entry.group),
        })
        return "sent"
      } catch (e) {
        entry.failures += 1
        await setAgentStatus(entry, "error", errMsg(e))
        await checkGroup(entry)
        return "failed"
      }
    }

    /** Peer messaging gate: both caller and target groups must be allowed. */
    const peerMessagingAllowed = async (caller: MeshAgent, target: MeshAgent): Promise<boolean> => {
      const allowed = (await mergedPeerAllowed()).get(await resolveSessionRoot(caller.id))
      if (!allowed) return false
      if (allowed.has("*")) return true
      return allowed.has(caller.group) && allowed.has(target.group)
    }

    const stopAgent = async (entry: MeshAgent): Promise<string> => {
      if (entry.status === "busy" || entry.status === "starting" || entry.status === "retry") {
        try {
          await ctx.session.interrupt({ sessionID: entry.id, resume: false })
        } catch (e) {
          logWarn(`interrupt failed for ${entry.name}`, e)
        }
      }
      await setAgentStatus(entry, "stopped")
      await checkGroup(entry)
      void emitMeshUpdated(entry.id, `stopped:${entry.name}`)
      return `subagent "${entry.name}" stopped (session kept: ${entry.id})`
    }

    // ── Discovery ─────────────────────────────────────────────────────────

    type ModelEntry = { model: string; variants: string[] }
    type AgentEntry = { agent: string; mode: string; description: string }

    const discoverModels = async (): Promise<{ models: ModelEntry[]; agents: AgentEntry[] }> => {
      const models: ModelEntry[] = []
      const agentEntries: AgentEntry[] = []
      try {
        const result = (await ctx.model.list()) as unknown as {
          data?: Array<{
            id?: string
            providerID?: string
            name?: string
            enabled?: boolean
            variants?: Array<{ id?: string }>
          }>
        }
        for (const m of result?.data ?? []) {
          if (!m?.id || !m?.providerID) continue
          const variants = (m.variants ?? [])
            .map((v) => String(v?.id ?? ""))
            .filter(Boolean)
          models.push({ model: `${m.providerID}/${m.id}`, variants })
        }
      } catch (e) {
        logWarn("model.list failed", e)
      }
      try {
        const result = (await ctx.agent.list()) as unknown as {
          data?: Array<{ id?: string; mode?: string; description?: string; hidden?: boolean }>
        }
        for (const a of result?.data ?? []) {
          if (!a?.id || a.hidden) continue
          if (a.mode === "subagent" || a.mode === "all") {
            agentEntries.push({
              agent: a.id,
              mode: a.mode ?? "",
              description: trunc(a.description, 120),
            })
          }
        }
      } catch (e) {
        logWarn("agent.list failed", e)
      }
      return { models, agents: agentEntries }
    }

    // ── Spawn core ────────────────────────────────────────────────────────

    const spawnOne = async (args: {
      prompt: string
      name: string
      group: string
      model: string
      variant: string
      agent?: string
      callerID: string
    }): Promise<{ ok: true; agent: MeshAgent } | { ok: false; error: string }> => {
      const { prompt, group, model, variant, callerID } = args
      if (!prompt || !prompt.trim()) return { ok: false, error: "'prompt' is required" }
      if (!args.name || !args.name.trim()) return { ok: false, error: "'name' (unique subagent name) is required" }
      if (!group || !group.trim()) return { ok: false, error: "'group' is required" }
      if (!model || !model.trim()) return { ok: false, error: "'model' is required" }
      if (!variant || !variant.trim()) return { ok: false, error: "'variant' is required" }
      if (!VARIANTS.includes(variant as (typeof VARIANTS)[number])) {
        return { ok: false, error: `'variant' must be one of: ${VARIANTS.join(", ")}` }
      }

      const modelRef = parseModelRef(model)
      if (!modelRef) {
        return {
          ok: false,
          error: `'model' must be 'provider/model-id' (e.g. 'anthropic/claude-sonnet-4-5'), got '${model}'`,
        }
      }

      const { models: modelList, agents: agentList } = await discoverModels()
      if (modelList.length > 0) {
        const known = modelList.find((m) => m.model === model)
        if (!known) {
          const visible = modelFilter ? modelList.filter((m) => modelFilter(m.model)) : modelList
          const sampleList = visible.length > 0 ? visible : modelList
          const sample = sampleList.slice(0, 25).map((m) => m.model).join(", ")
          return {
            ok: false,
            error: `model '${model}' not found. Available (first 25): ${sample}${sampleList.length > 25 ? ` …(+${sampleList.length - 25})` : ""}. Use mesh_models() for the full list.`,
          }
        }
        // Models that declare no variants accept the parameter and fall back
        // to the model default (same semantics as the v1 worker plugin).
        if (known.variants.length > 0 && !known.variants.includes(variant)) {
          return {
            ok: false,
            error: `variant '${variant}' is not supported by ${model}. Supported: ${known.variants.join(", ")}`,
          }
        }
      }

      const agent = args.agent?.trim() || DEFAULT_AGENT
      if (agentList.length > 0 && !agentList.some((a) => a.agent === agent)) {
        const subagents = agentList.map((a) => a.agent).join(", ")
        return {
          ok: false,
          error: `agent '${agent}' does not exist or is not subagent-capable. Available subagent agents: ${subagents}`,
        }
      }

      const name = uniqueName(args.name)
      const title = `[${group.trim()}] ${name}`

      let created: SessionInfo
      try {
        // parentID is accepted by the server (POST /api/session schema, verified
        // live on v2.0.22) but missing from older @opencode/plugin typings; the
        // cast only bridges that drift. Parenting keeps mesh subagents out of
        // the TUI/web root-session lists; users reach them from the sidebar.
        const createInput = {
          title,
          agent,
          parentID: callerID,
          model: { ...modelRef, variant },
        } as unknown as Parameters<typeof ctx.session.create>[0]
        created = (await ctx.session.create(createInput)) as SessionInfo
      } catch (e) {
        return { ok: false, error: `failed to create subagent session: ${errMsg(e)}` }
      }
      if (!created?.id) return { ok: false, error: "failed to create subagent session (no id)" }

      const entry: MeshAgent = {
        id: created.id,
        name,
        group: group.trim(),
        title,
        agent,
        model,
        modelRef: { ...modelRef, variant },
        variant,
        parentID: callerID,
        status: "starting",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        turns: 0,
        failures: 0,
        cost: 0,
      }
      agents.set(entry.id, entry)
      byName.set(name, entry.id)
      groupOf(entry).members.add(entry.id)
      rememberSessionParent(entry.id, callerID)
      // Kept for exact re-delivery when a restart lands between spawn and
      // the first prompt (or kills any later turn).
      initialPrompts.set(entry.id, prompt)
      entry.initialPrompt = prompt
      await persistAgentRecord(entry)
      // The sidebar reads the per-agent record above, so announce the agent
      // only after its storage write has completed.
      void emitMeshUpdated(entry.id, `spawn:${name}`)

      const send = await sendToSubagent(entry, prompt, "main")
      if (send === "failed") {
        return {
          ok: false,
          error: `subagent ${name} was created (${entry.id}) but the initial prompt failed: ${entry.error}. Inspect with agent_read; the session is alive.`,
        }
      }

      return { ok: true, agent: entry }
    }

    // ── Event subscription ────────────────────────────────────────────────

    const eventController = new AbortController()

    const decodeEvent = (raw: unknown): MeshEvent | undefined => {
      let ev = raw
      if (typeof ev === "string") {
        try {
          ev = JSON.parse(ev)
        } catch {
          return undefined
        }
      }
      const candidate = ev as MeshEvent
      if (!candidate || typeof candidate.type !== "string" || !candidate.data) return undefined
      return candidate
    }

    const applyStatus = async (sessionID: string, status: MeshAgentStatus, error?: string, retry?: { attempt: number; message: string }) => {
      const entry = agents.get(sessionID)
      if (!entry) {
        rootStatus.set(sessionID, status)
        return
      }
      // No-op guard. Every instance receives every event; without this guard
      // each of them rewrote the same record (new `updatedAt`) on every status
      // event, which made notification signatures unstable and cost a storage
      // write per event per instance.
      const sameError = (entry.error ?? undefined) === (error ?? undefined)
      const sameRetry = JSON.stringify(entry.retry ?? null) === JSON.stringify(retry ?? null)
      if (entry.status === status && sameError && sameRetry) return
      const was = entry.status
      entry.retry = retry
      await setAgentStatus(entry, status, error)
      if (isTerminal(entry)) await checkGroup(entry)
      if (was !== status) void emitMeshUpdated(sessionID, `status:${entry.name}:${status}`)
    }

    void (async () => {
      try {
        for await (const raw of ctx.event.subscribe({ signal: eventController.signal })) {
          const event = decodeEvent(raw)
          if (!event?.data) continue
          const data = event.data
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
          if (!sessionID) continue
          // Events are server-wide while one instance exists per location: the
          // owning location already handles its sessions, so driving them here
          // too would duplicate status flips and notifications.
          if (!(await ownsSession(sessionID))) continue
          switch (event.type) {
            case "session.status": {
              const status = data.status as Record<string, unknown> | undefined
              const st = String(status?.type ?? "")
              if (st === "busy") await applyStatus(sessionID, "busy")
              else if (st === "idle") await applyStatus(sessionID, "idle")
              else if (st === "retry") {
                await applyStatus(sessionID, "retry", undefined, {
                  attempt: Number(status?.attempt ?? 0) || 0,
                  message: trunc(String(status?.message ?? ""), 200),
                })
              }
              break
            }
            case "session.execution.started":
              await applyStatus(sessionID, "busy")
              break
            case "session.execution.succeeded":
              await applyStatus(sessionID, "idle")
              break
            case "session.execution.failed": {
              const err = data.error
              const message =
                typeof err === "string"
                  ? err
                  : String((err as Record<string, unknown> | undefined)?.message ?? "") || "execution failed"
              await applyStatus(sessionID, "error", message)
              break
            }
            case "session.execution.interrupted":
              await applyStatus(sessionID, "interrupted")
              break
            case "session.idle": {
              const entry = agents.get(sessionID)
              if (entry && !isTerminal(entry)) {
                await setAgentStatus(entry, "idle")
                await checkGroup(entry)
              } else if (!entry) {
                rootStatus.set(sessionID, "idle")
              }
              break
            }
            case "session.deleted":
              ownershipCache.delete(sessionID)
              if (agents.has(sessionID)) await removeAgent(sessionID, "deleted")
              else rootStatus.delete(sessionID)
              break
            default:
              break
          }
        }
      } catch (e) {
        const err = e as Record<string, unknown>
        if (err?.name === "AbortError" || eventController.signal.aborted) return
        logWarn("event subscription failed", e)
      }
    })()

    // Reconcile restored agents against live sessions (background, non-blocking).
    void reconcileMesh().catch((e: unknown) => logWarn("mesh reconcile failed", e))

    // ── RPC ───────────────────────────────────────────────────────────────

    let rpcEvents:
      | { emit: (name: "updated", data: { root: string; reason: string }) => Promise<void> }
      | undefined
    let rpcRegistration: { dispose: () => Promise<void> } | undefined

    try {
      const reg = await ctx.rpc.register(MeshRpc, {
        list: async (input: unknown) => {
          const { sessionID } = (input ?? {}) as { sessionID?: string }
          if (!sessionID) return { root: "", agents: [], totalCost: 0, peerMessaging: [] }
          // Per-agent storage is the cross-instance source of truth; prefer
          // this instance's live entry when it tracks the agent.
          const pool = await readMergedMeshPool()
          const byId = new Map(pool.map((entry) => [entry.id, entry]))
          const root = await resolveSessionRoot(sessionID, byId)
          const roots = await Promise.all(
            pool.map(async (entry) => ({ entry, root: await resolveSessionRoot(entry.id, byId) })),
          )
          const list: MeshAgentInfo[] = []
          for (const { entry, root: entryRoot } of roots) {
            if (entryRoot !== root) continue
            list.push(await meshInfo(entry, pool))
          }
          list.sort((x, y) => y.createdAt - x.createdAt)
          const allowed = (await mergedPeerAllowed()).get(root) ?? new Set<string>()
          return {
            root,
            agents: list,
            totalCost: list.reduce((sum, a) => sum + a.cost, 0),
            peerMessaging: [...allowed],
          }
        },
        stop: async (input: unknown) => {
          const { sessionID } = (input ?? {}) as { sessionID?: string }
          let entry = sessionID ? agents.get(sessionID) : undefined
          // Not tracked by this instance: adopt the persisted record so the
          // interrupt/status update is shared by every instance's view.
          if (!entry) {
            if (!sessionID) return { stopped: false, message: "unknown subagent session: (none)" }
            const persisted = await readPersistedAgent(sessionID)
            if (!persisted) return { stopped: false, message: `unknown subagent session: ${sessionID}` }
            adoptPersistedAgent(persisted)
            entry = agents.get(sessionID)
            if (!entry) return { stopped: false, message: `unknown subagent session: ${sessionID}` }
          }
          return { stopped: true, message: await stopAgent(entry) }
        },
      })
      rpcRegistration = reg as { dispose: () => Promise<void> }
      rpcEvents = (reg as unknown as {
        events: { emit: (name: "updated", data: { root: string; reason: string }) => Promise<void> }
      }).events
    } catch (e) {
      logWarn("rpc registration failed (sidebar UI will not work)", e)
    }

    // ── Tool registration ─────────────────────────────────────────────────

    type ToolContext = { sessionID: string; agent: string; messageID: string }

    const objSchema = (
      properties: Record<string, unknown>,
      required: string[],
    ): Record<string, unknown> => ({
      type: "object",
      properties,
      required,
      additionalProperties: false,
    })

    const registrations: Array<{ dispose: () => Promise<void> }> = []
    const toolDefs: Array<{
      name: string
      description: string
      input: Record<string, unknown>
      execute: (input: any, context: ToolContext) => Promise<string>
    }> = []

    const addTool = (def: {
      name: string
      description: string
      input: Record<string, unknown>
      execute: (input: any, context: ToolContext) => Promise<string>
    }) => {
      toolDefs.push(def)
    }

    // spawn ──────────────────────────────────────────────────────────────────

    await addTool({
      name: "spawn",
      description:
        `Spawn a subagent and give it an initial instruction. NON-BLOCKING: returns immediately.\n` +
        `'name' is the unique semantic name you choose (e.g. 'auth-refactor') — the id used by every mesh tool.\n` +
        `'model' is REQUIRED, format 'provider/model-id' (e.g. 'anthropic/claude-sonnet-4-5'); 'variant' is REQUIRED (low/medium/high/xhigh/max, must be supported by the model).\n` +
        `'group' is REQUIRED: when ALL subagents of a group finish, you are woken once with the completion list.\n` +
        `'agent' optionally selects the OpenCode agent the subagent runs as (default '${DEFAULT_AGENT}'; subagent-capable only).\n` +
        `Unlike the native subagent tool, this spawn records the group, model and variant you choose.\n` +
        `Interact via agent_read / agent_send / agent_interrupt / agent_stop; the sidebar shows live status.`,
      input: objSchema(
        {
          prompt: { type: "string", description: "Initial instruction for the subagent" },
          name: {
            type: "string",
            description: "Unique semantic name for this subagent (e.g. 'auth-refactor'); the id used by all mesh tools",
          },
          model: {
            type: "string",
            description: "REQUIRED model, format 'provider/model-id' (e.g. 'anthropic/claude-sonnet-4-5'). Use mesh_models() to discover.",
          },
          variant: { type: "string", description: `REQUIRED reasoning variant: ${VARIANTS.join(" | ")}` },
          group: {
            type: "string",
            description: "REQUIRED feedback group id: all members must finish before you are woken once",
          },
          agent: { type: "string", description: `OpenCode agent id for the subagent (default '${DEFAULT_AGENT}')` },
        },
        ["prompt", "name", "model", "variant", "group"],
      ),
      async execute(args, context) {
        const result = await spawnOne({ ...args, callerID: context.sessionID })
        if (!result.ok) return `failed: ${result.error}`
        const entry = result.agent
        return (
          `subagent started: ${entry.name} (session: ${entry.id}, agent=${entry.agent}, model=${entry.model}, variant=${entry.variant}, group=${entry.group}).\n` +
          `You will be notified once the whole group reaches a terminal state. Inspect with agent_read, follow up with agent_send.`
        )
      },
    })

    // swarm ──────────────────────────────────────────────────────────────────

    await addTool({
      name: "swarm",
      description:
        `Spawn a whole group of subagents at once (NON-BLOCKING).\n` +
        `Every entry of \`items\` replaces \`${FILL_TOKEN}\` in \`prompt\`, producing one subagent per item, all sharing one feedback group.\n` +
        `'name' is the base name; subagents are named name-1..N. 'model', 'variant' and 'group' are REQUIRED (same rules as spawn).\n` +
        `You are woken once when the entire group finishes; use broadcast or agent_send to talk to them.`,
      input: objSchema(
        {
          prompt: {
            type: "string",
            description: `Instruction template; every occurrence of ${FILL_TOKEN} is replaced by one item`,
          },
          items: {
            type: "array",
            items: { type: "string" },
            description: `One entry per subagent; each replaces ${FILL_TOKEN} in the prompt`,
          },
          name: { type: "string", description: "Base name; subagents get name-1..N" },
          model: { type: "string", description: "REQUIRED model 'provider/model-id'" },
          variant: { type: "string", description: `REQUIRED reasoning variant: ${VARIANTS.join(" | ")}` },
          group: { type: "string", description: "REQUIRED feedback group id shared by the whole swarm" },
          agent: { type: "string", description: `OpenCode agent id (default '${DEFAULT_AGENT}')` },
        },
        ["prompt", "items", "name", "model", "variant", "group"],
      ),
      async execute(args, context) {
        const items = Array.isArray(args?.items) ? args.items.map((i: unknown) => String(i ?? "")) : []
        if (items.length === 0) return "failed: 'items' must be a non-empty array"
        if (items.length > 50) return `failed: 'items' has ${items.length} entries; the maximum is 50`

        const results: string[] = []
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          const prompt = args.prompt.includes(FILL_TOKEN)
            ? args.prompt.split(FILL_TOKEN).join(item)
            : `${args.prompt}\n\n${item}`
          const result = await spawnOne({
            prompt,
            name: `${args.name}-${i + 1}`,
            group: args.group,
            model: args.model,
            variant: args.variant,
            agent: args.agent,
            callerID: context.sessionID,
          })
          if (!result.ok) {
            results.push(`item ${i + 1} (${trunc(item, 60)}): failed: ${result.error}`)
            continue
          }
          results.push(`item ${i + 1}: ${result.agent.name}`)
        }
        const ok = results.filter((r) => !r.includes("failed:")).length
        const header =
          `swarm: ${ok}/${items.length} subagents spawned into group "${args.group}" (${args.model}, variant ${args.variant}).\n` +
          `You will be woken once when the whole group finishes.`
        return `${header}\n${results.map((r) => `- ${r}`).join("\n")}`
      },
    })

    // broadcast ──────────────────────────────────────────────────────────────

    await addTool({
      name: "broadcast",
      description:
        `Send a message to every subagent of a feedback group at once.\n` +
        `Each member receives it as steering input at its next step boundary, busy or idle.\n` +
        `This re-activates the group: a new completion notification fires once all members finish again.\n` +
        `When called from a subagent, peer-messaging consent applies (see allow_peer_messaging).`,
      input: objSchema(
        {
          group: { type: "string", description: "Feedback group id whose members receive the message" },
          text: { type: "string", description: "Message to deliver to every member of the group" },
        },
        ["group", "text"],
      ),
      async execute(args, context) {
        const group = String(args?.group ?? "").trim()
        const text = String(args?.text ?? "")
        if (!group) return "failed: 'group' is required"
        if (!text.trim()) return "failed: 'text' is required"

        const caller = agents.get(context.sessionID)
        const fromLabel = callerLabel(context.sessionID)
        const pool = await readMergedMeshPool()
        const poolById = new Map(pool.map((candidate) => [candidate.id, candidate]))
        const callerRoot = await resolveSessionRoot(context.sessionID, poolById)
        const members: MeshAgent[] = []
        for (const candidate of pool) {
          if (candidate.group !== group) continue
          if ((await resolveSessionRoot(candidate.id, poolById)) !== callerRoot) continue
          if (caller && candidate.parentID !== caller.parentID && candidate.parentID !== caller.id) continue
          members.push(adoptPersistedAgent(candidate))
        }
        if (members.length === 0) {
          const known = [...new Set(pool.map((a) => a.group))]
          return `failed: no live subagents in group "${group}". Live groups: ${known.join(", ") || "(none)"}`
        }
        if (caller) {
          const allowed = (await mergedPeerAllowed()).get(callerRoot)
          const ok = allowed?.has("*") === true || allowed?.has(group) === true
          if (!ok) {
            return (
              `failed: peer messaging is not enabled for group "${group}"${allowed ? ` (enabled: ${[...allowed].join(", ")})` : ""}. ` +
              `Ask the main agent to call allow_peer_messaging after the user consents.`
            )
          }
        }

        const lines: string[] = []
        for (const member of members) {
          const r = await sendToSubagent(member, text, fromLabel)
          lines.push(`- ${member.name}: ${r}`)
        }
        return `broadcast to group "${group}" (${members.length} members):\n${lines.join("\n")}`
      },
    })

    // agent_list ─────────────────────────────────────────────────────────────

    await addTool({
      name: "agent_list",
      description:
        `List every agent in your mesh with live status: the root/main agent plus every subagent (busy / retry / idle / error / interrupted / stopped).\n` +
        `Also lists your active timers and the groups in which peer messaging is enabled.\n` +
        `NEVER poll this to check completion: group completion and timers wake you automatically.`,
      input: objSchema({}, []),
      async execute(_args, context) {
        const pool = await readMergedMeshPool()
        const poolById = new Map(pool.map((entry) => [entry.id, entry]))
        const root = await resolveSessionRoot(context.sessionID, poolById)
        const list: string[] = []
        const rootSt = rootStatus.get(root) ?? "idle"
        list.push(`- main (root: ${root}): ${rootSt}`)
        const roots = await Promise.all(
          pool.map(async (entry) => ({ entry, root: await resolveSessionRoot(entry.id, poolById) })),
        )
        const entries = roots
          .filter(({ root: entryRoot }) => entryRoot === root)
          .map(({ entry }) => entry)
          .sort((x, y) => y.createdAt - x.createdAt)
        let totalCost = 0
        for (const entry of entries) {
          const info = await meshInfo(entry, pool)
          totalCost += info.cost
          list.push(
            `- ${entry.name} (${entry.id}): ${entry.status}${entry.retry ? ` retry#${entry.retry.attempt}` : ""}${entry.error ? ` — ${trunc(entry.error, 200)}` : ""} · ${entry.agent}/${shortModel(entry.model)}${entry.variant ? `#${entry.variant}` : ""} · group ${entry.group} · ${fmtCost(info.cost)}${entry.turns ? ` · ${entry.turns} turns` : ""}`,
          )
        }
        const timerRoots = await Promise.all(
          [...timers.values()].map(async (timer) => ({
            timer,
            root: await resolveSessionRoot(timer.sessionID),
          })),
        )
        const timerList = timerRoots
          .filter(({ root: timerRoot }) => timerRoot === root)
          .map(({ timer: t }) => {
            const remainS = Math.max(0, Math.round((t.fireAt - Date.now()) / 1000))
            return `- ${t.id}: fires ${new Date(t.fireAt).toISOString()} (in ${remainS}s${t.restored ? ", restored after restart" : ""}) — ${trunc(t.message, 80)}`
          })
        const allowed = (await mergedPeerAllowed()).get(root)
        return [
          `mesh of session ${root} (${entries.length + 1} agents, total ${fmtCost(totalCost)}):`,
          ...list,
          ...(timerList.length > 0 ? ["active timers:", ...timerList] : []),
          ...(allowed && allowed.size > 0
            ? [`peer messaging enabled for: ${[...allowed].map((g) => (g === "*" ? "ALL groups" : g)).join(", ")}`]
            : []),
        ].join("\n")
      },
    })

    // agent_read ─────────────────────────────────────────────────────────────

    await addTool({
      name: "agent_read",
      description:
        `Read the recent conversation of any agent in the mesh: text output, every tool call with status/input/output, and errors.\n` +
        `\`target\` is a subagent name or session id; inside a subagent, "parent" / "main" reads the main agent's conversation, "self" reads your own.\n` +
        `Use \`tail\` to control how many messages you see (last N, default ${DEFAULT_TAIL}) and \`limit\` for max chars per part (default ${PART_LIMIT}).`,
      input: objSchema(
        {
          target: { type: "string", description: 'Subagent name/id, "parent"/"main", or "self"' },
          tail: { type: "number", description: `Last N messages (default ${DEFAULT_TAIL})` },
          limit: { type: "number", description: `Max chars per part (default ${PART_LIMIT})` },
        },
        ["target"],
      ),
      async execute(args, context) {
        const target = String(args?.target ?? "").trim()
        const tail = Math.max(1, Number(args?.tail ?? DEFAULT_TAIL) || DEFAULT_TAIL)
        const limit = Math.max(50, Number(args?.limit ?? PART_LIMIT) || PART_LIMIT)
        if (!target) return "failed: 'target' is required"

        let sessionID: string | undefined
        let label = target
        if (target === "self") {
          sessionID = context.sessionID
          label = callerLabel(context.sessionID)
        } else if (target === "parent" || target === "main") {
          const caller = agents.get(context.sessionID)
          if (!caller) return `failed: "parent"/"main" is only usable inside a subagent; this session is the main agent`
          sessionID = caller.parentID
          label = "main"
        } else {
          const entry = await resolveLiveAgent(target)
          if (entry) {
            sessionID = entry.id
            label = entry.name
          } else {
            return `failed: unknown agent "${target}". Use agent_list() to see every agent in the mesh (only mesh members, "parent"/"main" and "self" are readable).`
          }
        }

        let msgs: SessionMessage[]
        try {
          msgs = (await ctx.session.context({ sessionID })) as SessionMessage[]
        } catch (e) {
          return `failed to read context of ${label} (${sessionID}): ${errMsg(e)}`
        }

        const slice = msgs.slice(-tail)
        const lines: string[] = []
        for (const m of slice) {
          const parts: string[] = []
          // v2 message shapes: user/assistant carry a content array; synthetic
          // and some other types carry the text directly at the top level.
          const rawText = (m as { text?: string }).text
          if (typeof rawText === "string" && rawText.trim()) parts.push(trunc(rawText, limit))
          for (const c of m.content ?? []) {
            if (c?.type === "text" && c.text?.trim()) parts.push(trunc(c.text, limit))
            else if (c?.type === "tool" && c.tool) {
              const st = c.state ?? {}
              if (st.status === "completed") parts.push(`[tool ${c.tool}] ok → ${trunc(st.output, limit)}`)
              else if (st.status === "error") parts.push(`[tool ${c.tool}] ERROR: ${trunc(st.error, limit)}`)
              else if (st.status === "running") parts.push(`[tool ${c.tool}] running ${trunc(st.title ?? st.input, 120)}`)
              else parts.push(`[tool ${c.tool}] ${st.status ?? "pending"}`)
            } else if (c?.type === "reasoning" && c.text?.trim()) {
              parts.push(`(thinking) ${trunc(c.text, Math.floor(limit / 3))}`)
            }
          }
          if (parts.length === 0) continue
          lines.push(`[${m.type ?? "?"}] ${parts.join("\n")}`)
          if (m.type === "assistant" && m.error) lines.push(`[error] ${errMsg(m.error)}`)
        }

        const entry = agents.get(sessionID)
        const header = [
          `agent ${label} (${sessionID})`,
          entry ? `status: ${entry.status}${entry.error ? ` — ${trunc(entry.error, 200)}` : ""} · group ${entry.group} · ${entry.turns} turns` : "",
          `messages: ${msgs.length} (showing last ${slice.length})`,
        ]
          .filter(Boolean)
          .join(" · ")
        return `${header}\n${lines.length > 0 ? lines.join("\n") : "(no text content)"}`
      },
    })

    // agent_send ─────────────────────────────────────────────────────────────

    await addTool({
      name: "agent_send",
      description:
        `Send a message to any agent in the mesh.\n` +
        `- Main agent → subagent: instruction delivered to the subagent session (steering input: it is read at the agent's next step boundary, even mid-turn).\n` +
        `- Subagent → "parent": proactive report to the main agent; it is woken with your message.\n` +
        `- Subagent → subagent: peer messaging, only allowed after the main agent enabled it with allow_peer_messaging (which requires the user's explicit consent). Rejected otherwise.\n` +
        `\`target\` is a subagent name or session id, or "parent"/"main" from inside a subagent.`,
      input: objSchema(
        {
          target: { type: "string", description: 'Subagent name/id, or "parent"/"main" from inside a subagent' },
          text: { type: "string", description: "Message to deliver" },
        },
        ["target", "text"],
      ),
      async execute(args, context) {
        const target = String(args?.target ?? "").trim()
        const text = String(args?.text ?? "")
        if (!target) return "failed: 'target' is required"
        if (!text.trim()) return "failed: 'text' is required"

        const caller = agents.get(context.sessionID)
        const fromLabel = callerLabel(context.sessionID)

        // → parent / main
        if (target === "parent" || target === "main") {
          if (!caller) return `failed: "parent"/"main" is only usable inside a subagent; this session is the main agent`
          const payload = meshMessage(fromLabel, "main", text, caller.group)
          await notifySession(caller.parentID, payload)
          return `sent to the main agent (steering input: it is read at its next step boundary). Your message:\n${payload}`
        }

        // → self
        if (target === "self" || target === context.sessionID) {
          return "failed: cannot send a message to yourself"
        }

        const entry = await resolveLiveAgent(target)
        if (!entry) {
          return `failed: unknown agent "${target}". Use agent_list() to see every agent in the mesh.`
        }
        const callerRoot = caller
          ? await resolveSessionRoot(caller.id)
          : await resolveSessionRoot(context.sessionID)
        const entryRoot = await resolveSessionRoot(entry.id)
        const deliver = async () => {
          const r = await sendToSubagent(entry, text, fromLabel)
          if (r === "failed") return `failed to deliver to ${entry.name}: ${entry.error}`
          return `sent; ${entry.name} sees it at its next step boundary (mid-turn steering)`
        }

        // Main agent → subagent anywhere in the same mesh (also subagent → its own child)
        if (!caller) {
          if (entryRoot !== callerRoot) {
            return `failed: ${entry.name} is not in your mesh; cross-mesh messaging is not supported.`
          }
          return deliver()
        }
        if (entry.parentID === caller.id) return deliver()

        // Subagent → peer (gated)
        if (entry.parentID === caller.parentID || entryRoot === callerRoot) {
          if (!(await peerMessagingAllowed(caller, entry))) {
            const allowed = (await mergedPeerAllowed()).get(callerRoot)
            return (
              `failed: peer messaging is not enabled between your group "${caller.group}" and "${entry.group}" ` +
              `(${allowed ? `enabled: ${[...allowed].join(", ")}` : "nothing enabled"}). ` +
              `The main agent must call allow_peer_messaging (only with the user's explicit consent). ` +
              `Meanwhile, report through agent_send("parent", ...).`
            )
          }
          const payload = meshMessage(fromLabel, entry.name, text, entry.group)
          await notifySession(entry.id, payload)
          return `sent to peer ${entry.name} (steering input: read at its next step boundary).`
        }

        return `failed: ${entry.name} is not in your mesh; cross-mesh messaging is not supported.`
      },
    })

    // agent_interrupt ────────────────────────────────────────────────────────

    await addTool({
      name: "agent_interrupt",
      description:
        `Interrupt a subagent's current turn (e.g. it went off track or hangs). The subagent stays alive with full context; follow up with agent_send to redirect it.`,
      input: objSchema(
        { target: { type: "string", description: "Subagent name or session id" } },
        ["target"],
      ),
      async execute(args) {
        const entry = await resolveLiveAgent(String(args?.target ?? ""))
        if (!entry) return `failed: unknown subagent "${args?.target}"`
        try {
          await ctx.session.interrupt({ sessionID: entry.id, resume: false })
        } catch (e) {
          return `interrupt failed: ${errMsg(e)}`
        }
        await setAgentStatus(entry, "interrupted")
        await checkGroup(entry)
        return `interrupted; ${entry.name} is alive with full context, use agent_send to redirect`
      },
    })

    // agent_stop ─────────────────────────────────────────────────────────────

    await addTool({
      name: "agent_stop",
      description:
        `Force-stop a subagent: interrupts it if running and marks it stopped (terminal state; it stays in the list and its session history is kept).\n` +
        `Its feedback group stops waiting for it. Prefer agent_interrupt when you want to redirect with full context.`,
      input: objSchema(
        { target: { type: "string", description: "Subagent name or session id" } },
        ["target"],
      ),
      async execute(args) {
        const entry = await resolveLiveAgent(String(args?.target ?? ""))
        if (!entry) return `failed: unknown subagent "${args?.target}"`
        return await stopAgent(entry)
      },
    })

    // allow_peer_messaging ───────────────────────────────────────────────────

    await addTool({
      name: "allow_peer_messaging",
      description:
        `Gate for subagent-to-subagent messaging (agent_send / broadcast between subagents).\n` +
        `IMPORTANT: only call with enabled=true after the user EXPLICITLY consented to subagents talking to each other; this tool is the technical enforcement of that consent rule.\n` +
        `Omit 'group' to enable/disable ALL groups ("*"), or pass one group id. The gate is per mesh root.`,
      input: objSchema(
        {
          enabled: { type: "boolean", description: "true enables peer messaging; false disables it" },
          group: { type: "string", description: "Group id to scope the change; omit for all groups" },
        },
        ["enabled"],
      ),
      async execute(args, context) {
        const caller = agents.get(context.sessionID)
        if (caller) {
          return "failed: allow_peer_messaging is reserved for the main agent; subagents cannot open the peer-messaging gate themselves"
        }
        const enabled = args?.enabled === true
        const group = args?.group?.trim()
        const root = await resolveSessionRoot(context.sessionID)
        let allowed = peerAllowed.get(root)
        if (!allowed) {
          allowed = new Set()
          peerAllowed.set(root, allowed)
        }
        if (enabled) {
          allowed.add(group || "*")
        } else if (group) {
          allowed.delete(group)
        } else {
          allowed.clear()
        }
        if (allowed.size === 0) peerAllowed.delete(root)
        await persistPeer(root, peerAllowed.get(root))
        const scope = group || "ALL groups"
        return enabled
          ? `peer messaging ENABLED for ${scope}. Subagents can now use agent_send/broadcast on each other within that scope.`
          : `peer messaging disabled for ${scope}. Subagent→subagent sends are rejected again; subagent→parent is unaffected.`
      },
    })

    // mesh_models ────────────────────────────────────────────────────────────

    await addTool({
      name: "mesh_models",
      description:
        `List the models spawn/swarm accept as 'provider/model-id', plus the subagent-capable agent ids.\n` +
        `Only ids are returned — pass them to spawn/swarm directly. No API calls, no token consumption.\n` +
        `The model list can be limited by the plugin option 'mesh_models' (array of 'provider/model-id', ` +
        `'provider/*', 'provider' or '*'); without it every available model is listed.`,
      input: objSchema({}, []),
      async execute() {
        const { models, agents: agentList } = await discoverModels()
        const listed = modelFilter ? models.filter((m) => modelFilter(m.model)) : models
        return JSON.stringify(
          {
            models: listed.map((m) => m.model),
            agents: agentList.map((a) => a.agent),
            variants: [...VARIANTS],
            ...(modelFilter ? { filtered: true } : {}),
            note:
              `Pass 'model' and 'variant' to spawn/swarm exactly as listed. ` +
              `'agent' selects the OpenCode agent the subagent runs as (default '${DEFAULT_AGENT}').` +
              (modelFilter ? ` The model list is restricted by the plugin option 'mesh_models'.` : ""),
            pluginVersion: PLUGIN_VERSION,
          },
          null,
          2,
        )
      },
    })

    // set_timer ──────────────────────────────────────────────────────────────

    await addTool({
      name: "set_timer",
      description:
        `Set a timer: after \`time\` seconds, wake this session once with \`message\` (delivered as a synthetic notification). Async — returns immediately with a timer id, does not block.\n` +
        `Timers are persisted to storage and re-armed automatically after a server restart.\n` +
        `Default use: mid-run check-ins on a subagent executing a very long task (>1h), when the user explicitly asks for monitoring. The user's explicit request overrides this default.`,
      input: objSchema(
        {
          time: { type: "number", description: "Delay in seconds before this session is woken (must be > 0)" },
          message: { type: "string", description: "Message delivered when the timer fires" },
        },
        ["time", "message"],
      ),
      async execute(args, context) {
        const time = Number(args?.time ?? 0)
        const message = String(args?.message ?? "")
        if (!Number.isFinite(time) || time <= 0) return "failed: 'time' must be a positive number of seconds"
        if (!message.trim()) return "failed: 'message' is required"
        const id = `timer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        const sessionID = context.sessionID
        const fireAt = Date.now() + time * 1000
        // Unique per instance, so two instances setting timers at the same time
        // can never overwrite each other's record.
        const record: PersistedTimer = { id, sessionID, message, fireAt }
        scheduleTimer(record, false)
        await persistTimerRecord(record)
        return `timer ${id} set: this session will be woken in ${time}s with your message (async, no blocking; persisted across server restarts)`
      },
    })

    // ── Batch register all mesh tools ───────────────────────────────────────

    const toolRegistration = await ctx.tool.transform((editor) => {
      for (const def of toolDefs) {
        editor.add({
          name: def.name,
          description: def.description,
          input: def.input,
          options: { codemode: false },
          async execute(input: unknown, context: unknown) {
            const toolCtx = context as ToolContext
            try {
              return { content: await def.execute(input, toolCtx) }
            } catch (e) {
              return { content: `failed: ${errMsg(e)}` }
            }
          },
        })
      }
    })
    registrations.push(toolRegistration as { dispose: () => Promise<void> })

    // ── System prompt injection ───────────────────────────────────────────

    const contextHook = await ctx.session.hook("context", (event) => {
      const entry = agents.get(event.sessionID)
      const text = entry ? subagentRules(entry.name, entry.group) : MAIN_RULES
      if (event.system.some((p) => p.type === "text" && p.text.includes("<extended-subagent-system>"))) return
      event.system.push({ type: "text", text })
    })

    // ── Cleanup ───────────────────────────────────────────────────────────

    log(`v${PLUGIN_VERSION} loaded for ${ctx.location.directory}`)

    return () => {
      // Prevent queued storage writes and background reconciliation from
      // running after this instance has been torn down.
      disposed = true
      if (leaderTimer !== undefined) clearTimeout(leaderTimer)
      for (const t of timers.values()) clearTimeout(t.timer)
      timers.clear()
      for (const registration of registrations) void registration.dispose().catch(() => {})
      void contextHook.dispose().catch(() => {})
      void rpcRegistration?.dispose().catch(() => {})
      eventController.abort()
      agents.clear()
      byName.clear()
      groups.clear()
      peerAllowed.clear()
      rootStatus.clear()
      costCache.clear()
      initialPrompts.clear()
      sessionParents.clear()
    }
  },
} satisfies PluginNS.Plugin
