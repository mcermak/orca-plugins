// Agent Factory panel: a control surface for one unit of work. It lists the delivery-pipeline roots
// the worker builds, and for the selected root draws its pipeline stage (developing -> internal
// review -> PR draft -> CodeRabbit -> human review -> done), a blocked overlay when it is stuck, and
// per-unit controls — open the PR / Slack thread, jump to the agent, nudge a stuck agent, or peek at
// its terminal. Components panels have no DOM and no hooks; state lives in atoms and all writes
// happen in handlers or setup (never while rendering).
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  EmptyState,
  Heading,
  Input,
  KeyValue,
  List,
  ListItem,
  on,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Text,
  type IconName,
  type OrcaNode,
  type PanelContext
} from 'orca'
import { agentStateDot, toneDot } from './forest.ts'
import { STAGE_META, STAGES, stageRank } from './pipeline.ts'
import type { Factory, Root, Stage, Transition, Unit } from './protocol.ts'

// CloudTalk's Jira cloud; an issue key opens at /browse/<KEY>.
const JIRA_BASE = 'https://cloudtalk.atlassian.net/browse/'
// How often the panel re-reads while visible, so PR / CodeRabbit / review / CI changes (which fire
// no Orca agent event) still surface. Orca's own agent/workspace events reload on top of this.
const POLL_MS = 45_000

const factoryAtom = atom<Factory | null>('factory', null)
const loadingAtom = atom('loading', false)
const errorAtom = atom<string | null>('error', null)
const noteAtom = atom<string | null>('note', null)
// The selected root (single-root-at-a-time); persisted so it survives reloads.
const selectedAtom = atom<string | null>('selected', null, { persist: 'plugin' })

// The inline nudge form: which unit it is open on, its draft text, and the last send result.
const nudgingAtom = atom<string | null>('nudging', null)
const nudgeDraftAtom = atom('nudgeDraft', '')
// The terminal peek: which unit is showing its tail, the lines, and whether a read is in flight.
const tailUnitAtom = atom<string | null>('tailUnit', null)
const tailLinesAtom = atom<readonly string[]>('tailLines', [])
const tailLoadingAtom = atom('tailLoading', false)

async function load(): Promise<void> {
  set(loadingAtom, true)
  try {
    const factory = await plugin.request('factory.get')
    set(factoryAtom, factory)
    set(errorAtom, factory.error ?? null)
  } catch (e) {
    set(errorAtom, String((e as Error)?.message ?? e))
  } finally {
    set(loadingAtom, false)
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
  // A light poll while visible, so pipeline moves driven outside Orca (PR review, CodeRabbit, CI)
  // still show without a manual refresh.
  const timer = setInterval(() => {
    if (read(ctx.visible)) void load()
  }, POLL_MS)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
}

function openUrl(url: string): void {
  void shell.openExternal(url)
}

async function navigate(worktreeId: string, sessionId?: string): Promise<void> {
  set(noteAtom, null)
  try {
    const res = await plugin.request('navigate.focus', { worktreeId, sessionId })
    if (!res.ok) set(noteAtom, res.error ?? 'Could not navigate to that agent.')
  } catch (e) {
    set(noteAtom, String((e as Error)?.message ?? e))
  }
}

// The default message a nudge seeds, by the unit's stage (and whether it is stuck).
function nudgeDefault(unit: Unit): string {
  if (unit.blocked) return 'You look blocked — please continue, or tell me what you need to proceed.'
  switch (unit.stage) {
    case 'coderabbit':
      return 'Please keep addressing the CodeRabbit comments and push when the round is clean.'
    case 'internal_review':
      return 'Please continue the review/self-heal loop and open the PR when it is ready.'
    case 'human_review':
      return 'Any blocking review comments left? Please resolve them and keep the PR moving.'
    default:
      return 'Please continue.'
  }
}

function openNudge(unit: Unit): void {
  set(nudgingAtom, unit.id)
  set(nudgeDraftAtom, nudgeDefault(unit))
  set(noteAtom, null)
}
function closeNudge(): void {
  set(nudgingAtom, null)
}
async function sendNudge(unit: Unit): Promise<void> {
  const text = read(nudgeDraftAtom).trim()
  if (!text) return
  closeNudge()
  try {
    const res = await plugin.request('agent.nudge', { worktreeId: unit.id, sessionId: unit.driveSessionId ?? undefined, text })
    set(noteAtom, res.sent ? `Nudged ${unit.label}.` : res.error ?? 'Nudge not delivered.')
  } catch (e) {
    set(noteAtom, String((e as Error)?.message ?? e))
  }
  scheduleReload()
}

async function peek(unit: Unit): Promise<void> {
  set(tailUnitAtom, unit.id)
  set(tailLinesAtom, [])
  set(tailLoadingAtom, true)
  set(noteAtom, null)
  try {
    const res = await plugin.request('agent.tail', { worktreeId: unit.id, sessionId: unit.driveSessionId ?? undefined, maxLines: 40 })
    set(tailLinesAtom, res.lines)
    if (res.error) set(noteAtom, res.error)
  } catch (e) {
    set(noteAtom, String((e as Error)?.message ?? e))
  } finally {
    set(tailLoadingAtom, false)
  }
}
function closePeek(): void {
  set(tailUnitAtom, null)
  set(tailLinesAtom, [])
}

// ---- Rendering ----

function rootDot(root: Root): string {
  return root.blocked ? '🔴' : toneDot(STAGE_META[root.stage].tone)
}

function rootSummaryLine(root: Root): string {
  const parts: string[] = [root.blocked ? `Blocked · ${root.blockReason ?? ''}`.trim() : STAGE_META[root.stage].label]
  if (root.working > 0) parts.push(`🔵 ${root.working} working`)
  const n = root.units.filter((u) => u.role === 'unit').length
  parts.push(`${n} unit${n === 1 ? '' : 's'}`)
  if (root.ci === 'failing') parts.push('CI ✗')
  return parts.join('  ·  ')
}

// The horizontal pipeline stepper: a fill bar plus a chip per stage (✓ done · ● current · ○ future),
// the current chip turning danger when the root is blocked. Shape + colour, never colour alone.
function renderPipeline(root: Root): OrcaNode {
  const cur = stageRank(root.stage)
  const pct = Math.round((cur / (STAGES.length - 1)) * 100)
  return (
    <Stack gap="xs">
      <Progress label={`Pipeline: ${root.blocked ? 'blocked at ' : ''}${STAGE_META[root.stage].label}`} value={pct} />
      <Row gap="xs" wrap>
        {STAGES.map((s, i) => {
          const done = i < cur
          const current = i === cur
          const tone = done ? 'success' : current ? (root.blocked ? 'danger' : 'accent') : 'neutral'
          const glyph = done ? '✓' : current ? (root.blocked ? '■' : '●') : '○'
          return (
            <Badge key={s} tone={tone}>{`${glyph} ${STAGE_META[s].short}`}</Badge>
          )
        })}
      </Row>
    </Stack>
  )
}

// The references row: Jira, the auto-resolved specs doc, and the review-request Slack thread.
function renderRefs(root: Root): OrcaNode {
  if (!root.jiraKey && !root.specsUrl && !root.slackUrl) return null
  return (
    <Row gap="xs" wrap align="center">
      {root.jiraKey ? (
        <Button icon="open-external" variant="outline" size="sm" onPress={() => openUrl(JIRA_BASE + root.jiraKey)}>
          {root.jiraKey}
        </Button>
      ) : null}
      {root.specsUrl ? (
        <Button icon="book" variant="outline" size="sm" tooltip="Open the specs initiative" onPress={() => openUrl(root.specsUrl as string)}>
          Specs
        </Button>
      ) : null}
      {root.slackUrl ? (
        <Button icon="bell" variant="outline" size="sm" tooltip="Open the review-request Slack thread" onPress={() => openUrl(root.slackUrl as string)}>
          Slack review
        </Button>
      ) : null}
    </Row>
  )
}

function prMeta(unit: Unit): string {
  const bits = [unit.branch]
  if (unit.pr) bits.push(`#${unit.pr.number} · ${unit.pr.state}${unit.pr.isDraft ? ' · draft' : ''}`)
  if (unit.pr?.checks) bits.push(`CI ${unit.pr.checks.passed}✓ ${unit.pr.checks.failed}✗ ${unit.pr.checks.pending}…`)
  return bits.filter(Boolean).join('  ·  ')
}

// One unit row: its stage, the PR meta, the act-on-it buttons, and the inline nudge form / tail peek.
function renderUnit(unit: Unit, root: Root): OrcaNode {
  const tone = unit.blocked ? 'danger' : STAGE_META[unit.stage].tone
  const stageLabel = unit.blocked ? `Blocked · ${STAGE_META[unit.stage].label}` : STAGE_META[unit.stage].label
  const canDrive = unit.driveSessionId != null
  const nudging = read(nudgingAtom) === unit.id
  const showingTail = read(tailUnitAtom) === unit.id
  return (
    <Box border radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center" gap="sm" wrap>
        <Row gap="xs" align="center" wrap>
          <Badge tone={tone}>{stageLabel}</Badge>
          <Text weight="medium" truncate>{unit.label}</Text>
          {unit.role === 'coordinator' ? <Text size="xs" muted>coordinator</Text> : null}
        </Row>
        {unit.agents.length > 0 ? (
          <Text size="xs" muted>{unit.agents.map((a) => `${agentStateDot(a.state)} ${a.title ?? a.agent ?? 'agent'}`).join('  ')}</Text>
        ) : null}
      </Row>
      {prMeta(unit) ? <Text size="xs" muted>{prMeta(unit)}</Text> : null}
      {unit.blockReason ? <Text size="xs" tone="danger">{unit.blockReason}</Text> : null}
      <Row gap="xs" wrap>
        {unit.pr ? (
          <Button icon="open-external" variant="ghost" size="sm" onPress={() => openUrl((unit.pr as { url: string }).url)}>
            {`PR #${unit.pr.number}`}
          </Button>
        ) : null}
        {unit.slackUrl ? (
          <Button icon="open-external" variant="ghost" size="sm" onPress={() => openUrl(unit.slackUrl as string)}>
            Slack
          </Button>
        ) : null}
        {unit.jiraKey && unit.jiraKey !== root.jiraKey ? (
          <Button icon="open-external" variant="ghost" size="sm" onPress={() => openUrl(JIRA_BASE + unit.jiraKey)}>
            {unit.jiraKey}
          </Button>
        ) : null}
        <Button icon={canDrive ? 'bot' : 'next'} variant="ghost" size="sm" tooltip={canDrive ? 'Jump to the agent' : 'Open the workspace'} onPress={() => void navigate(unit.id, unit.driveSessionId ?? undefined)}>
          {canDrive ? 'Jump' : 'Open'}
        </Button>
        {canDrive ? (
          <Button icon="zap" variant="ghost" size="sm" tooltip="Type a message into the agent's terminal" onPress={() => openNudge(unit)}>
            Nudge
          </Button>
        ) : null}
        {canDrive ? (
          <Button icon={showingTail ? 'collapse' : 'terminal'} variant="ghost" size="sm" tooltip="Peek at the terminal tail" onPress={() => (showingTail ? closePeek() : void peek(unit))}>
            Peek
          </Button>
        ) : null}
      </Row>
      {nudging ? (
        <Box border radius="md" padding="sm" gap="xs">
          <Input
            label={`Nudge ${unit.label}`}
            value={read(nudgeDraftAtom)}
            placeholder="Message to send to the agent…"
            onChange={(v) => set(nudgeDraftAtom, v)}
            onSubmit={() => void sendNudge(unit)}
          />
          <Row gap="xs">
            <Button icon="zap" variant="solid" size="sm" onPress={() => void sendNudge(unit)}>Send</Button>
            <Button variant="ghost" size="sm" onPress={closeNudge}>Cancel</Button>
          </Row>
        </Box>
      ) : null}
      {showingTail ? (
        read(tailLoadingAtom) ? (
          <Spinner label="Reading terminal…" />
        ) : read(tailLinesAtom).length > 0 ? (
          <CodeView label={`${unit.label} terminal (tail)`} code={read(tailLinesAtom).join('\n')} maxHeight="md" wrap />
        ) : (
          <Text size="xs" muted>No terminal output to show.</Text>
        )
      ) : null}
    </Box>
  )
}

function renderDetail(root: Root): OrcaNode {
  const branches = root.units.filter((u) => u.role === 'unit').map((u) => u.branch).filter(Boolean)
  return (
    <Card title={root.label} description={branches.join(', ') || undefined}>
      <Stack gap="sm">
        {renderRefs(root)}
        {renderPipeline(root)}
        {root.blocked ? (
          <Callout tone="danger" icon="flag" title="Blocked">
            <Text>{root.blockReason ?? 'A unit needs attention.'}</Text>
          </Callout>
        ) : null}
        <Separator />
        <Stack gap="xs">{root.units.map((u) => <Box key={u.id}>{renderUnit(u, root)}</Box>)}</Stack>
      </Stack>
    </Card>
  )
}

// The most recent, notable transition across all roots, shown as a transient banner.
function transitionLine(t: Transition): string {
  if (t.kind === 'blocked') return `${t.label} is now blocked`
  if (t.kind === 'unblocked') return `${t.label} unblocked → ${STAGE_META[t.to as Stage].label}`
  if (t.kind === 'done') return `${t.label} reached Done ✓`
  return `${t.label}: ${STAGE_META[t.from as Stage].label} → ${STAGE_META[t.to as Stage].label}`
}

export default function Panel() {
  const factory = read(factoryAtom)
  const loading = read(loadingAtom)
  const error = read(errorAtom)
  const note = read(noteAtom)
  const selected = read(selectedAtom)

  const header = (
    <Row justify="between" align="center" gap="sm">
      <Row gap="sm" align="center">
        <Heading level={3}>Agent Factory</Heading>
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
        <Callout tone="danger" title="Could not read the pipeline" icon="error">
          <Text>{error}</Text>
        </Callout>
      </Stack>
    )
  }

  if (!factory) {
    return (
      <Stack gap="md">
        {header}
        <Spinner label="Reading worktrees, agents and PRs…" />
      </Stack>
    )
  }

  const roots = factory.roots
  // Default the selection to the top (most-recently-active) root, and recover if it vanished.
  const current = roots.find((r) => r.key === selected) ?? roots[0] ?? null
  const { stats } = factory
  const blocked = roots.filter((r) => r.blocked).length

  const summary = (
    <Row gap="xs" align="center" wrap>
      <Badge tone="accent">{`${roots.length} root${roots.length === 1 ? '' : 's'}`}</Badge>
      <Badge tone={stats.agents ? 'accent' : 'neutral'}>{`${stats.agents} agents`}</Badge>
      {blocked > 0 ? <Badge tone="danger">{`${blocked} blocked`}</Badge> : null}
      <Text muted size="xs">{`${stats.worktrees} worktrees`}</Text>
    </Row>
  )

  if (roots.length === 0) {
    return (
      <Stack gap="md">
        {header}
        {summary}
        <EmptyState
          title="No units of work yet"
          description="Dispatch a task (e.g. /dispatch-task-parallel) or start an agent on a ticket, and its delivery pipeline will appear here."
          icon="rocket"
        />
      </Stack>
    )
  }

  const banner =
    factory.transitions.length > 0 ? (
      <Callout tone="accent" icon="activity">
        <Text>{factory.transitions.map(transitionLine).join('  ·  ')}</Text>
      </Callout>
    ) : null

  return (
    <Stack gap="md">
      {header}
      {summary}
      {banner}
      {note ? (
        <Callout tone="warning" icon="info">
          <Text>{note}</Text>
        </Callout>
      ) : null}
      <List label="Units of work">
        {roots.map((r) => (
          <ListItem
            key={r.key}
            title={`${rootDot(r)} ${r.label}`}
            description={rootSummaryLine(r)}
            icon={rootIcon(r) as IconName}
            current={current?.key === r.key}
            onPress={() => {
              set(selectedAtom, r.key)
              closeNudge()
              closePeek()
            }}
          />
        ))}
      </List>
      {current ? renderDetail(current) : null}
    </Stack>
  )
}

// The icon for a root's list row: its stage icon, or a flag when blocked.
function rootIcon(r: Root): string {
  return r.blocked ? 'flag' : STAGE_META[r.stage].icon
}
