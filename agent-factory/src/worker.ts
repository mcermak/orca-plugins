// Agent Factory's worker. Orca starts it on the panel's first plugin.request and transpiles this
// file when it loads (no build step). Like agent-hierarchy, it shells out to the `orca` CLI because
// the plugin host API exposes workspaces and agents but not the worktree lineage (parent/child);
// only `orca worktree list --json` carries `parentWorktreeId` / `childWorktreeIds`. On top of that it
// enriches each unit with its PR (gh) and finish-task loop state, folds the forest into delivery
// pipelines, and — the control surface — nudges or peeks at an agent's terminal, and notifies on
// stage transitions it notices between reads.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Factory, WorktreeNode } from './protocol.ts'
import { buildForest, jiraKeyFromText, loopFromState, ownerRepoFromUrl, prFromGh, SPECS_REPO } from './forest.ts'
import { buildRoots, detectTransitions, snapshotRoots, STAGE_META, type StageSnapshot } from './pipeline.ts'

// `node:*` has no types under the plugin tsconfig; the worker runs in real Node, so these resolve.
// Non-literal specifiers keep tsc from trying (and failing) to resolve the builtins' types.
async function builtin(name: string): Promise<any> {
  return import(name)
}

// Run a CLI and parse its JSON stdout. Throws on a non-zero exit (e.g. `gh` when no PR exists).
async function runJson(cmd: string, args: string[], cwd?: string): Promise<any> {
  const cp = await builtin('node:child_process')
  const stdout: string = await new Promise((resolve, reject) => {
    cp.execFile(
      cmd,
      args,
      { cwd, timeout: 20000, maxBuffer: 64 * 1024 * 1024 },
      (err: unknown, out: string, errOut: string) =>
        err ? reject(new Error(`${err}: ${errOut}`)) : resolve(out)
    )
  })
  return JSON.parse(stdout)
}

const runOrca = (args: string[]) => runJson('orca', args)

// Enrich up to this many worktrees with gh/PR + loop state, to bound subprocess fan-out.
const ENRICH_CAP = 40
// Cap how many desktop notifications one read fires, so a big catch-up never floods.
const MAX_NOTIFY = 4

// The filesystem path of a worktree id (`<repoId>::<absolutePath>`).
function worktreePath(id: string): string {
  const i = id.indexOf('::')
  return i >= 0 ? id.slice(i + 2) : id
}

// ---- Specs initiative index: Jira key -> the CloudTalk-io/specs initiative folder ----
const SPECS_TTL_MS = 5 * 60 * 1000
let specsIndex: { at: number; byKey: Map<string, string> } | null = null

async function specsInitiativeIndex(): Promise<Map<string, string>> {
  if (specsIndex && Date.now() - specsIndex.at < SPECS_TTL_MS) return specsIndex.byKey
  const byKey = new Map<string, string>()
  try {
    const rows: any[] = await runJson('gh', ['api', `repos/${SPECS_REPO}/contents/initiatives`])
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.type !== 'dir' || typeof row.name !== 'string') continue
      const key = jiraKeyFromText(row.name)
      if (key && !byKey.has(key)) byKey.set(key, row.name)
    }
  } catch {
    // gh missing, not authed, or offline: no auto specs links this round.
  }
  specsIndex = { at: Date.now(), byKey }
  return byKey
}

async function resolveSpecs(nodes: WorktreeNode[]): Promise<void> {
  if (!nodes.some((n) => n.jiraKey)) return
  const byKey = await specsInitiativeIndex()
  if (byKey.size === 0) return
  for (const n of nodes) {
    const folder = n.jiraKey ? byKey.get(n.jiraKey) : undefined
    if (folder) n.specsUrl = `https://github.com/${SPECS_REPO}/tree/main/initiatives/${encodeURIComponent(folder)}`
  }
}

// Attach the open PR (via gh, run in the worktree) and the finish-task loop state (via its state.json).
async function enrich(node: WorktreeNode, home: string): Promise<void> {
  const cwd = worktreePath(node.id)
  const ref = node.linkedPR != null ? [String(node.linkedPR)] : []
  let raw: any
  try {
    raw = await runJson(
      'gh',
      ['pr', 'view', ...ref, '--json', 'number,url,state,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup,reviews,title'],
      cwd
    )
  } catch {
    return // no PR for this branch, or gh unavailable here
  }
  node.pr = prFromGh(raw)
  if (!node.jiraKey) node.jiraKey = jiraKeyFromText(raw.title)

  const or = ownerRepoFromUrl(raw.url)
  if (!or) return
  try {
    const fs = await builtin('node:fs/promises')
    const statePath = `${home}/.claude/finish-task/${or.owner}__${or.name}/${raw.number}/state.json`
    const txt: string = await fs.readFile(statePath, 'utf8')
    node.loop = loopFromState(JSON.parse(txt))
  } catch {
    // no finish-task loop for this PR; PR info alone still shows.
  }
}

// Resolve the terminal of an agent in a worktree: match the session id when given, else the first
// agent that has a terminal. Returns null when nothing is resolvable (e.g. a chat agent, no pane).
async function resolveTerminal(
  orca: OrcaWorkerApi,
  worktreeId: string,
  sessionId?: string
): Promise<string | null> {
  const listed = await orca.host.call('agents.list', { workspaceId: worktreeId })
  if (sessionId) {
    const match = listed.agents.find((a) => a.sessionId === sessionId)
    if (match?.terminalId) return match.terminalId
  }
  return listed.agents.find((a) => a.terminalId)?.terminalId ?? null
}

// The worker holds the previous stage snapshot across reads, so it can tell what changed. It resets
// if the worker restarts — the first read after that announces nothing (detectTransitions sees null).
let prevSnapshot: StageSnapshot | null = null

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('navigate.focus', async ({ worktreeId, sessionId }) => {
    try {
      if (sessionId) {
        const listed = await orca.host.call('agents.list', { workspaceId: worktreeId })
        const match = listed.agents.find((a) => a.sessionId === sessionId)
        if (match?.terminalId) {
          const focus = await orca.host.call('terminal.focus', { terminalId: match.terminalId })
          if (focus.focused) return { ok: true, via: 'terminal' as const }
        }
      }
      await orca.host.call('workspace.open', { workspaceId: worktreeId })
      return { ok: true, via: 'workspace' as const }
    } catch (e) {
      return { ok: false, via: 'none' as const, error: String(e).slice(0, 200) }
    }
  })

  // Nudge a stuck agent: type a short message into its terminal and press Enter. A real write to the
  // agent, so the panel only calls it on an explicit button press.
  orca.panels.handle('agent.nudge', async ({ worktreeId, sessionId, text }) => {
    const body = (text ?? '').trim()
    if (!body) return { sent: false, error: 'Empty nudge.' }
    try {
      const terminalId = await resolveTerminal(orca, worktreeId, sessionId)
      if (!terminalId) return { sent: false, error: 'No terminal to nudge (no running agent here).' }
      const res = await orca.host.call('terminal.sendText', { terminalId, text: body, enter: true })
      return { sent: !!res.accepted, terminalId }
    } catch (e) {
      return { sent: false, error: String(e).slice(0, 200) }
    }
  })

  // Peek at the tail of an agent's terminal, read-only, so you can see where a stage is stuck.
  orca.panels.handle('agent.tail', async ({ worktreeId, sessionId, maxLines }) => {
    try {
      const terminalId = await resolveTerminal(orca, worktreeId, sessionId)
      if (!terminalId) return { lines: [], error: 'No terminal to read (no running agent here).' }
      const res = await orca.host.call('terminal.read', { terminalId, maxLines: maxLines ?? 40 })
      return { lines: res.lines, terminalId }
    } catch (e) {
      return { lines: [], error: String(e).slice(0, 200) }
    }
  })

  orca.panels.handle('factory.get', async (): Promise<Factory> => {
    try {
      const [wtRes, agRes, os] = await Promise.all([
        runOrca(['worktree', 'list', '--json']),
        runOrca(['agent', 'list', '--json']),
        builtin('node:os')
      ])
      const forest = buildForest(wtRes?.result?.worktrees ?? [], agRes?.result?.agents ?? [], Date.now())

      const home: string = os.homedir()
      const candidates = Object.values(forest.nodes)
        .filter((n) => n.linkedPR != null || n.agents.length > 0)
        .slice(0, ENRICH_CAP)
      await Promise.all(candidates.map((n) => enrich(n, home)))
      await resolveSpecs(Object.values(forest.nodes))

      const roots = buildRoots(forest)
      const transitions = detectTransitions(prevSnapshot, roots)
      prevSnapshot = snapshotRoots(roots)
      void notify(orca, roots, transitions)

      return {
        roots,
        generatedAt: forest.generatedAt,
        stats: forest.stats,
        transitions
      }
    } catch (e) {
      return {
        roots: [],
        generatedAt: Date.now(),
        stats: { worktrees: 0, agents: 0, roots: 0, withLineage: 0 },
        transitions: [],
        error: String(e).slice(0, 400)
      }
    }
  })
}

// Fire a desktop notification per notable transition (bounded), best-effort. The reason for a block
// comes from the root itself, which detectTransitions does not carry.
async function notify(orca: OrcaWorkerApi, roots: Factory['roots'], transitions: Factory['transitions']): Promise<void> {
  if (transitions.length === 0 || !orca.host.has('notifications.show')) return
  for (const t of transitions.slice(0, MAX_NOTIFY)) {
    const root = roots.find((r) => r.key === t.rootKey)
    let body: string
    if (t.kind === 'blocked') body = `${t.label}: blocked${root?.blockReason ? ` — ${root.blockReason}` : ''}`
    else if (t.kind === 'unblocked') body = `${t.label}: unblocked → ${STAGE_META[t.to as keyof typeof STAGE_META].label}`
    else if (t.kind === 'done') body = `${t.label}: reached Done ✓`
    else body = `${t.label}: ${STAGE_META[t.from as keyof typeof STAGE_META].label} → ${STAGE_META[t.to as keyof typeof STAGE_META].label}`
    try {
      await orca.host.call('notifications.show', { title: 'Agent Factory', body })
    } catch {
      // notifications are best-effort; a refusal or missing permission never fails the read.
    }
  }
}
