// The pipeline model: fold a worktree/agent forest into single-root *delivery pipelines*. This is
// the net-new value over agent-hierarchy's hierarchy/Boards views — instead of "who is whose
// child", it answers "what stage is this unit of work at, and what is holding it back". Pure and
// unit-tested; the worker feeds it an enriched forest, the panel renders what it returns.
import type { StatusTone } from './forest.ts'
import type { Forest, Root, Stage, Transition, Unit, WorktreeNode } from './protocol.ts'

// The pipeline stages in order. `blocked` is not here — it is an overlay on whichever stage the
// root is stuck at (see unitBlock / Root.blocked).
export const STAGES: readonly Stage[] = [
  'developing',
  'internal_review',
  'pr_draft',
  'coderabbit',
  'human_review',
  'done'
] as const

export type StageMeta = { label: string; short: string; icon: string; tone: StatusTone }

// Label, a compact label for the stepper, an Orca IconName, and a tone per stage.
export const STAGE_META: Record<Stage, StageMeta> = {
  developing: { label: 'Developing', short: 'Dev', icon: 'code', tone: 'accent' },
  internal_review: { label: 'Internal review', short: 'Review', icon: 'search', tone: 'accent' },
  pr_draft: { label: 'PR draft', short: 'Draft', icon: 'file', tone: 'neutral' },
  coderabbit: { label: 'CodeRabbit', short: 'Rabbit', icon: 'bot', tone: 'accent' },
  human_review: { label: 'Human review', short: 'Human', icon: 'bell', tone: 'accent' },
  done: { label: 'Done', short: 'Done', icon: 'check', tone: 'success' }
}

export function stageRank(stage: Stage): number {
  const i = STAGES.indexOf(stage)
  return i < 0 ? 0 : i
}

// The stage one unit (worktree) sits at. Precedence: a merged PR is terminal; then the finish-task
// loop phase (the richest signal); then the raw PR state; else it is still being built.
export function unitStage(n: WorktreeNode): Stage {
  const { pr, loop } = n
  if (pr?.state === 'MERGED') return 'done'
  if (loop) {
    const phase = loop.phase === 'parked' ? loop.parkedFrom : loop.phase
    switch (phase) {
      case 'done':
        return 'done'
      case 'review_loop':
      case 'review_requested':
        return 'human_review'
      case 'rabbit_loop':
        return 'coderabbit'
      case 'readying':
        return 'internal_review'
    }
    // An unrecognised (or parked-with-no-source) phase falls through to the PR / agent signal.
  }
  if (pr) return pr.isDraft ? 'pr_draft' : 'human_review'
  return 'developing'
}

// Whether a unit is stuck, and why. `human_review` (awaiting a human/Morty) is NOT blocked — that is
// a normal stage; a finish-task `needs_human` flag, a park, a blocked agent, or a red build is.
export function unitBlock(n: WorktreeNode): { blocked: boolean; reason: string | null } {
  const { pr, loop } = n
  if (loop?.phase === 'parked') {
    return { blocked: true, reason: loop.parkedFrom ? `parked (from ${loop.parkedFrom})` : 'parked' }
  }
  if (loop && loop.needsHuman > 0) return { blocked: true, reason: `needs human (${loop.needsHuman})` }
  if (n.agents.some((a) => a.state === 'blocked')) return { blocked: true, reason: 'agent blocked' }
  if (pr?.checks && pr.checks.failed > 0) return { blocked: true, reason: `CI failing (${pr.checks.failed})` }
  return { blocked: false, reason: null }
}

// The agent to drive (jump / nudge / peek): the live one wins, else anything waiting/blocked, else
// the first. Null when the unit runs no agent.
export function driveSessionId(n: WorktreeNode): string | null {
  const a =
    n.agents.find((x) => x.state === 'working') ??
    n.agents.find((x) => x.state === 'blocked' || x.state === 'waiting') ??
    n.agents[0]
  return a?.sessionId ?? null
}

function unitLabel(n: WorktreeNode): string {
  return n.repo && n.repo !== n.displayName ? `${n.repo} / ${n.displayName}` : n.displayName
}

function toUnit(n: WorktreeNode): Unit {
  const block = unitBlock(n)
  // A node that fanned work out but owns no PR is the coordinator; everything else is a deliverable.
  const role: Unit['role'] = n.childIds.length > 0 && !n.pr ? 'coordinator' : 'unit'
  return {
    id: n.id,
    label: unitLabel(n),
    repo: n.repo,
    branch: n.branch,
    jiraKey: n.jiraKey,
    role,
    stage: unitStage(n),
    blocked: block.blocked,
    blockReason: block.reason,
    pr: n.pr,
    specsUrl: n.specsUrl,
    slackUrl: n.loop?.slackUrl ?? null,
    lastActiveAt: n.lastActiveAt,
    agents: n.agents,
    driveSessionId: driveSessionId(n)
  }
}

// Climb to the lineage root (the topmost parent still in this forest); stops on a cycle.
function rootOf(forest: Forest, id: string): string {
  let cur: WorktreeNode | undefined = forest.nodes[id]
  const seen = new Set<string>()
  while (cur && cur.parentId && forest.nodes[cur.parentId] && !seen.has(cur.id)) {
    seen.add(cur.id)
    cur = forest.nodes[cur.parentId]
  }
  return cur?.id ?? id
}

// A DFS order over roots then children, so a root lists its orchestrator before the units it fanned
// out, and standalone nodes keep a stable order.
function orderIndex(forest: Forest): Map<string, number> {
  const idx = new Map<string, number>()
  let i = 0
  const visit = (id: string): void => {
    if (idx.has(id) || !forest.nodes[id]) return
    idx.set(id, i++)
    for (const c of forest.nodes[id].childIds) visit(c)
  }
  for (const r of forest.roots) visit(r)
  for (const id of Object.keys(forest.nodes)) visit(id)
  return idx
}

// The root marker: the least-advanced non-done *delivery* unit (the bottleneck), so the root is
// only "done" once every deliverable is. The coordinator is ignored for staging (it coordinates, it
// does not ship). When the work has not fanned out into deliverables yet (only a coordinator), the
// root is still `developing`.
export function rootStage(units: Unit[]): Stage {
  const delivery = units.filter((u) => u.role === 'unit')
  if (delivery.length === 0) return 'developing'
  const active = delivery.filter((u) => u.stage !== 'done')
  if (active.length === 0) return 'done'
  return active.reduce<Stage>((lo, u) => (stageRank(u.stage) < stageRank(lo) ? u.stage : lo), active[0].stage)
}

// Whether a root is worth a card: more than one unit, a Jira key, or a unit with an agent or a PR.
// A bare idle checkout sitting on `main` with none of those is noise and is left off.
export function isRealRoot(units: Unit[], jiraKey: string | null): boolean {
  return units.length > 1 || jiraKey != null || units.some((u) => u.agents.length > 0 || u.pr != null)
}

function artificialLabel(anchor: WorktreeNode): string {
  return anchor.repo ? `${anchor.repo} · ${anchor.branch ?? anchor.displayName}` : anchor.displayName
}

// Fold the forest into roots (activity grouping: a whole fan-out tree is one root, named by its
// single child ticket when the orchestrator has none). Returns real roots only, most-recent first.
export function buildRoots(forest: Forest): Root[] {
  const order = orderIndex(forest)
  const groups = new Map<string, { anchorId: string; jiraKey: string | null; ids: string[] }>()
  for (const n of Object.values(forest.nodes)) {
    const anchorId = rootOf(forest, n.id)
    const rk = forest.nodes[anchorId]?.jiraKey ?? null
    const key = rk ? `jira:${rk}` : `root:${anchorId}`
    const bucket = groups.get(key) ?? { anchorId, jiraKey: rk, ids: [] }
    bucket.ids.push(n.id)
    groups.set(key, bucket)
  }

  const roots: Root[] = []
  for (const [key, g] of groups) {
    const ids = g.ids.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
    const units = ids.map((id) => toUnit(forest.nodes[id]))
    const distinctKeys = [...new Set(units.map((u) => u.jiraKey).filter((k): k is string => !!k))]
    // An artificial root with exactly one ticket inside takes its name; mixed keys stay artificial.
    const jiraKey = g.jiraKey ?? (distinctKeys.length === 1 ? distinctKeys[0] : null)
    if (!isRealRoot(units, jiraKey)) continue

    const anchor = forest.nodes[g.anchorId]
    const blockedUnit = units.find((u) => u.blocked) ?? null
    const anyFailing = units.some((u) => !!u.pr?.checks && u.pr.checks.failed > 0)
    const anyChecks = units.some((u) => !!u.pr?.checks)
    const times = units.map((u) => u.lastActiveAt).filter((t): t is number => typeof t === 'number')
    roots.push({
      key,
      jiraKey,
      label: jiraKey ?? artificialLabel(anchor),
      specsUrl: units.find((u) => u.specsUrl)?.specsUrl ?? null,
      slackUrl: units.find((u) => u.slackUrl)?.slackUrl ?? null,
      lastActiveAt: times.length > 0 ? Math.max(...times) : null,
      stage: rootStage(units),
      blocked: blockedUnit != null,
      blockReason: blockedUnit?.blockReason ?? null,
      ci: anyFailing ? 'failing' : anyChecks ? 'ok' : null,
      working: units.reduce((c, u) => c + u.agents.filter((a) => a.state === 'working').length, 0),
      units
    })
  }

  // Most-recently-active first (what you just touched floats up), then blocked, then alphabetical.
  roots.sort(
    (a, b) =>
      (b.lastActiveAt ?? -1) - (a.lastActiveAt ?? -1) ||
      Number(b.blocked) - Number(a.blocked) ||
      a.label.localeCompare(b.label)
  )
  return roots
}

// ---- Stage-transition detection (the worker holds the previous snapshot across reads) ----

export type StageSnapshot = Record<string, { stage: Stage; blocked: boolean }>

export function snapshotRoots(roots: Root[]): StageSnapshot {
  const snap: StageSnapshot = {}
  for (const r of roots) snap[r.key] = { stage: r.stage, blocked: r.blocked }
  return snap
}

// What changed since the previous snapshot. A root not in `prev` (first sighting) yields nothing, so
// opening the panel does not announce every root at once. Recovery (unblocked), forward progress and
// reaching done are all notable; a backward stage move (rare) is not announced.
export function detectTransitions(prev: StageSnapshot | null, roots: Root[]): Transition[] {
  if (!prev) return []
  const out: Transition[] = []
  for (const r of roots) {
    const was = prev[r.key]
    if (!was) continue
    if (!was.blocked && r.blocked) {
      out.push({ rootKey: r.key, label: r.label, from: was.stage, to: 'blocked', kind: 'blocked' })
    } else if (was.blocked && !r.blocked) {
      out.push({ rootKey: r.key, label: r.label, from: 'blocked', to: r.stage, kind: 'unblocked' })
    } else if (stageRank(r.stage) > stageRank(was.stage)) {
      out.push({
        rootKey: r.key,
        label: r.label,
        from: was.stage,
        to: r.stage,
        kind: r.stage === 'done' ? 'done' : 'advanced'
      })
    }
  }
  return out
}
