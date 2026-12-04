// The panel <-> worker contract for Agent Factory, declared once: src/panel.tsx and src/worker.ts
// both read it. The worktree/agent/PR/loop shapes are shared with (and deliberately kept compatible
// with) the agent-hierarchy plugin's data layer — Agent Factory reuses that proven lineage, then
// folds it into a single-root *delivery pipeline* instead of a hierarchy tree.
export {}

/** One agent (chat or terminal) running inside a worktree. */
export type AgentNode = {
  sessionId: string
  agent: string | null
  kind: string
  state: 'working' | 'blocked' | 'waiting' | 'done' | string
  title: string | null
}

/** The open PR for a worktree's branch, from `gh`. */
export type PrInfo = {
  number: number
  url: string
  state: string // OPEN | MERGED | CLOSED
  isDraft: boolean
  reviewDecision: string | null // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
  mergeable: string | null // CLEAN | BLOCKED | DIRTY | UNSTABLE | BEHIND | UNKNOWN
  checks: { passed: number; failed: number; pending: number } | null
  commented: boolean // a reviewer left comments or requested changes (not just approvals)
}

/** The finish-task loop state for a PR, from ~/.claude/finish-task/<slug>/<pr>/state.json. */
export type LoopInfo = {
  phase: string // readying | rabbit_loop | review_requested | review_loop | done | parked
  parkedFrom: string | null
  rabbitRounds: number
  reviewCycles: number
  needsHuman: number
  reviewRequestedAt: string | null
  slackUrl: string | null
}

/** One Orca-managed worktree, with its agents and its place in the lineage. */
export type WorktreeNode = {
  id: string
  displayName: string
  repo: string | null
  branch: string | null
  host: string | null
  status: string | null
  linkedPR: number | null
  /** The Jira-style key for this worktree, from its branch (else its PR title in the worker). */
  jiraKey: string | null
  /** Link to the matching CloudTalk-io/specs initiative, when the worker resolved one from the key. */
  specsUrl: string | null
  /** Epoch-ms of this worktree's last activity (Orca's `lastActivityAt`), for recency ordering. */
  lastActiveAt: number | null
  parentId: string | null
  childIds: string[]
  agents: AgentNode[]
  pr: PrInfo | null
  loop: LoopInfo | null
}

/** The whole forest: a node map plus the ids that have no (resolvable) parent. */
export type Forest = {
  roots: string[]
  nodes: Record<string, WorktreeNode>
  generatedAt: number
  stats: { worktrees: number; agents: number; roots: number; withLineage: number }
  error?: string
}

// ---- Pipeline model (the net-new value over agent-hierarchy) ----

/**
 * The delivery pipeline a single unit of work moves through, in order. These mirror the pipeline
 * the CloudTalk tooling already runs today (dispatch -> self-heal review -> draft PR -> CodeRabbit
 * -> human/Morty review -> merged). `blocked` is not a stage; it is an overlay on whichever stage
 * the root is stuck at.
 */
export type Stage = 'developing' | 'internal_review' | 'pr_draft' | 'coderabbit' | 'human_review' | 'done'

/** One unit of work inside a root: a single repo's branch/PR/agents (a lineage member). */
export type Unit = {
  id: string // the worktree id (what navigate/nudge/tail take)
  label: string // "repo / name"
  repo: string | null
  branch: string | null
  jiraKey: string | null
  /**
   * `coordinator` is the orchestrator worktree that fanned the work out and owns no PR of its own —
   * it coordinates, so it does not define the delivery stage. `unit` is a deliverable (its own PR,
   * or a standalone leaf) and drives the root's pipeline marker.
   */
  role: 'coordinator' | 'unit'
  stage: Stage
  blocked: boolean
  blockReason: string | null
  pr: PrInfo | null
  specsUrl: string | null
  slackUrl: string | null
  lastActiveAt: number | null
  agents: AgentNode[]
  /** The session id of the agent to drive (nudge/tail/jump) — the first live one, else the first. */
  driveSessionId: string | null
}

/**
 * A root: one unit of work (one Jira ticket / spec / investigation), with its orchestrator and any
 * per-repo units folded into a single delivery pipeline. v1 shows one root at a time — no spaces,
 * no cross-root graph, no event log.
 */
export type Root = {
  key: string // stable across reloads (so the selection + expanded state persist)
  jiraKey: string | null
  label: string // the Jira key, else an artificial "repo · branch"
  specsUrl: string | null
  slackUrl: string | null // the finish-task review-request thread, from a unit's loop
  lastActiveAt: number | null
  /** The pipeline marker: the least-advanced non-done unit (the bottleneck), else `done`. */
  stage: Stage
  blocked: boolean
  blockReason: string | null
  ci: 'ok' | 'failing' | null
  /** How many units sit at each stage, for the pipeline fill + the collapsed summary. */
  working: number
  units: Unit[]
}

/** A stage change the worker noticed between two reads of the same root, for notify + banner. */
export type Transition = {
  rootKey: string
  label: string
  from: Stage | 'blocked'
  to: Stage | 'blocked'
  kind: 'advanced' | 'blocked' | 'unblocked' | 'done'
}

/** What `factory.get` returns: the roots plus any transitions it noticed this read. */
export type Factory = {
  roots: Root[]
  generatedAt: number
  stats: { worktrees: number; agents: number; roots: number; withLineage: number }
  transitions: Transition[]
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Build the delivery-pipeline roots from the Orca CLI (+ gh/finish-task enrichment). */
    'factory.get': { output: Factory }
    /** Focus an agent's terminal (if resolvable), else open its workspace. */
    'navigate.focus': {
      input: { worktreeId: string; sessionId?: string }
      output: { ok: boolean; via: 'terminal' | 'workspace' | 'none'; error?: string }
    }
    /** Nudge a (possibly stuck) agent by typing a short message into its terminal and pressing Enter. */
    'agent.nudge': {
      input: { worktreeId: string; sessionId?: string; text: string }
      output: { sent: boolean; terminalId?: string; error?: string }
    }
    /** Read the tail of an agent's terminal, to peek at where a stage is stuck before acting. */
    'agent.tail': {
      input: { worktreeId: string; sessionId?: string; maxLines?: number }
      output: { lines: string[]; terminalId?: string; error?: string }
    }
  }
  // No worker->panel posts; the panel reloads on Orca's own agent/workspace events and a poll.
  interface PluginPanelEvents {}
}
