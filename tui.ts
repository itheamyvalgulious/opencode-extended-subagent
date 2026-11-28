// SPDX-FileCopyrightText: 2026 ItheaValgulious
// SPDX-License-Identifier: GPL-3.0-only

/**
 * opencode-extended-subagent — TUI plugin
 *
 * Sidebar view of the agent mesh managed by the server plugin (index.ts):
 *  - live subagent list with status glyphs (busy/idle/error/interrupted/stopped)
 *  - recursive per-agent cost and mesh total (computed on the server via RPC)
 *  - click a row to open that subagent's session
 *  - click [x] on a row to force-stop that subagent (RPC stop)
 *
 * Data comes from the MeshRpc RPC surface; updates arrive through the RPC
 * "updated" event and OpenCode session lifecycle events.
 * Rendered with OpenTUI primitives (createElement/setProp/insert) so no
 * JSX transform is required.
 */

import type { Plugin as TuiPluginNS } from "@opencode/plugin/tui"
import { createElement, insert, setProp } from "@opentui/solid"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { MeshRpc } from "./rpc.ts"
import type { MeshAgentInfo, MeshAgentStatus, MeshListOutput } from "./rpc.ts"

// ── Constants ─────────────────────────────────────────────────────────────

const STATUS_SHORT: Record<MeshAgentStatus, string> = {
  starting: "…",
  busy: "run",
  retry: "rtry",
  idle: "done",
  error: "err",
  interrupted: "intr",
  stopped: "stop",
}

type SidebarSessionNode = {
  id: string
  title: string
  agent: string
  model: string
  cost: number
  parentID: string
  createdAt: number
  depth: number
}

type SidebarState = {
  mesh: MeshListOutput | null
  tree: SidebarSessionNode[]
  treeRoot: string | null
}

type SessionListPage = Awaited<ReturnType<TuiPluginNS.Context["client"]["session"]["list"]>>
type SessionListChild = SessionListPage["data"][number]

const TREE_NODE_LIMIT = 300
const VISIBLE_TREE_LIMIT = 100
const TREE_DEPTH_LIMIT = 10
const TREE_PAGES_PER_PARENT = 10

const STATUS_GLYPH: Record<MeshAgentStatus, string> = {
  starting: "○",
  busy: "●",
  retry: "↻",
  idle: "✓",
  error: "⚠",
  interrupted: "✕",
  stopped: "■",
}

// ── Element helpers ───────────────────────────────────────────────────────

type ElementChild = string | number | boolean | null | undefined | object | (() => ElementChild)

const element = (tag: string, props: Record<string, unknown>, children: ElementChild[] = []) => {
  const node = createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) setProp(node, key, value)
  }
  // Insert the complete child list in one Solid operation.  Calling
  // `insert(parent, child)` repeatedly without an anchor makes the
  // reconciler treat every child as a replacement of the previous child.
  // That corrupts the slot tree as soon as the mesh list is non-empty (and
  // leaves the rest of the TUI covered/blank after navigating away).
  insert(node, children)
  return node
}

const text = (props: Record<string, unknown>, children: ElementChild[] = []) =>
  element("text", props, children)

const box = (props: Record<string, unknown>, children: ElementChild[] = []) =>
  // Slot contributions must size themselves to their content.  OpenTUI boxes
  // default to `shouldFill: true`; an auto-sized plugin box can consequently
  // claim/fill the whole sidebar (and, after a reactive replacement, the
  // neighbouring session area).  Keep the contribution non-painting and let
  // the host own the panel background/layout.
  element("box", { shouldFill: false, flexGrow: 0, ...props }, children)

// ── Theme helpers ─────────────────────────────────────────────────────────

// The host exposes theme as an API object whose `current` holds the resolved
// flat color map (RGBA values: text, textMuted, error, ...); older shapes
// exposed the map directly, and raw theme JSON uses {dark, light} variants.
// Accept every known shape so a lookup never silently yields default (white)
// text. Candidates are tried flat-first, then legacy nested, then unwrapped.
// Exported for unit testing (pure, no renderer needed).
export type Palette = {
  text: unknown
  textMuted: unknown
  error: unknown
  warning: unknown
  success: unknown
}

/** True for values the renderer accepts as fg: hex strings, ANSI numbers,
 *  and RGBA instances ({r, g, b, ...}). Plain sub-maps are NOT colors —
 *  passing one as fg silently renders default (white) text. */
export const isColorLike = (value: unknown): boolean => {
  if (typeof value === "string" || typeof value === "number") return true
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>
    return typeof o.r === "number" && typeof o.g === "number" && typeof o.b === "number"
  }
  return false
}

const getPath = (root: Record<string, unknown>, path: readonly string[]): unknown => {
  let cur: unknown = root
  for (const key of path) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

const resolveLeaf = (
  root: Record<string, unknown>,
  paths: readonly (readonly string[])[],
  mode: "dark" | "light",
): unknown => {
  for (const path of paths) {
    let v = getPath(root, path)
    if (v === undefined || v === null) continue
    if (typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>
      if ("dark" in o || "light" in o) {
        v = o[mode] ?? o.dark ?? o.light
        if (v === undefined || v === null) continue
      }
    }
    if (isColorLike(v)) return v
    // A sub-map, function, or anything else: not a color, keep looking.
  }
  return undefined
}

export const paletteOf = (theme: unknown, mode: "dark" | "light"): Palette => {
  const root = (theme && typeof theme === "object" ? theme : {}) as Record<string, unknown>
  // Host API object shape: colors live under .current.
  const current = root.current
  const map = (
    current && typeof current === "object" ? (current as Record<string, unknown>) : root
  ) as Record<string, unknown>
  const pick = (paths: readonly (readonly string[])[]): unknown => resolveLeaf(map, paths, mode)
  const text = pick([
    ["text", "base"], // current design-system shape (installed host)
    ["text"], // flat token (resolved Theme / older hosts)
    ["text", "default"], // legacy nested shape
  ])
  return {
    text,
    textMuted: pick([[`text`, `muted`], [`textMuted`], [`text`, `subdued`]]) ?? text,
    error: pick([[`text`, `feedback`, `error`], [`error`]]) ?? text,
    warning: pick([[`text`, `feedback`, `warning`], [`warning`]]) ?? text,
    success: pick([[`text`, `feedback`, `success`], [`success`]]) ?? text,
  }
}

export const statusColor = (pal: Palette, status: MeshAgentStatus): unknown => {
  switch (status) {
    case "error":
      return pal.error
    case "idle":
      return pal.success
    case "busy":
    case "starting":
    case "retry":
      return pal.warning
    default:
      return pal.textMuted
  }
}

// ── Formatting ────────────────────────────────────────────────────────────

const fmtCost = (cost: number): string => {
  if (!Number.isFinite(cost) || cost === 0) return "$0"
  if (cost < 0.01) return `$${cost.toFixed(4)}`
  if (cost < 1) return `$${cost.toFixed(3)}`
  return `$${cost.toFixed(2)}`
}

const shortModel = (model: string): string => {
  const slash = model.lastIndexOf("/")
  return slash >= 0 ? model.slice(slash + 1) : model
}

const clip = (value: unknown, max: number): string => {
  const text = String(value ?? "")
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

type SlotProps = { sessionID: string }

type SlotRender = (props: SlotProps) => unknown
type SlotDispose = () => void

const noopDispose: SlotDispose = () => {}

function registerSlotV2(context: TuiPluginNS.Context, name: string, render: SlotRender): SlotDispose {
  const slot = context.ui.slot as unknown as (...args: unknown[]) => unknown
  const dispose = slot.length <= 1 ? slot({ append: name, render }) : slot(name, render)
  return typeof dispose === "function" ? (dispose as SlotDispose) : noopDispose
}

// ── Sidebar view ──────────────────────────────────────────────────────────

function MeshSidebar(
  context: TuiPluginNS.Context,
  props: SlotProps,
): ReturnType<typeof box> {
  const rpc = context.client.rpc(MeshRpc)

  // Use storage.memory for cache that survives component remounts. The key
  // carries a shape version: `storage.memory` is shared across plugin
  // generations, so a store created by an older build would otherwise come
  // back without newer fields (e.g. `tree`) and crash the first render.
  const cacheKey = `extended-subagent.sidebar.v2.${props.sessionID}`
  const [cache, setCache] = context.storage
    ? context.storage.memory<SidebarState>(cacheKey, {
        initial: { mesh: null, tree: [], treeRoot: null },
      })
    : (() => {
        const [get, set] = createSignal<SidebarState>({ mesh: null, tree: [], treeRoot: null })
        return [get(), (fn: (d: SidebarState) => void) => fn(get())] as const
      })()

  // Heal a store restored from an older shape before the first render reads it.
  setCache((draft) => {
    if (!Array.isArray(draft.tree)) draft.tree = []
    if (draft.treeRoot === undefined) draft.treeRoot = null
    if (draft.mesh === undefined) draft.mesh = null
  })

  let alive = true
  let fetching = false
  let queued = false
  let pendingTarget: string | null = null
  let activeRequest = 0
  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  const listMeshWithRetry = async (targetSessionID: string): Promise<MeshListOutput> => {
    let error: unknown = new Error("mesh list failed")
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return (await rpc.list({ sessionID: targetSessionID })) as MeshListOutput
      } catch (e) {
        error = e
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 200 * attempt))
      }
    }
    throw error
  }

  const formatSessionModel = (model: unknown): string => {
    if (typeof model === "string") return model
    if (model && typeof model === "object" && !Array.isArray(model)) {
      const ref = model as { providerID?: unknown; id?: unknown; variant?: unknown }
      const provider = typeof ref.providerID === "string" ? ref.providerID : ""
      const id = typeof ref.id === "string" ? ref.id : ""
      const variant = typeof ref.variant === "string" && ref.variant ? `#${ref.variant}` : ""
      const label = provider && id ? `${provider}/${id}` : id || provider || "session"
      return `${label}${variant}`
    }
    return "session"
  }

  const collectSessionTree = async (rootID: string, request: number): Promise<SidebarSessionNode[]> => {
    const nodes: SidebarSessionNode[] = []
    const seen = new Set<string>([rootID])
    const queue: Array<{ id: string; depth: number }> = [{ id: rootID, depth: 0 }]
    while (queue.length > 0 && nodes.length < TREE_NODE_LIMIT) {
      const current = queue.shift()
      if (!current || current.depth >= TREE_DEPTH_LIMIT) continue
      let cursor: string | undefined
      for (let page = 0; page < TREE_PAGES_PER_PARENT; page += 1) {
        if (!alive || request !== activeRequest) return nodes
        let response: SessionListPage
        try {
          response = cursor === undefined
            ? await context.client.session.list({ parentID: current.id, order: "desc" })
            : await context.client.session.list({ parentID: current.id, order: "desc", cursor })
        } catch {
          break
        }
        for (const child of response.data ?? []) {
          if (!child?.id || seen.has(child.id)) continue
          seen.add(child.id)
          nodes.push({
            id: child.id,
            title: child.title || child.id,
            agent: child.agent || "session",
            model: formatSessionModel(child.model),
            cost: Number(child.cost ?? 0) || 0,
            parentID: current.id,
            createdAt: Number(child.time?.created ?? 0) || 0,
            depth: current.depth + 1,
          })
          queue.push({ id: child.id, depth: current.depth + 1 })
          if (nodes.length >= TREE_NODE_LIMIT) break
        }
        const next = response.cursor?.next ?? undefined
        if (!next || next === cursor) break
        cursor = next
      }
    }
    return nodes.sort((a, b) => b.createdAt - a.createdAt)
  }

  const refresh = async (targetSessionID: string) => {
    if (!alive || !targetSessionID) return
    if (fetching) {
      queued = true
      pendingTarget = targetSessionID
      return
    }
    fetching = true
    const request = ++activeRequest
    try {
      const mesh = await listMeshWithRetry(targetSessionID)
      if (!alive || request !== activeRequest || !mesh) return
      const treeRoot = mesh.root && mesh.root.length > 0 ? mesh.root : targetSessionID
      const tracked = new Set(mesh.agents.map((agent) => agent.id))
      const tree = (await collectSessionTree(treeRoot, request)).filter((node) => !tracked.has(node.id))
      if (!alive || request !== activeRequest) return
      setCache((draft) => {
        draft.mesh = mesh
        draft.tree = tree
        draft.treeRoot = treeRoot
      })
    } catch {
      // server plugin not loaded or session unknown — keep showing the last state
    } finally {
      fetching = false
      if (alive && queued) {
        queued = false
        const next = pendingTarget ?? props.sessionID
        pendingTarget = null
        void refresh(next)
      }
    }
  }

  const requestRefresh = () => {
    if (!alive) return
    if (refreshTimer !== undefined) return
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void refresh(props.sessionID)
    }, 150)
  }

  // Fetch when sessionID changes or on mount
  createEffect(() => {
    const id = props.sessionID
    if (id) void refresh(id)
  })

  // Listen to server updated events
  const offEvent = rpc.events.on("updated", (ev) => {
    const current = props.sessionID
    const root = ev.data?.root
    if (!root || root === current || root === cache.mesh?.root || root === cache.treeRoot) {
      requestRefresh()
    }
  })

  // Listen to OpenCode session lifecycle events for instant reactive status updates
  const eventCleanups: Array<() => void> = []
  if (context.data?.on) {
    const onEvent = () => {
      requestRefresh()
    }
    eventCleanups.push(
      context.data.on("session.status", onEvent),
      context.data.on("session.idle", onEvent),
      context.data.on("session.execution.started", onEvent),
      context.data.on("session.execution.succeeded", onEvent),
      context.data.on("session.execution.failed", onEvent),
      context.data.on("session.deleted", onEvent),
      context.data.on("session.created", onEvent),
    )
  }

  onCleanup(() => {
    alive = false
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer)
      refreshTimer = undefined
    }
    offEvent()
    for (const dispose of eventCleanups) dispose()
  })

  const navigateToSession = (sessionID: string) => {
    try {
      context.ui.router.navigate({ type: "session", sessionID })
    } catch { /* ignore */ }
  }

  const stopAgent = (agent: MeshAgentInfo) => {
    void (async () => {
      try {
        const out = (await rpc.stop({ sessionID: agent.id })) as { stopped: boolean; message: string }
        context.ui.toast.show({
          title: "Subagent",
          message: out.message,
          variant: out.stopped ? "warning" : "error",
          duration: 3000,
        })
        await refresh(props.sessionID)
      } catch (e) {
        context.ui.toast.show({
          title: "Subagent",
          message: `stop failed: ${String((e as Error)?.message ?? e)}`,
          variant: "error",
          duration: 3000,
        })
      }
    })()
  }

  // Palette is resolved per render so a theme/mode switch applies live:
  // `context.theme` is a stable API object whose `.current` getter forwards
  // to the reactive resolved map.
  const modeOf = (): "dark" | "light" => (context.themeMode === "light" ? "light" : "dark")
  const livePalette = (): Palette => paletteOf(context.theme, modeOf())

  const agentRow = (a: MeshAgentInfo) => {
    const pal = livePalette()
    const glyph = STATUS_GLYPH[a.status] ?? "·"
    const line1 = `${glyph} ${clip(a.name, 24)} ${STATUS_SHORT[a.status] ?? a.status}`
    const variant = a.variant ? `#${a.variant}` : ""
    const line2 = `  ${clip(shortModel(a.model), 22)}${clip(variant, 8)} · ${clip(a.group, 18)} · ${fmtCost(a.costRecursive)}`
    return box(
      { width: "100%", overflow: "hidden", onMouseDown: () => navigateToSession(a.id) },
      [
        // Keep the tree's primary text on the theme's normal foreground.
        // Tokyo Night Light resolves this to blue (#3760bf); status is
        // already conveyed by the glyph/label, while the second line is muted.
        text({ fg: pal.text }, [line1]),
        text({ fg: pal.textMuted }, [line2]),
        text(
          {
            fg: pal.error,
            onMouseDown: () => {
              stopAgent(a)
            },
          },
          ["  ✕"],
        ),
      ],
    )
  }

  const sessionNodeRow = (node: SidebarSessionNode) => {
    const pal = livePalette()
    const indent = "  ".repeat(Math.max(0, Math.min(node.depth - 1, 3)))
    const line1 = `${indent}· ${clip(node.title, 30 - indent.length)}`
    const line2 = `  ${indent}linked · ${clip(node.agent, 18)} · ${clip(shortModel(node.model), 20)} · ${fmtCost(node.cost)}`
    return box(
      { width: "100%", overflow: "hidden", onMouseDown: () => navigateToSession(node.id) },
      [text({ fg: pal.textMuted }, [line1]), text({ fg: pal.textMuted }, [line2])],
    )
  }

  return box({}, [
    () => {
      const mesh = cache.mesh
      const meshAgents = Array.isArray(mesh?.agents) ? (mesh?.agents ?? []) : []
      const linked = (Array.isArray(cache.tree) ? cache.tree : []).slice(0, VISIBLE_TREE_LIMIT)
      if (meshAgents.length === 0 && linked.length === 0) return null
      const peerGroups = Array.isArray(mesh?.peerMessaging) ? mesh.peerMessaging : []
      const peer =
        peerGroups.length > 0
          ? ` · peer:${peerGroups.map((g) => (g === "*" ? "all" : clip(g, 16))).join(",")}`
          : ""
      const linkedSuffix = linked.length > 0 ? ` · +${linked.length} linked` : ""
      const headerText =
        meshAgents.length > 0
          ? clip(`Subagents ${meshAgents.length} · ${fmtCost(mesh?.totalCost ?? 0)}${peer}${linkedSuffix}`, 64)
          : clip(`Sessions ${linked.length}`, 64)

      return box({ width: "100%", overflow: "hidden", flexDirection: "column", paddingLeft: 0 }, [
        text({ fg: livePalette().text, bold: true }, [headerText]),
        box(
          { width: "100%", overflow: "hidden", flexDirection: "column" },
          // Newest first across both groups, so a freshly spawned agent always
          // sits above older tracked agents and older linked sessions.
          [
            ...meshAgents.map((agent) => ({ at: agent.createdAt, render: () => agentRow(agent) })),
            ...linked.map((node) => ({ at: node.createdAt, render: () => sessionNodeRow(node) })),
          ]
            .sort((a, b) => b.at - a.at)
            .map((row) => row.render()),
        ),
      ])
    },
  ])
}

// ── Plugin definition ─────────────────────────────────────────────────────

export default {
  id: "extended.subagent.tui",
  setup(context) {
    const offSidebar = registerSlotV2(context, "sidebar.content", (props) => MeshSidebar(context, props))
    return () => {
      offSidebar()
    }
  },
} satisfies TuiPluginNS.Definition
