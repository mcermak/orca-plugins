// A sample forest + the factory built from it, shared by the pipeline/panel tests and the check
// scenarios: one INT-4527 root (a coordinator that fanned out to two deliverable units — one in
// human review, one a draft PR with a red build), plus a standalone merged repo.
import type { Factory, Forest } from './protocol.ts'
import { buildRoots } from './pipeline.ts'

export const SAMPLE_FOREST: Forest = {
  roots: ['r::contacts', 'r::ansible'],
  nodes: {
    'r::contacts': {
      id: 'r::contacts',
      displayName: 'orchestrator',
      repo: 'contacts',
      branch: 'feat/cross-repo',
      host: 'local',
      status: 'in-progress',
      linkedPR: null,
      jiraKey: null,
      specsUrl: null,
      lastActiveAt: 1795197990000, // generatedAt - 10s (most recent in the root)
      parentId: null,
      childIds: ['r::integrations', 'r::phone'],
      agents: [{ sessionId: 's1', agent: 'claude', kind: 'chat', state: 'working', title: 'Lead change' }],
      pr: null,
      loop: null
    },
    'r::integrations': {
      id: 'r::integrations',
      displayName: 'int-4527',
      repo: 'integrations',
      branch: 'int-4527',
      host: 'local',
      status: 'in-progress',
      linkedPR: 1375,
      jiraKey: 'INT-4527',
      specsUrl: 'https://github.com/CloudTalk-io/specs/tree/main/initiatives/INT-4527-log-call-on-crm-record',
      lastActiveAt: 1795197980000, // generatedAt - 20s
      parentId: 'r::contacts',
      childIds: [],
      agents: [{ sessionId: 's2', agent: 'claude', kind: 'chat', state: 'working', title: 'Wire contract' }],
      pr: {
        number: 1375,
        url: 'https://github.com/CloudTalk-io/integrations/pull/1375',
        state: 'OPEN',
        isDraft: false,
        reviewDecision: 'REVIEW_REQUIRED',
        mergeable: 'BLOCKED',
        checks: { passed: 8, failed: 0, pending: 1 },
        commented: false
      },
      loop: {
        phase: 'review_loop',
        parkedFrom: null,
        rabbitRounds: 2,
        reviewCycles: 1,
        needsHuman: 0,
        reviewRequestedAt: '2026-11-20T17:23:12Z',
        slackUrl: 'https://slack.com/archives/C0ABC123/p179519537990581'
      }
    },
    'r::phone': {
      id: 'r::phone',
      displayName: 'fix-csp',
      repo: 'phone',
      branch: 'fix-csp',
      host: 'local',
      status: 'in-progress',
      linkedPR: 980,
      jiraKey: null,
      specsUrl: null,
      lastActiveAt: 1795197970000, // generatedAt - 30s
      parentId: 'r::contacts',
      childIds: [],
      agents: [{ sessionId: 's3', agent: 'codex', kind: 'terminal', state: 'done', title: 'CSP header' }],
      pr: {
        number: 980,
        url: 'https://github.com/CloudTalk-io/phone/pull/980',
        state: 'OPEN',
        isDraft: true,
        reviewDecision: null,
        mergeable: 'UNKNOWN',
        checks: { passed: 3, failed: 1, pending: 0 }, // a red build -> the root is blocked at pr_draft
        commented: false
      },
      loop: null
    },
    'r::ansible': {
      id: 'r::ansible',
      displayName: 'main',
      repo: 'ansible',
      branch: 'main',
      host: 'local',
      status: 'in-progress',
      linkedPR: 812,
      jiraKey: null,
      specsUrl: null,
      lastActiveAt: 1795190800000, // generatedAt - 2h
      parentId: null,
      childIds: [],
      agents: [],
      pr: {
        number: 812,
        url: 'https://github.com/CloudTalk-io/ansible/pull/812',
        state: 'MERGED',
        isDraft: false,
        reviewDecision: 'APPROVED',
        mergeable: 'UNKNOWN',
        checks: { passed: 5, failed: 0, pending: 0 },
        commented: false
      },
      loop: null
    }
  },
  generatedAt: 1795198000000,
  stats: { worktrees: 4, agents: 3, roots: 2, withLineage: 2 }
}

// The factory as the worker would return it on a first read (no transitions yet).
export function factoryFromForest(forest: Forest): Factory {
  return {
    roots: buildRoots(forest),
    generatedAt: forest.generatedAt,
    stats: forest.stats,
    transitions: []
  }
}

export const SAMPLE_FACTORY: Factory = factoryFromForest(SAMPLE_FOREST)
