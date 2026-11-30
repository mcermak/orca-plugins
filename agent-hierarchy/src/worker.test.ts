// Unit tests for the pure forest assembly (worker.ts itself only adds the orca CLI calls).
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker.ts'
import {
  agentStatus,
  buildForest,
  deriveRepo,
  deriveStatus,
  groupInitiatives,
  isActivityBox,
  isAwake,
  jiraKeyFromText,
  loopFromState,
  agentStateDot,
  memberStatus,
  ownerRepoFromUrl,
  prFromGh,
  prStatus,
  repoName,
  slackUrl,
  summarizeChecks,
  toneDot,
  type RawAgent,
  type RawWorktree
} from './forest.ts'
import type { WorktreeNode } from './protocol.ts'
import { SAMPLE_FOREST } from './sample.ts'

function node(partial: Partial<WorktreeNode>): WorktreeNode {
  return {
    id: 'x',
    displayName: 'x',
    repo: 'x',
    branch: 'b',
    host: 'local',
    status: null,
    linkedPR: null,
    jiraKey: null,
    specsUrl: null,
    lastActiveAt: null,
    parentId: null,
    childIds: [],
    agents: [],
    pr: null,
    loop: null,
    ...partial
  }
}

test('repoName reads forge ids only', () => {
  assert.equal(repoName('github:cloudtalk-io/contacts'), 'contacts')
  assert.equal(repoName('repo:ffb41460-uuid'), null) // local id has no human name
  assert.equal(repoName(null), null)
})

test('deriveRepo falls back to the path basename for local repos', () => {
  assert.equal(deriveRepo('github:org/phone', '/x/y'), 'phone')
  assert.equal(deriveRepo('repo:uuid', '/Users/m/orca/projects/orca-plugins'), 'orca-plugins')
  assert.equal(deriveRepo(null, '/a/b/'), 'b')
})

test('nests children under their parent and groups agents by worktree', () => {
  const worktrees: RawWorktree[] = [
    { id: 'p', projectId: 'github:org/contacts', branch: 'refs/heads/main', childWorktreeIds: ['c'] },
    { id: 'c', projectId: 'github:org/phone', parentWorktreeId: 'p' },
    { id: 'orphan', projectId: 'github:org/lost', parentWorktreeId: 'gone' }
  ]
  const agents: RawAgent[] = [
    { orcaSessionId: 's1', worktreeId: 'p', agent: 'claude', state: 'working', title: 'Lead' },
    { orcaSessionId: 's2', worktreeId: 'c', agent: 'codex', state: 'done', title: 'Child' }
  ]
  const f = buildForest(worktrees, agents, 123)

  assert.deepEqual(f.roots.sort(), ['orphan', 'p']) // a parent that is not in the set falls back to root
  assert.equal(f.nodes['p'].repo, 'contacts')
  assert.equal(f.nodes['p'].branch, 'main')
  assert.equal(f.nodes['p'].agents.length, 1)
  assert.equal(f.nodes['c'].parentId, 'p')
  assert.deepEqual(f.stats, { worktrees: 3, agents: 2, roots: 2, withLineage: 1 })
  assert.equal(f.generatedAt, 123)
})

test('ownerRepoFromUrl preserves case', () => {
  assert.deepEqual(ownerRepoFromUrl('https://github.com/CloudTalk-io/contacts/pull/394'), {
    owner: 'CloudTalk-io',
    name: 'contacts'
  })
  assert.equal(ownerRepoFromUrl('nope'), null)
})

test('summarizeChecks buckets conclusions and states', () => {
  assert.deepEqual(
    summarizeChecks([{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }, { state: 'PENDING' }, { state: 'SUCCESS' }]),
    { passed: 2, failed: 1, pending: 1 }
  )
  assert.equal(summarizeChecks(undefined), null)
})

test('slackUrl prefers permalink, else builds from channel + ts', () => {
  assert.equal(slackUrl({ permalink: 'https://x/thread' }), 'https://x/thread')
  assert.equal(
    slackUrl({ channel: 'C9', message_ts: '1795195379.905819' }),
    'https://slack.com/archives/C9/p1795195379905819'
  )
  assert.equal(slackUrl({ message_ts: '1' }), null) // no channel, no link
  assert.equal(slackUrl(null), null)
})

test('loopFromState maps the state.json shape', () => {
  const loop = loopFromState({
    phase: 'review_loop',
    rabbit_rounds: 2,
    review_cycles: 1,
    needs_human: [{ item: 'x' }],
    review_request: { posted_at: '2026-11-20T17:23:12Z', channel: 'C9', message_ts: '1.2' }
  })
  assert.equal(loop.phase, 'review_loop')
  assert.equal(loop.needsHuman, 1)
  assert.equal(loop.reviewRequestedAt, '2026-11-20T17:23:12Z')
  assert.equal(loop.slackUrl, 'https://slack.com/archives/C9/p12')
})

test('deriveStatus prioritises needs-human, then loop phase, then raw PR', () => {
  assert.equal(deriveStatus(node({ loop: loopFromState({ phase: 'review_loop', needs_human: [{}] }) }))?.label, 'Needs human')
  assert.equal(deriveStatus(node({ loop: loopFromState({ phase: 'rabbit_loop', rabbit_rounds: 1 }) }))?.label, 'CodeRabbit (round 1)')
  assert.equal(deriveStatus(node({ loop: loopFromState({ phase: 'done' }) }))?.tone, 'success')
  assert.equal(
    deriveStatus(node({ pr: prFromGh({ number: 1, url: 'u', state: 'OPEN', isDraft: true }) }))?.label,
    'Draft PR'
  )
  assert.equal(
    deriveStatus(node({ pr: prFromGh({ number: 1, url: 'u', state: 'OPEN', reviewDecision: 'CHANGES_REQUESTED' }) }))?.tone,
    'warning'
  )
  assert.equal(deriveStatus(node({}))?.label, undefined) // no pr, no loop -> null
})

test('prStatus reports the PR review state in the requested vocabulary', () => {
  assert.deepEqual(prStatus(node({ pr: null })), { label: 'N/A', tone: 'neutral' })
  assert.equal(prStatus(node({ pr: prFromGh({ state: 'OPEN', isDraft: true }) })).label, 'Draft')
  assert.equal(prStatus(node({ pr: prFromGh({ state: 'OPEN' }) })).label, 'Open')
  assert.equal(prStatus(node({ pr: prFromGh({ state: 'OPEN', reviewDecision: 'APPROVED' }) })).label, 'Approved')
  assert.equal(prStatus(node({ pr: prFromGh({ state: 'OPEN', reviewDecision: 'CHANGES_REQUESTED' }) })).label, 'Comments')
  // A plain comment review (no decision) still surfaces as "Comments".
  assert.equal(prStatus(node({ pr: prFromGh({ state: 'OPEN', reviews: [{ state: 'COMMENTED' }] }) })).label, 'Comments')
  assert.equal(prStatus(node({ pr: prFromGh({ state: 'MERGED' }) })).label, 'Merged')
})

test('status carries an icon, and CI failure overrides it to error', () => {
  assert.equal(deriveStatus(node({ loop: loopFromState({ phase: 'review_loop' }) }))?.icon, 'search')
  assert.equal(deriveStatus(node({ loop: loopFromState({ phase: 'done' }) }))?.icon, 'check')
  // A failing CI check overrides whatever icon the phase/state picked.
  const ciFail = deriveStatus(
    node({
      loop: loopFromState({ phase: 'done' }),
      pr: prFromGh({ number: 1, url: 'u', state: 'OPEN', statusCheckRollup: [{ conclusion: 'FAILURE' }] })
    })
  )
  assert.equal(ciFail?.icon, 'error')
  assert.equal(ciFail?.tone, 'warning')
})

test('dots map tone and agent state to a colored glyph', () => {
  assert.equal(toneDot('success'), '🟢')
  assert.equal(toneDot('danger'), '🔴')
  assert.equal(agentStateDot('working'), '🔵')
  assert.equal(agentStateDot('done'), '🟢')
  assert.equal(agentStateDot('whatever'), '⚪')
})

test('jiraKeyFromText pulls a Jira key from a branch or title, uppercased', () => {
  assert.equal(jiraKeyFromText('int-4527'), 'INT-4527')
  assert.equal(jiraKeyFromText('feature/INT-4527-wire-contract'), 'INT-4527')
  assert.equal(jiraKeyFromText('AI-859: fix the thing'), 'AI-859')
  assert.equal(jiraKeyFromText('fix-csp'), null) // no issue number
  assert.equal(jiraKeyFromText('feat/cross-repo'), null)
  assert.equal(jiraKeyFromText(null), null)
})

test('buildForest derives jiraKey from the branch', () => {
  const f = buildForest([{ id: 'w', projectId: 'github:o/integrations', branch: 'refs/heads/int-4527' }], [], 1)
  assert.equal(f.nodes['w'].jiraKey, 'INT-4527')
})

test('agentStatus/memberStatus fall back to the agents when there is no PR', () => {
  assert.equal(agentStatus([{ sessionId: 's', agent: 'claude', kind: 'chat', state: 'working', title: null }])?.tone, 'accent')
  assert.equal(agentStatus([{ sessionId: 's', agent: 'claude', kind: 'chat', state: 'blocked', title: null }])?.tone, 'danger')
  assert.equal(agentStatus([])?.label, undefined)
  // memberStatus prefers the PR/loop status when present, else the agent status.
  assert.equal(memberStatus(node({ agents: [{ sessionId: 's', agent: 'c', kind: 'chat', state: 'working', title: null }] }))?.label, 'Working')
  assert.equal(memberStatus(node({ pr: prFromGh({ state: 'MERGED' }) }))?.label, 'Merged')
})

test('groupInitiatives in activity mode keeps a fan-out as one box, named by its single ticket', () => {
  const inits = groupInitiatives(SAMPLE_FOREST, 'activity')
  const labels = inits.map((i) => i.label).sort()
  // The contacts tree (root has no key) collapses to one box, taking the child's INT-4527.
  assert.deepEqual(labels, ['INT-4527', 'ansible · main'])
  const int = inits.find((i) => i.label === 'INT-4527')!
  assert.equal(int.jiraKey, 'INT-4527')
  assert.equal(int.members.length, 3) // contacts + integrations + phone
  assert.equal(int.working, 2) // the two working agents
  assert.ok(int.specsUrl?.includes('INT-4527'), 'the box surfaces a member-resolved specs link')
  assert.ok(int.slackUrl?.includes('slack.com'), 'the box surfaces the review-request Slack thread')
})

test('isAwake: live agents or recent activity count; an old quiet box is sleeping', () => {
  const now = SAMPLE_FOREST.generatedAt
  const inits = groupInitiatives(SAMPLE_FOREST, 'activity')
  assert.equal(isAwake(inits.find((i) => i.label === 'INT-4527')!, now), true) // working agents
  assert.equal(isAwake(inits.find((i) => i.label.startsWith('ansible'))!, now), false) // merged, 2h idle
})

test('groupInitiatives orders boxes by most-recent activity first', () => {
  const inits = groupInitiatives(SAMPLE_FOREST, 'activity')
  assert.equal(inits[0].label, 'INT-4527') // its newest member (gen-10s) beats ansible (gen-2h)
  assert.ok((inits[0].lastActiveAt ?? 0) > (inits[1].lastActiveAt ?? 0))
})

test('isActivityBox keeps real activities and drops a bare idle checkout', () => {
  // A lone worktree on main: no agent, no PR, no lineage, no key -> not a Boards activity.
  const idle = buildForest([{ id: 'x', projectId: 'github:o/repo', branch: 'refs/heads/main' }], [], 1)
  assert.equal(groupInitiatives(idle, 'activity').filter(isActivityBox).length, 0)
  // The sample's boxes are all real activities (agents / PRs / lineage / keys).
  assert.equal(groupInitiatives(SAMPLE_FOREST, 'activity').filter(isActivityBox).length, 2)
})

test('groupInitiatives in ticket mode splits strictly by Jira key', () => {
  const inits = groupInitiatives(SAMPLE_FOREST, 'ticket')
  const labels = inits.map((i) => i.label).sort()
  // Only the integrations worktree has a key; the rest each stand alone.
  assert.deepEqual(labels, ['INT-4527', 'ansible / main', 'contacts / orchestrator', 'phone / fix-csp'])
  assert.equal(inits.find((i) => i.label === 'INT-4527')!.members.length, 1)
})

test('navigate.focus focuses the agent terminal when resolvable', async () => {
  const host = mockHost({
    results: {
      'agents.list': { agents: [{ terminalId: 't9', sessionId: 's2', agent: 'claude', state: 'working', stateStartedAt: 0, title: null }] },
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true }
    }
  })
  const w = await mountWorker(worker, { host })
  const r = await w.request('navigate.focus', { worktreeId: 'wt1', sessionId: 's2' })
  assert.deepEqual(r, { ok: true, via: 'terminal' })
  assert.ok(host.calls.some((c) => c.method === 'terminal.focus'))
  await w.deactivate()
})

test('navigate.focus falls back to opening the workspace', async () => {
  const host = mockHost({
    results: {
      'agents.list': { agents: [] }, // session not found -> no terminal to focus
      'workspace.open': { opened: true }
    }
  })
  const w = await mountWorker(worker, { host })
  const r = await w.request('navigate.focus', { worktreeId: 'wt1', sessionId: 'missing' })
  assert.deepEqual(r, { ok: true, via: 'workspace' })
  assert.ok(host.calls.some((c) => c.method === 'workspace.open'))
  await w.deactivate()
})
