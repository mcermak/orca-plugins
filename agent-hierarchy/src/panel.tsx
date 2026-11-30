// Agent Hierarchy panel: renders the worktree/agent forest the worker builds, and reloads itself
// when Orca reports a workspace or agent change. Components panels have no DOM and no hooks; state
// lives in atoms and all writes happen in handlers or setup (never while rendering).
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  shell,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Tree,
  type IconName,
  type OrcaNode,
  type PanelContext,
  type TreeItem
} from 'orca'
import { agentStateDot, deriveStatus, groupInitiatives, isActivityBox, isAwake, prStatus, specsSearchUrl, toneDot } from './forest.ts'
import type { GroupMode, Initiative, InitiativeMember, StatusTone } from './forest.ts'
import type { Forest, WorktreeNode } from './protocol.ts'

// CloudTalk's Jira cloud; an issue key opens at /browse/<KEY>.
const JIRA_BASE = 'https://cloudtalk.atlassian.net/browse/'

const forestAtom = atom<Forest | null>('forest', null)
const loadingAtom = atom('loading', false)
const errorAtom = atom<string | null>('error', null)
const noteAtom = atom<string | null>('note', null)
const filterAtom = atom<'active' | 'all'>('filter', 'active', { persist: 'storage' })
const expandedAtom = atom<readonly string[]>('expanded', [], { persist: 'storage' })
const selectedAtom = atom<string | null>('selected', null, { persist: 'plugin' })
// Boards tab: which visualization tab is open, how its boxes group, and which boxes are expanded.
const viewAtom = atom<'tree' | 'boards'>('view', 'tree', { persist: 'storage' })
const groupModeAtom = atom<GroupMode>('groupMode', 'activity', { persist: 'storage' })
const openInitiativesAtom = atom<readonly string[]>('openInitiatives', [], { persist: 'storage' })
// A manual box order (by stable doc key). Empty = the automatic urgency sort.
const boardOrderAtom = atom<readonly string[]>('boardOrder', [], { persist: 'storage' })
// A manual order of the worktree rows inside a box: doc key -> ordered member (worktree) ids.
const memberOrderAtom = atom<Record<string, readonly string[]>>('memberOrder', {}, { persist: 'storage' })
// What to do with sleeping (no live agent, not needing a human) boxes: float the awake ones on top,
// drop the sleepers entirely, or leave the order alone.
type SleepMode = 'sink' | 'hide' | 'show'
const sleepModeAtom = atom<SleepMode>('sleepMode', 'sink', { persist: 'storage' })
// Custom groups: a box's doc key -> a user-chosen group name, so related tickets with different Jira
// ids can be gathered under one umbrella. The add-group form tracks which box is naming a new group.
const clusterOfAtom = atom<Record<string, string>>('clusterOf', {}, { persist: 'storage' })
const groupingBoxAtom = atom<string | null>('groupingBox', null)
const groupDraftAtom = atom('groupDraft', '')

// Manual documentation links the user attaches to a box, kept in the plugin's own storage keyed by
// the initiative key (so a Jira box's links follow the ticket across repos and the grouping toggle).
type DocLink = { label: string; url: string }
const docLinksAtom = atom<Record<string, DocLink[]>>('docLinks', {}, { persist: 'storage' })
// The add-link form: which box it is open on, and its in-progress fields (this run only).
const addingLinkAtom = atom<string | null>('addingLink', null)
const draftUrlAtom = atom('draftUrl', '')
const draftLabelAtom = atom('draftLabel', '')
const draftErrorAtom = atom<string | null>('draftError', null)

async function load(): Promise<void> {
  set(loadingAtom, true)
  try {
    const forest = await plugin.request('hierarchy.get')
    set(forestAtom, forest)
    set(errorAtom, forest.error ?? null)
  } catch (e) {
    set(errorAtom, String((e as Error)?.message ?? e))
  } finally {
    set(loadingAtom, false)
  }
}

// A tree key -> what the worker needs to focus it. `wt:<id>` is a worktree; `ag:<sessionId>` is an
// agent, whose worktree we find by scanning the forest.
function keyToTarget(key: string, forest: Forest): { worktreeId: string; sessionId?: string } | null {
  if (key.startsWith('wt:')) return { worktreeId: key.slice(3) }
  if (key.startsWith('ag:')) {
    const sessionId = key.slice(3)
    for (const node of Object.values(forest.nodes)) {
      if (node.agents.some((a) => a.sessionId === sessionId)) return { worktreeId: node.id, sessionId }
    }
  }
  return null
}

async function navigate(target: { worktreeId: string; sessionId?: string }): Promise<void> {
  set(noteAtom, null)
  try {
    const res = await plugin.request('navigate.focus', target)
    if (!res.ok) set(noteAtom, res.error ?? 'Could not navigate to that agent.')
  } catch (e) {
    set(noteAtom, String((e as Error)?.message ?? e))
  }
}

// Debounce the burst of events Orca fires as agents start/stop.
let reloadTimer: ReturnType<typeof setTimeout> | undefined
function scheduleReload(): void {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => void load(), 250)
}

export function setup(ctx: PanelContext): void {
  void load()
  ctx.subscriptions.push(on('agent.status.changed', scheduleReload))
  ctx.subscriptions.push(on('workspace.changed', scheduleReload))
}

function nodeLabel(n: WorktreeNode): string {
  return n.repo && n.repo !== n.displayName ? `${n.repo} / ${n.displayName}` : n.displayName
}

function worktreeDescription(n: WorktreeNode): string {
  const prNum = n.pr?.number ?? n.linkedPR
  // Lead with the PR status (the thing to read on the first level), then the loop, then branch.
  const bits: string[] = [`PR: ${prStatus(n).label}`]
  const loop = deriveStatus(n)
  if (loop && n.loop) bits.push(loop.label) // loop phase, only when a finish-task loop exists
  if (prNum) bits.push(`#${prNum}`)
  if (n.branch) bits.push(n.branch)
  if (n.host && n.host !== 'local') bits.push(n.host)
  return bits.join('  ·  ')
}

// A selected tree key -> its worktree (an agent leaf resolves to the worktree it runs in).
function selectedWorktree(key: string | null, forest: Forest): WorktreeNode | null {
  if (!key) return null
  if (key.startsWith('wt:')) return forest.nodes[key.slice(3)] ?? null
  if (key.startsWith('ag:')) {
    const sessionId = key.slice(3)
    for (const n of Object.values(forest.nodes)) {
      if (n.agents.some((a) => a.sessionId === sessionId)) return n
    }
  }
  return null
}

const DECISION_LABEL: Record<string, string> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  REVIEW_REQUIRED: 'Review required'
}

function renderDetail(n: WorktreeNode) {
  const status = deriveStatus(n)
  const pstat = prStatus(n)
  const { pr, loop } = n
  return (
    <Card title={nodeLabel(n)} description={n.branch ?? undefined}>
      <Stack gap="sm">
        {n.jiraKey || n.specsUrl ? (
          <Row gap="xs" wrap>
            {n.jiraKey ? (
              <Button icon="open-external" variant="ghost" size="sm" onPress={() => openUrl(JIRA_BASE + n.jiraKey)}>
                {n.jiraKey}
              </Button>
            ) : null}
            {n.specsUrl ? (
              <Button icon="book" variant="ghost" size="sm" onPress={() => openUrl(n.specsUrl as string)}>
                Specs
              </Button>
            ) : null}
          </Row>
        ) : null}
        <Row gap="xs" wrap>
          <Badge tone={pstat.tone}>{`PR: ${pstat.label}`}</Badge>
          {status ? <Badge tone={status.tone}>{status.label}</Badge> : null}
        </Row>
        {pr ? (
          <Stack gap="xs">
            <KeyValue
              items={[
                { label: 'PR', value: `#${pr.number} · ${pr.state}${pr.isDraft ? ' · draft' : ''}` },
                ...(pr.reviewDecision ? [{ label: 'Review', value: DECISION_LABEL[pr.reviewDecision] ?? pr.reviewDecision }] : []),
                ...(pr.mergeable ? [{ label: 'Mergeable', value: pr.mergeable }] : []),
                ...(pr.checks ? [{ label: 'CI', value: `${pr.checks.passed}✓  ${pr.checks.failed}✗  ${pr.checks.pending}…` }] : [])
              ]}
            />
            <Row>
              <Button icon="open-external" variant="outline" size="sm" onPress={() => shell.openExternal(pr.url)}>
                Open PR
              </Button>
            </Row>
          </Stack>
        ) : null}
        {loop ? (
          <Stack gap="xs">
            <Text size="xs" muted>
              {`Loop: ${loop.phase}${loop.parkedFrom ? ` (from ${loop.parkedFrom})` : ''} · rabbit ${loop.rabbitRounds} · review ${loop.reviewCycles}${loop.needsHuman ? ` · ${loop.needsHuman} need human` : ''}`}
            </Text>
            {loop.reviewRequestedAt ? (
              <Row gap="xs" align="center">
                <Text size="xs" muted>Review requested</Text>
                <RelativeTime at={Date.parse(loop.reviewRequestedAt)} muted />
              </Row>
            ) : null}
            {loop.slackUrl ? (
              <Row>
                <Button icon="open-external" variant="outline" size="sm" onPress={() => shell.openExternal(loop.slackUrl as string)}>
                  Open Slack thread
                </Button>
              </Row>
            ) : null}
          </Stack>
        ) : null}
        {!pr && !loop ? <Text size="xs" muted>No PR for this branch.</Text> : null}
      </Stack>
    </Card>
  )
}

// ---- Boards tab: one Collapsible box per initiative, with its act-on-it buttons ----

function openUrl(url: string): void {
  void shell.openExternal(url)
}

function toggleInitiative(key: string, open: boolean): void {
  const cur = read(openInitiativesAtom)
  set(openInitiativesAtom, open ? [...cur, key] : cur.filter((k) => k !== key))
}

// Move one item within the current display order and return the reordered sequence (so the first
// move freezes today's order, and later moves nudge it). Returns null when the move is out of range.
function reorder(keys: readonly string[], key: string, dir: -1 | 1): string[] | null {
  const i = keys.indexOf(key)
  const j = i + dir
  if (i < 0 || j < 0 || j >= keys.length) return null
  const next = keys.slice()
  ;[next[i], next[j]] = [next[j], next[i]]
  return next
}

function moveBox(keys: readonly string[], key: string, dir: -1 | 1): void {
  const next = reorder(keys, key, dir)
  if (next) set(boardOrderAtom, next)
}

// Reorder the worktree rows inside one box, keyed by its doc key.
function moveMember(dk: string, ids: readonly string[], id: string, dir: -1 | 1): void {
  const next = reorder(ids, id, dir)
  if (next) set(memberOrderAtom, { ...read(memberOrderAtom), [dk]: next })
}
function resetMemberOrder(dk: string): void {
  const all = { ...read(memberOrderAtom) }
  delete all[dk]
  set(memberOrderAtom, all)
}
// Apply a saved member order: placed rows first, the rest keep their natural (lineage) order below.
function orderMembers(members: InitiativeMember[], order: readonly string[]): InitiativeMember[] {
  if (order.length === 0) return members
  const pos = new Map(order.map((k, i) => [k, i]))
  return members.slice().sort((a, b) => (pos.get(a.id) ?? Infinity) - (pos.get(b.id) ?? Infinity))
}

// shell.openExternal only opens http(s)/mailto, so reject anything else before storing it.
function isHttpUrl(u: string): boolean {
  return /^https?:\/\/\S+$/i.test(u)
}
// A short default label from the URL's host (`https://www.notion.so/…` -> `notion.so`).
function hostLabel(u: string): string {
  return u.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/?#]/)[0] || u
}

function openAddForm(key: string): void {
  set(addingLinkAtom, key)
  set(draftUrlAtom, '')
  set(draftLabelAtom, '')
  set(draftErrorAtom, null)
}
function closeAddForm(): void {
  set(addingLinkAtom, null)
  set(draftErrorAtom, null)
}
function addDocLink(key: string): void {
  const url = read(draftUrlAtom).trim()
  if (!isHttpUrl(url)) {
    set(draftErrorAtom, 'Enter a full http(s) URL.')
    return
  }
  const label = read(draftLabelAtom).trim() || hostLabel(url)
  const all = read(docLinksAtom)
  set(docLinksAtom, { ...all, [key]: [...(all[key] ?? []), { label, url }] })
  closeAddForm()
}
function removeDocLink(key: string, index: number): void {
  const all = read(docLinksAtom)
  const next = (all[key] ?? []).filter((_, i) => i !== index)
  const copy = { ...all }
  if (next.length > 0) copy[key] = next
  else delete copy[key]
  set(docLinksAtom, copy)
}

// Where a box's manual links are stored: its Jira id when it has one, so the same links show whether
// the box was formed by activity or by ticket; otherwise the (artificial) group key.
function docKey(init: Initiative): string {
  return init.jiraKey ? `jira:${init.jiraKey}` : init.key
}

// The references row for a box: its Jira, the auto-resolved specs doc (else a specs search), the
// manual links, and the form to add one.
function renderRefs(init: Initiative): OrcaNode {
  const dk = docKey(init)
  const links = read(docLinksAtom)[dk] ?? []
  const adding = read(addingLinkAtom) === dk
  const customRows = (read(memberOrderAtom)[dk] ?? []).length > 0
  const namingGroup = read(groupingBoxAtom) === dk
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap align="center">
        {init.jiraKey ? (
          <Button icon="open-external" variant="outline" size="sm" onPress={() => openUrl(JIRA_BASE + init.jiraKey)}>
            {init.jiraKey}
          </Button>
        ) : null}
        {init.specsUrl ? (
          <Button icon="book" variant="outline" size="sm" tooltip="Open the specs initiative" onPress={() => openUrl(init.specsUrl as string)}>
            Specs
          </Button>
        ) : init.jiraKey ? (
          <Button icon="search" variant="ghost" size="sm" tooltip="No initiative found — search the specs repo" onPress={() => openUrl(specsSearchUrl(init.jiraKey as string))}>
            Search specs
          </Button>
        ) : null}
        {init.slackUrl ? (
          <Button icon="bell" variant="outline" size="sm" tooltip="Open the finish-task review-request Slack thread" onPress={() => openUrl(init.slackUrl as string)}>
            Slack review
          </Button>
        ) : null}
        {links.map((l, i) => (
          <Row key={`${i}:${l.url}`} gap="none" align="center">
            <Button icon="link" variant="ghost" size="sm" tooltip={l.url} onPress={() => openUrl(l.url)}>
              {l.label}
            </Button>
            <IconButton icon="close" label={`Remove ${l.label}`} variant="ghost" size="sm" onPress={() => removeDocLink(dk, i)} />
          </Row>
        ))}
        <Button icon="add" variant="ghost" size="sm" onPress={() => openAddForm(dk)}>
          link
        </Button>
        {renderGroupRef(init)}
        {customRows ? (
          <Button icon="refresh" variant="ghost" size="sm" tooltip="Reset the worktree order in this box" onPress={() => resetMemberOrder(dk)}>
            Reset rows
          </Button>
        ) : null}
      </Row>
      {namingGroup ? renderGroupForm(init) : null}
      {adding ? (
        <Box border radius="md" padding="sm" gap="xs">
          <Input
            label="Link URL"
            value={read(draftUrlAtom)}
            placeholder="https://…  (Notion, Google Doc, Confluence…)"
            onChange={(v) => set(draftUrlAtom, v)}
            onSubmit={() => addDocLink(dk)}
          />
          <Input
            label="Label (optional)"
            value={read(draftLabelAtom)}
            placeholder="Design doc"
            onChange={(v) => set(draftLabelAtom, v)}
            onSubmit={() => addDocLink(dk)}
          />
          {read(draftErrorAtom) ? <Text tone="danger" size="xs">{read(draftErrorAtom) as string}</Text> : null}
          <Row gap="xs">
            <Button icon="check" variant="solid" size="sm" onPress={() => addDocLink(dk)}>
              Add
            </Button>
            <Button variant="ghost" size="sm" onPress={closeAddForm}>
              Cancel
            </Button>
          </Row>
        </Box>
      ) : null}
    </Stack>
  )
}

type MoveControls = { up: boolean; down: boolean; onUp: () => void; onDown: () => void } | null

// One worktree row inside a box: its status and (optional) move controls, then the buttons to open
// its PR / Slack / Jira / jump to it.
function renderMember(m: InitiativeMember, init: Initiative, controls: MoveControls): OrcaNode {
  const prState = m.pr ? `#${m.pr.number} · ${m.pr.state}${m.pr.isDraft ? ' · draft' : ''}` : null
  const meta = [m.branch, prState].filter(Boolean).join('  ·  ')
  return (
    <Box border radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center" gap="sm">
        <Row gap="xs" align="center" wrap>
          {m.status ? <Badge tone={m.status.tone}>{m.status.label}</Badge> : null}
          <Text weight="medium" truncate>{m.label}</Text>
        </Row>
        {controls ? (
          <Row gap="none" align="center">
            <IconButton icon="upload" label={`Move up: ${m.label}`} tooltip="Move up" variant="ghost" size="sm" disabled={!controls.up} onPress={controls.onUp} />
            <IconButton icon="download" label={`Move down: ${m.label}`} tooltip="Move down" variant="ghost" size="sm" disabled={!controls.down} onPress={controls.onDown} />
          </Row>
        ) : null}
      </Row>
      {meta ? <Text size="xs" muted>{meta}</Text> : null}
      <Row gap="xs" wrap>
        {m.pr ? (
          <Button icon="open-external" variant="ghost" size="sm" onPress={() => openUrl((m.pr as { url: string }).url)}>
            {`PR #${m.pr.number}`}
          </Button>
        ) : null}
        {m.slackUrl ? (
          <Button icon="open-external" variant="ghost" size="sm" onPress={() => openUrl(m.slackUrl as string)}>
            Slack
          </Button>
        ) : null}
        {m.jiraKey && m.jiraKey !== init.jiraKey ? (
          <Button icon="open-external" variant="ghost" size="sm" onPress={() => openUrl(JIRA_BASE + m.jiraKey)}>
            {m.jiraKey}
          </Button>
        ) : null}
        {m.agents.length > 0 ? (
          m.agents.map((a) => (
            <Button
              icon="bot"
              variant="ghost"
              size="sm"
              tooltip={`${a.title ?? a.agent ?? 'agent'} · ${a.state} — jump to it`}
              onPress={() => void navigate({ worktreeId: m.id, sessionId: a.sessionId })}
            >
              {`${agentStateDot(a.state)} ${a.title ?? a.agent ?? 'agent'}`}
            </Button>
          ))
        ) : (
          <Button icon="next" variant="ghost" size="sm" onPress={() => void navigate({ worktreeId: m.id })}>
            Open workspace
          </Button>
        )}
      </Row>
    </Box>
  )
}

// The worktree rows of a box, in the saved manual order if any, each with its move controls.
function renderMembers(init: Initiative): OrcaNode {
  const dk = docKey(init)
  const members = orderMembers(init.members, read(memberOrderAtom)[dk] ?? [])
  const ids = members.map((m) => m.id) // the current row order, captured for the move controls
  return (
    <Stack gap="xs">
      {members.map((m, i) => (
        <Box key={m.id}>
          {renderMember(
            m,
            init,
            members.length > 1
              ? {
                  up: i > 0,
                  down: i < members.length - 1,
                  onUp: () => moveMember(dk, ids, m.id, -1),
                  onDown: () => moveMember(dk, ids, m.id, 1)
                }
              : null
          )}
        </Box>
      ))}
    </Stack>
  )
}

function renderInitiative(init: Initiative, open: boolean): OrcaNode {
  const dot = init.rollup ? toneDot(init.rollup.tone) : '⚪'
  return (
    <Collapsible
      title={`${dot} ${init.label}`}
      description={init.subtitle}
      open={open}
      onChange={(isOpen) => toggleInitiative(init.key, isOpen)}
    >
      <Stack gap="sm">
        {renderRefs(init)}
        {renderMembers(init)}
      </Stack>
    </Collapsible>
  )
}

// Apply the user's manual box order (if any): placed boxes first in their order, the rest keep the
// automatic urgency sort below (Array.sort is stable, so unplaced boxes keep their relative order).
function orderedInitiatives(inits: Initiative[], order: readonly string[]): Initiative[] {
  if (order.length === 0) return inits
  const pos = new Map(order.map((k, i) => [k, i]))
  return inits
    .slice()
    .sort((a, b) => (pos.get(docKey(a)) ?? Infinity) - (pos.get(docKey(b)) ?? Infinity))
}

// Float awake boxes above sleeping ones (stable, so each keeps its incoming order), drop the
// sleepers, or leave the order untouched. `now` is the forest's build time.
function arrangeBySleep(inits: Initiative[], mode: SleepMode, now: number): Initiative[] {
  if (mode === 'show') return inits
  const awake = inits.filter((i) => isAwake(i, now))
  if (mode === 'hide') return awake
  return [...awake, ...inits.filter((i) => !isAwake(i, now))]
}

// ---- Custom groups: gather related boxes (different Jira ids) under one umbrella ----

function clusterNames(clusterOf: Record<string, string>): string[] {
  return [...new Set(Object.values(clusterOf))].sort((a, b) => a.localeCompare(b))
}
function assignCluster(dk: string, name: string): void {
  set(clusterOfAtom, { ...read(clusterOfAtom), [dk]: name })
}
function clearCluster(dk: string): void {
  const all = { ...read(clusterOfAtom) }
  delete all[dk]
  set(clusterOfAtom, all)
}
function dissolveCluster(name: string): void {
  const all = read(clusterOfAtom)
  set(clusterOfAtom, Object.fromEntries(Object.entries(all).filter(([, v]) => v !== name)))
}
function openGroupForm(dk: string): void {
  set(groupingBoxAtom, dk)
  set(groupDraftAtom, '')
}
function addGroup(dk: string): void {
  const name = read(groupDraftAtom).trim()
  if (!name) return
  assignCluster(dk, name)
  set(groupingBoxAtom, null)
}

// The worst status tone across a group's boxes, for its header dot.
const TONE_ORDER: StatusTone[] = ['danger', 'warning', 'accent', 'success', 'neutral']
function clusterTone(boxes: Initiative[]): StatusTone {
  return TONE_ORDER.find((t) => boxes.some((b) => b.rollup?.tone === t)) ?? 'neutral'
}

// Lay out the ordered boxes into top-level items: a grouped box pulls its whole group together at
// its first appearance; everything else stays an individual box, so the computed order is kept.
type BoardItem = { kind: 'box'; init: Initiative } | { kind: 'group'; name: string; boxes: Initiative[] }
function buildClusterLayout(inits: Initiative[], clusterOf: Record<string, string>): BoardItem[] {
  const seen = new Set<string>()
  const items: BoardItem[] = []
  for (const init of inits) {
    const name = clusterOf[docKey(init)]
    if (!name) {
      items.push({ kind: 'box', init })
    } else if (!seen.has(name)) {
      seen.add(name)
      items.push({ kind: 'group', name, boxes: inits.filter((i) => clusterOf[docKey(i)] === name) })
    }
  }
  return items
}

// The group affordance for the references row: a small chip + ✕ when grouped, else a "group"
// button; clicking either opens an inline picker (existing groups to join, or name a new one).
function renderGroupRef(init: Initiative): OrcaNode {
  const dk = docKey(init)
  const group = read(clusterOfAtom)[dk] ?? null
  return group ? (
    <Row gap="none" align="center">
      <Button icon="layers" variant="ghost" size="sm" tooltip="Change group" onPress={() => openGroupForm(dk)}>{group}</Button>
      <IconButton icon="close" label={`Remove from group ${group}`} variant="ghost" size="sm" onPress={() => clearCluster(dk)} />
    </Row>
  ) : (
    <Button icon="layers" variant="ghost" size="sm" tooltip="Add this box to a group" onPress={() => openGroupForm(dk)}>group</Button>
  )
}

// The inline group picker shown under the references row while naming/choosing a group for a box.
function renderGroupForm(init: Initiative): OrcaNode {
  const dk = docKey(init)
  const names = clusterNames(read(clusterOfAtom)).filter((n) => n !== read(clusterOfAtom)[dk])
  return (
    <Box border radius="md" padding="sm" gap="xs">
      {names.length > 0 ? (
        <Row gap="xs" wrap align="center">
          <Text size="xs" muted>Add to:</Text>
          {names.map((n) => (
            <Button key={n} icon="layers" variant="outline" size="sm" onPress={() => { assignCluster(dk, n); set(groupingBoxAtom, null) }}>{n}</Button>
          ))}
        </Row>
      ) : null}
      <Row gap="xs" align="center" wrap>
        <Input
          label="New group name"
          labelHidden
          value={read(groupDraftAtom)}
          placeholder="New group (e.g. Record logging epic)"
          onChange={(v) => set(groupDraftAtom, v)}
          onSubmit={() => addGroup(dk)}
        />
        <Button icon="check" variant="solid" size="sm" onPress={() => addGroup(dk)}>Add</Button>
        <Button variant="ghost" size="sm" onPress={() => set(groupingBoxAtom, null)}>Cancel</Button>
      </Row>
    </Box>
  )
}

// One box plus the move controls above it (up/down). Group assignment lives in the references row.
function renderBoxItem(init: Initiative, keys: readonly string[], open: readonly string[], movable: boolean): OrcaNode {
  const i = keys.indexOf(docKey(init))
  return (
    <Stack key={init.key} gap="none">
      {movable ? (
        <Row justify="end" gap="none">
          <IconButton icon="upload" label={`Move up: ${init.label}`} tooltip="Move up" variant="ghost" size="sm" disabled={i <= 0} onPress={() => moveBox(keys, docKey(init), -1)} />
          <IconButton icon="download" label={`Move down: ${init.label}`} tooltip="Move down" variant="ghost" size="sm" disabled={i < 0 || i >= keys.length - 1} onPress={() => moveBox(keys, docKey(init), 1)} />
        </Row>
      ) : null}
      {renderInitiative(init, open.includes(init.key))}
    </Stack>
  )
}

function renderBoards(forest: Forest, mode: GroupMode, open: readonly string[], order: readonly string[], sleep: SleepMode): OrcaNode {
  // Boards only cards real activities (an agent, a PR, lineage or a Jira key) — not every idle checkout.
  const relevant = groupInitiatives(forest, mode).filter(isActivityBox)
  const all = orderedInitiatives(relevant, order)
  const inits = arrangeBySleep(all, sleep, forest.generatedAt)
  const keys = inits.map(docKey) // the current display order, captured for the move controls
  const hidden = all.length - inits.length // sleepers dropped in 'hide' mode
  const control = (
    <Row justify="between" align="center" gap="sm" wrap>
      <Row gap="sm" align="center">
        <Text size="xs" muted>
          {`${inits.length} ${inits.length === 1 ? 'activity' : 'activities'}${hidden > 0 ? ` · ${hidden} sleeping hidden` : ''}`}
        </Text>
        {order.length > 0 ? (
          <Button icon="refresh" variant="ghost" size="sm" tooltip="Back to automatic order (most recently active first)" onPress={() => set(boardOrderAtom, [])}>
            Reset order
          </Button>
        ) : null}
      </Row>
      <Row gap="xs" align="center" wrap>
        <Select
          label="Sleeping"
          value={sleep}
          options={[
            { value: 'sink', label: 'Active on top' },
            { value: 'hide', label: 'Hide sleeping' },
            { value: 'show', label: 'Keep in place' }
          ]}
          onChange={(v) => set(sleepModeAtom, v as SleepMode)}
        />
        <Select
          label="Group by"
          value={mode}
          options={[
            { value: 'activity', label: 'By activity' },
            { value: 'ticket', label: 'By ticket' }
          ]}
          onChange={(v) => set(groupModeAtom, v as GroupMode)}
        />
      </Row>
    </Row>
  )
  if (inits.length === 0) {
    const allAsleep = all.length > 0 && sleep === 'hide'
    return (
      <Stack gap="sm">
        {control}
        <EmptyState
          title={allAsleep ? 'Every activity is sleeping' : 'Nothing to show'}
          description={
            allAsleep
              ? `All ${all.length} ${all.length === 1 ? 'activity has' : 'activities have'} no live agent. Switch Sleeping to “Keep in place” to see them.`
              : 'No worktrees to group into activities yet. Start an agent or fan a change out across repos, and the boxes will appear.'
          }
          icon="blocks"
        />
      </Stack>
    )
  }
  const movable = inits.length > 1
  const items = buildClusterLayout(inits, read(clusterOfAtom))
  return (
    <Stack gap="sm">
      {control}
      <Stack gap="sm">
        {items.map((item) =>
          item.kind === 'box' ? (
            renderBoxItem(item.init, keys, open, movable)
          ) : (
            <Box key={`group:${item.name}`} border background="muted" radius="md" padding="sm" gap="sm">
              <Row justify="between" align="center" gap="sm">
                <Row gap="xs" align="center" wrap>
                  <Text weight="semibold">{`${toneDot(clusterTone(item.boxes))} ${item.name}`}</Text>
                  <Badge>{`${item.boxes.length} ${item.boxes.length === 1 ? 'ticket' : 'tickets'}`}</Badge>
                </Row>
                <IconButton icon="close" label={`Dissolve group ${item.name}`} tooltip="Dissolve group" variant="ghost" size="sm" onPress={() => dissolveCluster(item.name)} />
              </Row>
              <Stack gap="sm">{item.boxes.map((init) => renderBoxItem(init, keys, open, movable))}</Stack>
            </Box>
          )
        )}
      </Stack>
    </Stack>
  )
}

// A worktree is worth showing in "active" mode if it runs an agent or sits in a lineage tree.
function isActive(n: WorktreeNode): boolean {
  return n.agents.length > 0 || n.childIds.length > 0 || !!n.parentId
}

function buildItem(id: string, forest: Forest, filter: 'active' | 'all'): TreeItem | null {
  const n = forest.nodes[id]
  if (!n) return null

  const childItems: TreeItem[] = []
  for (const childId of n.childIds) {
    const item = buildItem(childId, forest, filter)
    if (item) childItems.push(item)
  }

  const agentItems: TreeItem[] = n.agents.map((a) => ({
    key: `ag:${a.sessionId}`,
    label: `${agentStateDot(a.state)} ${a.title || a.agent || 'agent'}`,
    description: `${a.agent ?? 'agent'} · ${a.state}`,
    icon: 'bot' as const
  }))

  if (filter === 'active' && !isActive(n) && childItems.length === 0) return null

  const status = deriveStatus(n)
  return {
    key: `wt:${id}`,
    label: status ? `${toneDot(status.tone)} ${nodeLabel(n)}` : nodeLabel(n),
    description: worktreeDescription(n),
    icon: (status?.icon ?? 'branch') as IconName,
    children: [...agentItems, ...childItems]
  }
}

function buildItems(forest: Forest, filter: 'active' | 'all'): TreeItem[] {
  const items: TreeItem[] = []
  for (const rootId of forest.roots) {
    const item = buildItem(rootId, forest, filter)
    if (item) items.push(item)
  }
  return items
}

export default function Panel() {
  const forest = read(forestAtom)
  const loading = read(loadingAtom)
  const error = read(errorAtom)
  const note = read(noteAtom)
  const filter = read(filterAtom)
  const expanded = read(expandedAtom)
  const selected = read(selectedAtom)
  const view = read(viewAtom)
  const groupMode = read(groupModeAtom)
  const openInitiatives = read(openInitiativesAtom)
  const boardOrder = read(boardOrderAtom)
  const sleepMode = read(sleepModeAtom)

  const header = (
    <Row justify="between" align="center" gap="sm">
      <Row gap="sm" align="center">
        <Heading level={3}>Agent Hierarchy</Heading>
        {loading ? <Spinner label="Loading" labelHidden /> : null}
      </Row>
      <Button icon="refresh" variant="ghost" size="sm" tooltip="Refresh" onPress={() => void load()}>
        Refresh
      </Button>
    </Row>
  )

  if (error) {
    return (
      <Stack gap="md">
        {header}
        <Callout tone="danger" title="Could not read the hierarchy" icon="error">
          <Text>{error}</Text>
        </Callout>
      </Stack>
    )
  }

  if (!forest) {
    return (
      <Stack gap="md">
        {header}
        <Spinner label="Reading worktrees and agents…" />
      </Stack>
    )
  }

  const items = buildItems(forest, filter)
  const { stats } = forest

  const summary = (
    <Row gap="xs" align="center" wrap>
      <Badge tone="accent">{`${stats.agents} agents`}</Badge>
      <Badge>{`${stats.roots} roots`}</Badge>
      <Badge tone={stats.withLineage ? 'success' : 'neutral'}>{`${stats.withLineage} linked`}</Badge>
      <Text muted size="xs">{`${stats.worktrees} worktrees total`}</Text>
    </Row>
  )

  // The Tree tab: the lineage filter, the forest tree, and the selected node's detail card.
  const treeTab = (
    <Stack gap="md">
      <Row justify="end">
        <Select
          label="Show"
          labelHidden
          value={filter}
          options={[
            { value: 'active', label: 'Active & linked' },
            { value: 'all', label: 'All worktrees' }
          ]}
          onChange={(v) => set(filterAtom, v as 'active' | 'all')}
        />
      </Row>
      {items.length === 0 ? (
        <EmptyState
          title={filter === 'active' ? 'No active or linked trees' : 'No worktrees'}
          description={
            filter === 'active'
              ? 'Nothing is running and no parent/child worktrees exist yet. Switch to “All worktrees”, or fan a change out across repos via Orca to see the tree light up.'
              : 'Orca reported no worktrees.'
          }
          icon="blocks"
        />
      ) : (
        <Tree
          label="Worktree and agent hierarchy"
          items={items}
          expanded={expanded}
          maxHeight="none"
          onToggle={({ key, expanded: isOpen }) =>
            set(
              expandedAtom,
              isOpen ? [...read(expandedAtom), key] : read(expandedAtom).filter((k) => k !== key)
            )
          }
          onSelect={({ key }) => set(selectedAtom, key)}
          onAction={({ key }) => {
            const target = keyToTarget(key, forest)
            if (target) void navigate(target)
          }}
        />
      )}
      {selectedWorktree(selected, forest) ? renderDetail(selectedWorktree(selected, forest) as WorktreeNode) : null}
    </Stack>
  )

  return (
    <Stack gap="md">
      {header}
      {summary}
      {note ? (
        <Callout tone="warning" icon="warning">
          <Text>{note}</Text>
        </Callout>
      ) : null}
      <Tabs label="Visualization" value={view} onChange={(v) => set(viewAtom, v as 'tree' | 'boards')}>
        <Tab value="tree" label="Tree" icon="layers">
          {treeTab}
        </Tab>
        <Tab value="boards" label="Boards" icon="blocks">
          {renderBoards(forest, groupMode, openInitiatives, boardOrder, sleepMode)}
        </Tab>
      </Tabs>
    </Stack>
  )
}
