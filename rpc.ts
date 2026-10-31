// SPDX-FileCopyrightText: 2026 ItheaValgulious
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Shared RPC contract between the server plugin (index.ts) and the TUI plugin
 * (tui.ts) of opencode-extended-subagent.
 *
 * Plain JSON-Schema data only: this module must stay free of runtime package
 * imports so both entrypoints can load it under the plugin host runtimes.
 */

export type MeshAgentStatus =
  | "starting"
  | "busy"
  | "idle"
  | "retry"
  | "error"
  | "interrupted"
  | "stopped"

export type MeshAgentTokens = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export type MeshAgentInfo = {
  /** OpenCode session id of the subagent. */
  id: string
  /** Semantic name chosen at spawn time. */
  name: string
  group: string
  title: string
  /** OpenCode agent id used by the subagent session. */
  agent: string
  /** Display model reference "provider/model". */
  model: string
  variant: string | null
  status: MeshAgentStatus
  error: string | null
  turns: number
  /** Session cost in USD (own turns only). */
  cost: number
  /** Own cost plus the cost of every descendant subagent. */
  costRecursive: number
  tokens: MeshAgentTokens | null
  parentID: string
  createdAt: number
  updatedAt: number
}

export type MeshListOutput = {
  /** Root session of the mesh the requested session belongs to. */
  root: string
  agents: MeshAgentInfo[]
  /** Sum of costRecursive over all listed agents. */
  totalCost: number
  /** Groups in which subagent-to-subagent messaging is allowed ("*" = all). */
  peerMessaging: string[]
}

export type MeshStopOutput = {
  stopped: boolean
  message: string
}

export type MeshUpdatedEvent = {
  root: string
  reason: string
}

/**
 * Portable RPC definition (JSON Schema flavor). The server registers it with
 * `ctx.rpc.register(MeshRpc, handlers)`; the TUI calls it through
 * `context.client.rpc(MeshRpc)`.
 */
export const MeshRpc = {
  id: "extended-subagent",
  methods: {
    list: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Any session of the mesh (root or subagent); the server resolves the root." },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          root: { type: "string" },
          agents: { type: "array", items: { type: "object" } },
          totalCost: { type: "number" },
          peerMessaging: { type: "array", items: { type: "string" } },
        },
        required: ["root", "agents", "totalCost", "peerMessaging"],
        additionalProperties: false,
      },
    },
    stop: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Session id of the subagent to force-stop." },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          stopped: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["stopped", "message"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: {
          root: { type: "string" },
          reason: { type: "string" },
        },
        required: ["root"],
        additionalProperties: false,
      },
    },
  },
} as const
