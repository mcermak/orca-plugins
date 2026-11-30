// Pure forest assembly, kept out of worker.ts so it can be unit-tested without the orca CLI.
import type { AgentNode, Forest, LoopInfo, PrInfo, WorktreeNode } from './protocol.ts'

// A Jira-style issue key anywhere in the text (`int-4527` / `feature/INT-4527-x` -> `INT-4527`).
// Project keys are 2+ letters; the first match wins. Branch first, then PR title (in the worker).
export function jiraKeyFromText(text: string | null | undefined): string | null {
  if (!text) return null
  const m = text.match(/\b([A-Za-z]{2,})-(\d+)\b/)
  return m ? `${m[1].toUpperCase()}-${m[2]}` : null
}

// The CloudTalk specs repo (its initiatives are folders named `<JIRA-KEY>-<kebab>`).
export const SPECS_REPO = 'CloudTalk-io/specs'

// A soft fallback when no initiative folder resolved: a GitHub code search scoped to the key.
export function specsSearchUrl(jiraKey: string): string {
  return `https://github.com/${SPECS_REPO}/search?q=${encodeURIComponent(jiraKey)}`
}

// `github:cloudtalk-io/contacts` -> `contacts`; forge-style ids only. A local `repo:<uuid>` id has
// no human name, so this returns null and the caller falls back to the path basename.
export function repoName(projectId: string | null | undefined): string | null {
  if (!projectId) return null
  const slash = projectId.lastIndexOf('/')
  return slash >= 0 ? projectId.slice(slash + 1) : null
}

// The repo's human name: from the forge id when it has one, else the worktree path's last segment.
export function deriveRepo(projectId: string | null | undefined, path: string | null | undefined): string | null {
  const fromId = repoName(projectId)
  if (fromId) return fromId
  if (!path) return null
  const trimmed = path.replace(/[/\\]+$/, '')
  const seg = trimmed.split(/[/\\]/).pop()
  return seg || null
}

// Shape of the rows `orca worktree list --json` / `orca agent list --json` return (the fields used).
export type RawWorktree = {
  id: string
  displayName?: string
  projectId?: string | null
  path?: string
  branch?: string | null
  hostId?: string | null
  workspaceStatus?: string | null
  linkedPR?: number | null
  lastActivityAt?: number | null
  parentWorktreeId?: string | null
  childWorktreeIds?: string[] | null
}
export type RawAgent = {
  orcaSessionId: string
  worktreeId?: string
  agent?: string | null
  kind?: string
  state?: string
  title?: string | null
}

export function buildForest(worktrees: RawWorktree[], agents: RawAgent[], now: number): Forest {
  const forest: Forest = {
    roots: [],
    nodes: {},
    generatedAt: now,
    stats: { worktrees: 0, agents: 0, roots: 0, withLineage: 0 }
  }

  const agentsByWorktree: Record<string, AgentNode[]> = {}
  for (const a of agents) {
    const wid = a.worktreeId
    if (!wid) continue
    ;(agentsByWorktree[wid] ||= []).push({
      sessionId: a.orcaSessionId,
      agent: a.agent ?? null,
      kind: a.kind ?? 'chat',
      state: a.state ?? 'done',
      title: a.title ?? null
    })
  }

  for (const w of worktrees) {
    const node: WorktreeNode = {
      id: w.id,
      displayName: w.displayName || deriveRepo(w.projectId, w.path) || w.path || w.id,
      repo: deriveRepo(w.projectId, w.path),
      branch: typeof w.branch === 'string' ? w.branch.replace('refs/heads/', '') : null,
      host: w.hostId ?? null,
      status: w.workspaceStatus ?? null,
      linkedPR: w.linkedPR ?? null,
      jiraKey: jiraKeyFromText(w.branch),
      specsUrl: null, // the worker fills this in from the specs initiative index
      lastActiveAt: typeof w.lastActivityAt === 'number' ? w.lastActivityAt : null,
      parentId: w.parentWorktreeId ?? null,
      childIds: Array.isArray(w.childWorktreeIds) ? w.childWorktreeIds : [],
      agents: agentsByWorktree[w.id] ?? [],
      pr: null,
      loop: null
    }
    forest.nodes[node.id] = node
  }

  // A root is anything whose parent is absent or not in this set (keeps orphans visible).
  for (const id of Object.keys(forest.nodes)) {
    const n = forest.nodes[id]
    if (!n.parentId || !forest.nodes[n.parentId]) forest.roots.push(id)
    else forest.stats.withLineage++
  }

  forest.stats.worktrees = worktrees.length
  forest.stats.agents = agents.length
  forest.stats.roots = forest.roots.length
  return forest
}

// ---- PR + loop enrichment (pure parsers; the worker feeds them gh/fs output) ----

export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
// `icon` is an Orca IconName (typed loosely here so forest.ts stays UI-free).
export type Status = { label: string; tone: StatusTone; icon: string }

const TONE_DOT: Record<StatusTone, string> = {
  danger: '🔴',
  warning: '🟠',
  success: '🟢',
  accent: '🔵',
  neutral: '⚪'
}
export function toneDot(tone: StatusTone): string {
  return TONE_DOT[tone]
}

// A colored dot for an agent's live state, so leaves read at a glance too.
export function agentStateDot(state: string): string {
  if (state === 'working') return '🔵'
  if (state === 'blocked') return '🔴'
  if (state === 'waiting') return '🟠'
  if (state === 'done') return '🟢'
  return '⚪'
}

// `https://github.com/CloudTalk-io/contacts/pull/394` -> { owner, name } (case preserved).
export function ownerRepoFromUrl(url: string | undefined): { owner: string; name: string } | null {
  if (!url) return null
  const m = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/)
  return m ? { owner: m[1], name: m[2] } : null
}

export function summarizeChecks(
  rollup: unknown
): { passed: number; failed: number; pending: number } | null {
  if (!Array.isArray(rollup)) return null
  let passed = 0
  let failed = 0
  let pending = 0
  for (const c of rollup) {
    const s = String(c?.conclusion || c?.state || '').toUpperCase()
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(s)) passed++
    else if (['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(s)) failed++
    else pending++
  }
  return { passed, failed, pending }
}

export function prFromGh(raw: any): PrInfo {
  const reviews = Array.isArray(raw.reviews) ? raw.reviews : []
  const commented = reviews.some((r: any) => {
    const s = String(r?.state || '').toUpperCase()
    return s === 'COMMENTED' || s === 'CHANGES_REQUESTED'
  })
  return {
    number: raw.number,
    url: raw.url,
    state: raw.state,
    isDraft: !!raw.isDraft,
    reviewDecision: raw.reviewDecision || null,
    mergeable: raw.mergeStateStatus || null,
    checks: summarizeChecks(raw.statusCheckRollup),
    commented
  }
}

// The PR's own review status, in the requested vocabulary. Independent of the finish-task loop.
export function prStatus(n: WorktreeNode): { label: string; tone: StatusTone } {
  const pr = n.pr
  if (!pr) return { label: 'N/A', tone: 'neutral' }
  if (pr.state === 'MERGED') return { label: 'Merged', tone: 'success' }
  if (pr.state === 'CLOSED') return { label: 'Closed', tone: 'neutral' }
  if (pr.isDraft) return { label: 'Draft', tone: 'neutral' }
  if (pr.reviewDecision === 'APPROVED') return { label: 'Approved', tone: 'success' }
  if (pr.reviewDecision === 'CHANGES_REQUESTED' || pr.commented) return { label: 'Comments', tone: 'warning' }
  return { label: 'Open', tone: 'accent' }
}

// state.review_request -> a thread URL: prefer the stored permalink, else build from channel + ts.
export function slackUrl(rr: any): string | null {
  if (!rr) return null
  if (rr.permalink) return String(rr.permalink)
  if (rr.channel && rr.message_ts) {
    return `https://slack.com/archives/${rr.channel}/p${String(rr.message_ts).replace('.', '')}`
  }
  return null
}

export function loopFromState(raw: any): LoopInfo {
  return {
    phase: raw?.phase ?? 'unknown',
    parkedFrom: raw?.parked_from ?? null,
    rabbitRounds: raw?.rabbit_rounds ?? 0,
    reviewCycles: raw?.review_cycles ?? 0,
    needsHuman: Array.isArray(raw?.needs_human) ? raw.needs_human.length : 0,
    reviewRequestedAt: raw?.review_request?.posted_at ?? null,
    slackUrl: slackUrl(raw?.review_request)
  }
}

// The one-line status for a worktree, from its loop phase first, then its raw PR state.
// `icon` is an Orca IconName; a failing CI overrides it to `error` so a red build always stands out.
export function deriveStatus(n: WorktreeNode): Status | null {
  const { loop, pr } = n
  const ciFail = !!pr?.checks && pr.checks.failed > 0
  let s: Status | null = null

  if (loop?.phase === 'parked' || (loop && loop.needsHuman > 0)) {
    s = { label: 'Needs human', tone: 'danger', icon: 'flag' }
  } else if (loop) {
    switch (loop.phase) {
      case 'done':
        s = { label: ciFail ? 'Ready · CI ✗' : 'Ready to merge', tone: ciFail ? 'warning' : 'success', icon: 'check' }
        break
      case 'review_loop':
        s = { label: `In review (r${loop.rabbitRounds}·c${loop.reviewCycles})`, tone: 'accent', icon: 'search' }
        break
      case 'review_requested':
        s = { label: 'Review requested', tone: 'accent', icon: 'bell' }
        break
      case 'rabbit_loop':
        s = { label: `CodeRabbit (round ${loop.rabbitRounds})`, tone: 'accent', icon: 'bot' }
        break
      case 'readying':
        s = { label: 'Readying', tone: 'neutral', icon: 'file' }
        break
    }
  }
  if (!s && pr) {
    if (pr.state === 'MERGED') s = { label: 'Merged', tone: 'success', icon: 'check' }
    else if (pr.state === 'CLOSED') s = { label: 'Closed', tone: 'neutral', icon: 'close' }
    else if (pr.isDraft) s = { label: 'Draft PR', tone: 'neutral', icon: 'file' }
    else if (pr.reviewDecision === 'APPROVED')
      s = { label: ciFail ? 'Approved · CI ✗' : 'Approved', tone: ciFail ? 'warning' : 'success', icon: 'check' }
    else if (pr.reviewDecision === 'CHANGES_REQUESTED') s = { label: 'Changes requested', tone: 'warning', icon: 'warning' }
    else s = { label: ciFail ? 'Open · CI ✗' : 'Open PR', tone: ciFail ? 'warning' : 'accent', icon: 'branch' }
  }

  if (s && ciFail) s.icon = 'error'
  return s
}

// ---- Boards view: group worktrees into "initiatives" (boxes) ----

// How the Boards tab packs worktrees into boxes:
//  - 'activity': lineage wins. A fanned-out tree is ONE box, keyed by its root's Jira id (or an
//    artificial id from the root when it has none); standalone worktrees merge by their own Jira id.
//  - 'ticket': the Jira key wins. Each distinct key is its own box, even inside one tree; a worktree
//    with no key stands alone.
export type GroupMode = 'activity' | 'ticket'

// One worktree as it appears inside an initiative box (status + the links to act on it).
export type InitiativeMember = {
  id: string
  label: string
  branch: string | null
  jiraKey: string | null
  specsUrl: string | null
  status: Status | null
  pr: PrInfo | null
  slackUrl: string | null
  lastActiveAt: number | null
  agents: AgentNode[]
}

export type Initiative = {
  key: string // dedup/group key, stable across reloads (so expanded state persists)
  jiraKey: string | null // the box's Jira id, when it resolved one
  specsUrl: string | null // the resolved specs initiative for this box's key, when any
  slackUrl: string | null // the finish-task review-request Slack thread, from a member's loop
  lastActiveAt: number | null // epoch-ms of the most recent member activity, for recency ordering
  label: string // header: the Jira key, else an artificial "repo · branch"
  subtitle: string // the one-line status read when the box is collapsed
  rollup: Status | null // the most-urgent member status
  attention: boolean // a member needs a human (red)
  working: number
  blocked: number
  waiting: number
  members: InitiativeMember[]
}

// Red > amber > in-progress > done > neutral, so the worst state surfaces and sorts to the top.
const SEVERITY: Record<StatusTone, number> = { danger: 4, warning: 3, accent: 2, success: 1, neutral: 0 }

// A worktree's live status for Boards: its PR/loop status, else what its agents are doing.
export function agentStatus(agents: AgentNode[]): Status | null {
  if (agents.some((a) => a.state === 'blocked')) return { label: 'Agent blocked', tone: 'danger', icon: 'flag' }
  if (agents.some((a) => a.state === 'working')) return { label: 'Working', tone: 'accent', icon: 'bot' }
  if (agents.some((a) => a.state === 'waiting')) return { label: 'Waiting', tone: 'warning', icon: 'bot' }
  if (agents.length > 0 && agents.every((a) => a.state === 'done')) return { label: 'Agent done', tone: 'success', icon: 'check' }
  return null
}
export function memberStatus(n: WorktreeNode): Status | null {
  return deriveStatus(n) ?? agentStatus(n.agents)
}

function worktreeLabel(n: WorktreeNode): string {
  return n.repo && n.repo !== n.displayName ? `${n.repo} / ${n.displayName}` : n.displayName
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

// A DFS order over roots then children, so a box lists parents before the children they fanned out.
function orderIndex(forest: Forest): Map<string, number> {
  const idx = new Map<string, number>()
  let i = 0
  const visit = (id: string): void => {
    if (idx.has(id) || !forest.nodes[id]) return
    idx.set(id, i++)
    for (const c of forest.nodes[id].childIds) visit(c)
  }
  for (const r of forest.roots) visit(r)
  for (const id of Object.keys(forest.nodes)) visit(id) // any node a broken lineage left out
  return idx
}

function toMember(n: WorktreeNode): InitiativeMember {
  return {
    id: n.id,
    label: worktreeLabel(n),
    branch: n.branch,
    jiraKey: n.jiraKey,
    specsUrl: n.specsUrl,
    status: memberStatus(n),
    pr: n.pr,
    slackUrl: n.loop?.slackUrl ?? null,
    lastActiveAt: n.lastActiveAt,
    agents: n.agents
  }
}

// The group a worktree belongs to, and the Jira id (if any) that names it.
function groupOf(forest: Forest, n: WorktreeNode, mode: GroupMode): { key: string; jiraKey: string | null; anchorId: string } {
  if (mode === 'ticket') {
    return n.jiraKey ? { key: `jira:${n.jiraKey}`, jiraKey: n.jiraKey, anchorId: n.id } : { key: `solo:${n.id}`, jiraKey: null, anchorId: n.id }
  }
  const anchorId = rootOf(forest, n.id)
  const rk = forest.nodes[anchorId]?.jiraKey ?? null
  return rk ? { key: `jira:${rk}`, jiraKey: rk, anchorId } : { key: `root:${anchorId}`, jiraKey: null, anchorId }
}

function artificialLabel(anchor: WorktreeNode, mode: GroupMode): string {
  if (mode === 'activity') return anchor.repo ? `${anchor.repo} · ${anchor.branch ?? anchor.displayName}` : anchor.displayName
  return worktreeLabel(anchor)
}

function subtitle(init: Omit<Initiative, 'subtitle'>, extraKeys: string[]): string {
  const parts = [`${init.members.length} worktree${init.members.length === 1 ? '' : 's'}`]
  if (init.attention) parts.push('needs you')
  const act: string[] = []
  if (init.working) act.push(`🔵 ${init.working} working`)
  if (init.blocked) act.push(`🔴 ${init.blocked} blocked`)
  if (init.waiting) act.push(`🟠 ${init.waiting} waiting`)
  if (act.length) parts.push(act.join(' '))
  else if (init.rollup) parts.push(init.rollup.label)
  if (!init.jiraKey && extraKeys.length) parts.push(extraKeys.join(', ')) // the tickets inside an artificial box
  return parts.join('  ·  ')
}

// Pack the forest into boxes for the Boards tab, most-urgent first.
export function groupInitiatives(forest: Forest, mode: GroupMode): Initiative[] {
  const order = orderIndex(forest)
  const groups = new Map<string, { jiraKey: string | null; anchorId: string; ids: string[] }>()
  for (const n of Object.values(forest.nodes)) {
    const g = groupOf(forest, n, mode)
    const bucket = groups.get(g.key) ?? { jiraKey: g.jiraKey, anchorId: g.anchorId, ids: [] }
    bucket.ids.push(n.id)
    groups.set(g.key, bucket)
  }

  const inits: Initiative[] = []
  for (const [key, g] of groups) {
    const ids = g.ids.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
    const members = ids.map((id) => toMember(forest.nodes[id]))
    const distinctKeys = [...new Set(members.map((m) => m.jiraKey).filter((k): k is string => !!k))]
    // An artificial box with exactly one ticket inside takes its name; mixed keys stay artificial.
    const jiraKey = g.jiraKey ?? (distinctKeys.length === 1 ? distinctKeys[0] : null)
    const anchor = forest.nodes[g.anchorId]
    const statuses = members.map((m) => m.status).filter((s): s is Status => !!s)
    const rollup = statuses.reduce<Status | null>((best, s) => (!best || SEVERITY[s.tone] > SEVERITY[best.tone] ? s : best), null)
    const working = members.reduce((c, m) => c + m.agents.filter((a) => a.state === 'working').length, 0)
    const blocked = members.reduce((c, m) => c + m.agents.filter((a) => a.state === 'blocked').length, 0)
    const waiting = members.reduce((c, m) => c + m.agents.filter((a) => a.state === 'waiting').length, 0)
    const attention = rollup?.tone === 'danger'
    const specsUrl = members.find((m) => m.specsUrl)?.specsUrl ?? null
    const slackUrl = members.find((m) => m.slackUrl)?.slackUrl ?? null // the review-request thread
    const times = members.map((m) => m.lastActiveAt).filter((t): t is number => typeof t === 'number')
    const lastActiveAt = times.length > 0 ? Math.max(...times) : null
    const base = { key, jiraKey, specsUrl, slackUrl, lastActiveAt, label: jiraKey ?? artificialLabel(anchor, mode), rollup, attention, working, blocked, waiting, members }
    inits.push({ ...base, subtitle: subtitle(base, jiraKey ? distinctKeys.filter((k) => k !== jiraKey) : distinctKeys) })
  }

  // Most-recently-active boxes first (what you just touched floats up), then urgency, then the
  // busiest, then alphabetical. A box with no timestamp sorts after any that has one.
  const sev = (i: Initiative) => (i.rollup ? SEVERITY[i.rollup.tone] : -1)
  inits.sort(
    (a, b) =>
      (b.lastActiveAt ?? -1) - (a.lastActiveAt ?? -1) ||
      sev(b) - sev(a) ||
      b.working - a.working ||
      a.label.localeCompare(b.label)
  )
  return inits
}

// How long after its last activity a box with no live agent still counts as "awake" (recently
// worked). A chat agent reads `done` the moment it stops replying, so recency — not the live state —
// is what marks a box you are actively working.
export const AWAKE_WINDOW_MS = 60 * 60 * 1000

// A box is "awake" when an agent is live on it, it needs a human, or it was active within the window
// (so a box you just worked — whose agent already flipped to `done` — still counts). `now` is the
// forest's build time. Anything else — only old finished agents, or a quiet PR — is "sleeping".
export function isAwake(init: Initiative, now: number): boolean {
  if (init.working + init.blocked + init.waiting > 0 || init.attention) return true
  return init.lastActiveAt != null && now - init.lastActiveAt < AWAKE_WINDOW_MS
}

// Whether a box is a real activity worth a card: it has an agent, a PR, lineage, or a Jira key. A
// bare idle checkout (a repo sitting on `main` with none of those) is noise and is left off Boards.
export function isActivityBox(init: Initiative): boolean {
  return (
    init.members.length > 1 ||
    init.jiraKey != null ||
    init.members.some((m) => m.agents.length > 0 || m.pr != null)
  )
}
