// Unit tests for the pure pipeline model: stage derivation, blocked detection, root folding, and
// stage-transition diffing. No orca CLI needed.
import { assert, test } from 'orca/testing'
import {
  buildRoots,
  detectTransitions,
  driveSessionId,
  isRealRoot,
  rootStage,
  snapshotRoots,
  stageRank,
  unitBlock,
  unitStage
} from './pipeline.ts'
import { loopFromState, prFromGh } from './forest.ts'
import type { Unit, WorktreeNode } from './protocol.ts'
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

function unit(partial: Partial<Unit>): Unit {
  return {
    id: 'u',
    label: 'u',
    repo: 'r',
    branch: 'b',
    jiraKey: null,
    role: 'unit',
    stage: 'developing',
    blocked: false,
    blockReason: null,
    pr: null,
    specsUrl: null,
    slackUrl: null,
    lastActiveAt: null,
    agents: [],
    driveSessionId: null,
    ...partial
  }
}

test('unitStage: merged PR is done, loop phase wins, else PR state, else developing', () => {
  assert.equal(unitStage(node({ pr: prFromGh({ state: 'MERGED' }) })), 'done')
  assert.equal(unitStage(node({ loop: loopFromState({ phase: 'readying' }) })), 'internal_review')
  assert.equal(unitStage(node({ loop: loopFromState({ phase: 'rabbit_loop' }) })), 'coderabbit')
  assert.equal(unitStage(node({ loop: loopFromState({ phase: 'review_loop' }) })), 'human_review')
  assert.equal(unitStage(node({ loop: loopFromState({ phase: 'review_requested' }) })), 'human_review')
  assert.equal(unitStage(node({ loop: loopFromState({ phase: 'done' }) })), 'done')
  // Parked shows the stage it parked from (blocked is a separate overlay).
  assert.equal(unitStage(node({ loop: loopFromState({ phase: 'parked', parked_from: 'rabbit_loop' }) })), 'coderabbit')
  // PR-only: draft -> pr_draft, open non-draft -> human_review.
  assert.equal(unitStage(node({ pr: prFromGh({ state: 'OPEN', isDraft: true }) })), 'pr_draft')
  assert.equal(unitStage(node({ pr: prFromGh({ state: 'OPEN', isDraft: false }) })), 'human_review')
  // Nothing yet -> developing.
  assert.equal(unitStage(node({})), 'developing')
})

test('unitBlock: parked / needs-human / blocked agent / red CI are blocked; human review is not', () => {
  assert.equal(unitBlock(node({ loop: loopFromState({ phase: 'parked', parked_from: 'rabbit_loop' }) })).blocked, true)
  assert.equal(unitBlock(node({ loop: loopFromState({ phase: 'review_loop', needs_human: [{}] }) })).reason, 'needs human (1)')
  assert.equal(unitBlock(node({ agents: [{ sessionId: 's', agent: 'c', kind: 'chat', state: 'blocked', title: null }] })).reason, 'agent blocked')
  assert.equal(unitBlock(node({ pr: prFromGh({ state: 'OPEN', statusCheckRollup: [{ conclusion: 'FAILURE' }] }) })).reason, 'CI failing (1)')
  // A plain open PR under human review is a normal stage, not blocked.
  assert.equal(unitBlock(node({ pr: prFromGh({ state: 'OPEN' }) })).blocked, false)
})

test('driveSessionId prefers a live agent, then waiting/blocked, then the first', () => {
  assert.equal(
    driveSessionId(node({ agents: [
      { sessionId: 'd', agent: 'c', kind: 'chat', state: 'done', title: null },
      { sessionId: 'w', agent: 'c', kind: 'chat', state: 'working', title: null }
    ] })),
    'w'
  )
  assert.equal(driveSessionId(node({ agents: [{ sessionId: 'd', agent: 'c', kind: 'chat', state: 'done', title: null }] })), 'd')
  assert.equal(driveSessionId(node({})), null)
})

test('rootStage is the least-advanced delivery unit; the coordinator does not stage the root', () => {
  // A coordinator still developing does not drag a root whose delivery units are further along.
  const units = [
    unit({ role: 'coordinator', stage: 'developing' }),
    unit({ role: 'unit', stage: 'human_review' }),
    unit({ role: 'unit', stage: 'pr_draft' })
  ]
  assert.equal(rootStage(units), 'pr_draft') // the bottleneck across delivery units
  // All delivery units done -> done.
  assert.equal(rootStage([unit({ role: 'unit', stage: 'done' }), unit({ role: 'coordinator', stage: 'developing' })]), 'done')
  // Only a coordinator (nothing fanned out yet) -> developing.
  assert.equal(rootStage([unit({ role: 'coordinator', stage: 'developing' })]), 'developing')
  assert.ok(stageRank('done') > stageRank('developing'))
})

test('isRealRoot keeps real work, drops a bare idle checkout', () => {
  assert.equal(isRealRoot([unit({ agents: [], pr: null })], null), false)
  assert.equal(isRealRoot([unit({ pr: prFromGh({ state: 'OPEN' }) })], null), true)
  assert.equal(isRealRoot([unit({})], 'INT-1'), true)
  assert.equal(isRealRoot([unit({}), unit({})], null), true)
})

test('buildRoots folds the sample into an INT-4527 root (bottleneck pr_draft, blocked) + merged ansible', () => {
  const roots = buildRoots(SAMPLE_FOREST)
  assert.equal(roots.length, 2)
  // Most-recently-active first.
  const int = roots[0]
  assert.equal(int.label, 'INT-4527')
  assert.equal(int.jiraKey, 'INT-4527')
  assert.equal(int.stage, 'pr_draft') // the phone draft is the bottleneck, behind integrations' human review
  assert.equal(int.blocked, true) // phone's red build
  assert.equal(int.ci, 'failing')
  assert.equal(int.working, 2) // the two working agents (contacts + integrations)
  assert.equal(int.units.length, 3)
  assert.equal(int.units.find((u) => u.repo === 'contacts')?.role, 'coordinator')
  assert.ok(int.specsUrl?.includes('INT-4527'))
  assert.ok(int.slackUrl?.includes('slack.com'))

  const ansible = roots[1]
  assert.equal(ansible.stage, 'done')
  assert.equal(ansible.blocked, false)
  assert.ok(/ansible/.test(ansible.label))
})

test('detectTransitions: first sighting is silent; then blocked/unblocked/advance/done are notable', () => {
  const roots = buildRoots(SAMPLE_FOREST)
  // No previous snapshot -> nothing announced.
  assert.deepEqual(detectTransitions(null, roots), [])

  const intKey = roots[0].key
  // Was developing + unblocked -> now pr_draft + blocked: reported as a block.
  const t1 = detectTransitions({ [intKey]: { stage: 'developing', blocked: false } }, roots)
  assert.equal(t1.length, 1)
  assert.equal(t1[0].kind, 'blocked')

  // A root that advanced a stage (unblocked both sides).
  const fakeDone = buildRoots(SAMPLE_FOREST).map((r) => (r.key === intKey ? { ...r, blocked: false, stage: 'done' as const } : r))
  const t2 = detectTransitions({ [intKey]: { stage: 'coderabbit', blocked: false } }, fakeDone)
  assert.equal(t2.find((t) => t.rootKey === intKey)?.kind, 'done')

  // Recovery from blocked.
  const t3 = detectTransitions({ [intKey]: { stage: 'pr_draft', blocked: true } }, [{ ...roots[0], blocked: false }])
  assert.equal(t3[0].kind, 'unblocked')
})

test('snapshotRoots captures stage + blocked per root key', () => {
  const snap = snapshotRoots(buildRoots(SAMPLE_FOREST))
  const key = Object.keys(snap).find((k) => k.includes('contacts'))!
  assert.deepEqual(snap[key], { stage: 'pr_draft', blocked: true })
})
