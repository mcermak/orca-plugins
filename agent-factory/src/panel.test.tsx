// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { SAMPLE_FACTORY } from './sample.ts'

function hostWith(extra?: Record<string, unknown>) {
  const nudges: Array<{ worktreeId: string; sessionId?: string; text: string }> = []
  const tails: Array<{ worktreeId: string }> = []
  const navs: Array<{ worktreeId: string; sessionId?: string }> = []
  const host = mockHost({
    requests: {
      'factory.get': () => ({ ...SAMPLE_FACTORY, ...extra }),
      'navigate.focus': (input) => {
        navs.push(input)
        return { ok: true, via: 'terminal' as const }
      },
      'agent.nudge': (input) => {
        nudges.push(input)
        return { sent: true, terminalId: 't1' }
      },
      'agent.tail': (input) => {
        tails.push(input)
        return { lines: ['line one', 'line two'], terminalId: 't1' }
      }
    }
  })
  return { host, nudges, tails, navs }
}

test('shows the roots, defaults to the top one, and draws its pipeline + blocked overlay', async () => {
  const { host } = hostWith()
  const view = await mount(panel, { host })

  // Summary + the two roots in the list.
  assert.ok(view.find({ text: /2 roots/ }), 'root count')
  assert.ok(view.find({ text: /1 blocked/ }), 'blocked count')
  assert.ok(view.find({ text: /INT-4527/ }), 'the INT-4527 root is listed')
  assert.ok(view.find({ text: /ansible/ }), 'the ansible root is listed')

  // The top (most-recent) root is selected by default: its detail shows the pipeline + blocked.
  assert.ok(view.find({ type: 'Progress', label: /blocked at PR draft/ }), 'pipeline bar names the current stage')
  assert.ok(view.find({ type: 'Callout', text: /Blocked/ }), 'a blocked callout is shown')
  assert.ok(view.find({ text: /CI failing/ }), 'the block reason is surfaced')
  assert.ok(view.find({ text: 'Specs' }), 'the auto-resolved Specs link')
  assert.ok(view.find({ text: 'Slack review' }), 'the review-request Slack link')
  // The coordinator is labelled and does not define the stage.
  assert.ok(view.find({ text: 'coordinator' }), 'the orchestrator unit is tagged coordinator')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('selecting another root switches the detail', async () => {
  const { host } = hostWith()
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Progress', label: /blocked at PR draft/ }), 'starts on INT-4527')

  await view.press({ type: 'ListItem', text: /ansible/ })
  await view.settled()
  assert.ok(view.find({ type: 'Progress', label: /Pipeline: Done/ }), 'ansible is a done pipeline')
  assert.ok(view.find({ text: /#812/ }), 'its merged PR is shown')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a unit can be nudged through the inline form', async () => {
  const { host, nudges } = hostWith()
  const view = await mount(panel, { host })

  // The first drivable unit is the coordinator (contacts); open its nudge form and send.
  await view.press({ type: 'Button', text: 'Nudge' })
  await view.settled()
  assert.ok(view.find({ type: 'Input', label: /Nudge contacts/ }), 'the nudge form opens seeded for that unit')
  await view.press({ type: 'Button', text: 'Send' })
  await view.settled()
  assert.equal(nudges.length, 1, 'the nudge reached the worker')
  assert.equal(nudges[0].worktreeId, 'r::contacts')
  assert.equal(nudges[0].sessionId, 's1')
  assert.ok(view.find({ text: /Nudged/ }), 'a confirmation note is shown')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('peeking at a unit reads and shows the terminal tail', async () => {
  const { host, tails } = hostWith()
  const view = await mount(panel, { host })

  await view.press({ type: 'Button', text: 'Peek' })
  await view.settled()
  assert.equal(tails.length, 1, 'the tail read reached the worker')
  assert.ok(view.find({ text: /line one/ }), 'the terminal tail is rendered')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('jumping to a unit asks the worker to focus its agent', async () => {
  const { host, navs } = hostWith()
  const view = await mount(panel, { host })

  await view.press({ type: 'Button', text: 'Jump' })
  await view.settled()
  assert.equal(navs.length, 1)
  assert.equal(navs[0].worktreeId, 'r::contacts')
  assert.equal(navs[0].sessionId, 's1')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a stage transition shows a banner', async () => {
  const { host } = hostWith({
    transitions: [{ rootKey: 'root:r::contacts', label: 'INT-4527', from: 'pr_draft', to: 'coderabbit', kind: 'advanced' }]
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /PR draft → CodeRabbit/ }), 'the transition banner reads the stage move')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('an empty factory shows the empty state', async () => {
  const host = mockHost({
    requests: {
      'factory.get': () => ({ roots: [], generatedAt: 0, stats: { worktrees: 0, agents: 0, roots: 0, withLineage: 0 }, transitions: [] })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /No units of work yet/ }), 'the empty state is shown')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
