// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { SAMPLE_FOREST } from './sample.ts'

test('renders the forest the worker returns, and the active filter hides idle repos', async () => {
  let calls = 0
  const navs: Array<{ worktreeId: string; sessionId?: string }> = []
  const host = mockHost({
    requests: {
      'hierarchy.get': () => {
        calls++
        return SAMPLE_FOREST
      },
      'navigate.focus': (input) => {
        navs.push(input)
        return { ok: true, via: 'terminal' as const }
      }
    }
  })
  const view = await mount(panel, { host })

  // The summary badges reflect the stats.
  assert.ok(view.find({ text: /3 agents/ }), 'shows the agent count')
  assert.ok(view.find({ text: /2 linked/ }), 'shows the linked count')

  // Active mode shows the two linked trees but not the idle standalone "ansible" repo.
  assert.ok(view.findAll({ text: /orchestrator/ }).length > 0, 'orchestrator root is shown')
  assert.ok(view.findAll({ text: /ansible/ }).length === 0, 'idle repo hidden in active mode')

  // Switching to "all" reveals the idle repo.
  await view.select({ type: 'Select' }, 'all')
  assert.ok(view.findAll({ text: /ansible/ }).length > 0, 'idle repo shown in all mode')

  // An agent status change triggers a reload (debounced).
  const before = calls
  await view.emit('agent.status.changed', {
    workspaceId: null,
    paneKey: 'x',
    state: 'done',
    receivedAt: 1
  })
  await new Promise((r) => setTimeout(r, 400))
  await view.settled()
  assert.ok(calls > before, 'reloaded after an agent status change')

  // Activating an agent leaf asks the worker to focus that agent (by worktree + session).
  await view.expand({ type: 'Tree' }, 'wt:r::contacts')
  await view.expand({ type: 'Tree' }, 'wt:r::integrations')
  await view.activateItem({ type: 'Tree' }, 'ag:s2')
  assert.deepEqual(navs, [{ worktreeId: 'r::integrations', sessionId: 's2' }])

  // Selecting a PR worktree opens a detail card with the derived status and the links.
  await view.selectItem({ type: 'Tree' }, 'wt:r::integrations')
  assert.ok(view.find({ text: /In review/ }), 'detail card shows the derived loop status')
  assert.ok(view.find({ text: 'Open PR' }), 'detail card has an Open PR button')
  assert.ok(view.find({ text: 'Open Slack thread' }), 'detail card has an Open Slack thread button')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('the Boards tab groups worktrees into initiative boxes and switches grouping', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    }
  })
  const view = await mount(panel, { host })

  // Switch from the default Tree tab to Boards.
  await view.select({ type: 'Tabs' }, 'boards')

  // Activity mode (default): the fan-out collapses to one INT-4527 box plus the standalone ansible.
  assert.ok(view.find({ text: /INT-4527/ }), 'shows the INT-4527 activity box')
  assert.ok(view.find({ text: /2 activities/ }), 'counts two activities in activity mode')

  // Opening the box reveals its members and their act-on-it buttons.
  await view.toggle({ type: 'Collapsible', text: /INT-4527/ })
  assert.ok(view.find({ text: /Lead change/ }), 'the open box shows a member agent to jump to')
  assert.ok(view.find({ text: 'Specs' }), 'the open box has an auto-resolved Specs button')
  assert.ok(view.find({ text: 'Slack review' }), 'the open box links the review-request Slack thread')

  // Grouping by ticket splits the box set: now four boxes, one per worktree.
  await view.select({ type: 'Select', label: 'Group by' }, 'ticket')
  assert.ok(view.find({ text: /4 activities/ }), 'ticket mode splits into four boxes')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('boxes can be reordered manually, and reset back to the automatic order', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    },
    // 'show' so manual box order is tested without the active-on-top arrangement reshuffling it.
    storage: { view: 'boards', sleepMode: 'show' }
  })
  const view = await mount(panel, { host })

  // Activity mode shows two boxes, INT-4527 first (it outranks the idle ansible box).
  const firstTitle = () => view.findAll({ type: 'Collapsible' })[0]?.text ?? ''
  assert.ok(/INT-4527/.test(firstTitle()), 'INT-4527 starts on top by urgency')

  // Move the top box down: ansible rises, and the chosen order persists to storage.
  await view.press({ type: 'IconButton', label: /Move down: .*INT-4527/ })
  await view.settled()
  assert.ok(/ansible/.test(firstTitle()), 'after moving down, ansible is on top')
  assert.equal((view.persisted.storage.boardOrder as string[])[0], 'root:r::ansible')

  // Reset returns to the automatic urgency order and clears the stored order.
  await view.press({ type: 'Button', text: 'Reset order' })
  assert.ok(/INT-4527/.test(firstTitle()), 'reset puts the urgent box back on top')
  assert.deepEqual(view.persisted.storage.boardOrder, [])

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('sleeping boxes sink below active ones, and can be hidden', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    },
    storage: { view: 'boards' } // default 'sink' (active on top)
  })
  const view = await mount(panel, { host })

  // Both boxes show by default; the sleeping ansible box is still present (just sunk below INT-4527).
  assert.ok(view.find({ text: /2 activities/ }), 'both boxes counted while sinking')
  assert.ok(view.find({ text: /ansible/ }), 'the sleeping box is still visible when sinking')

  // Hide drops the sleeping box and says how many were hidden.
  await view.select({ type: 'Select', label: 'Sleeping' }, 'hide')
  assert.ok(view.find({ text: /1 activity · 1 sleeping hidden/ }), 'hidden count is surfaced')
  assert.equal(view.findAll({ text: /ansible/ }).length, 0, 'the sleeping box is gone')
  assert.ok(view.find({ text: /INT-4527/ }), 'the active box stays')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('the worktree rows inside a box can be reordered and reset', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    },
    // Boards, with the INT-4527 box (contacts + integrations + phone) open from the start.
    storage: { view: 'boards', openInitiatives: ['root:r::contacts'] }
  })
  const view = await mount(panel, { host })

  // Each row carries a move control (rows start in lineage order: the orchestrator first).
  assert.ok(view.find({ label: /Move down: contacts \/ orchestrator/ }), 'each row has a move control')

  // Move the orchestrator row down; the order persists under the box's Jira doc key.
  await view.press({ type: 'IconButton', label: /Move down: contacts \/ orchestrator/ })
  await view.settled()
  const order = (view.persisted.storage.memberOrder as Record<string, string[]>)['jira:INT-4527']
  assert.equal(order[0], 'r::integrations', 'the orchestrator moved below integrations')
  assert.equal(order[1], 'r::contacts')

  // Reset rows clears the saved order for this box.
  await view.press({ type: 'Button', text: 'Reset rows' })
  assert.equal((view.persisted.storage.memberOrder as Record<string, unknown>)['jira:INT-4527'], undefined)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('related boxes with different Jira ids can be gathered under a custom group, then dissolved', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    },
    // Ticket mode: four separate boxes; two of them pre-grouped under one umbrella.
    storage: {
      view: 'boards',
      groupMode: 'ticket',
      sleepMode: 'show',
      clusterOf: { 'jira:INT-4527': 'Record logging', 'solo:r::phone': 'Record logging' }
    }
  })
  const view = await mount(panel, { host })

  // The group header gathers the two boxes regardless of their differing ids.
  assert.ok(view.find({ text: /Record logging/ }), 'the custom group header shows')
  assert.ok(view.find({ text: /2 tickets/ }), 'it counts its two member boxes')
  assert.ok(view.find({ text: /INT-4527/ }), 'INT-4527 is inside the group')
  assert.ok(view.find({ text: /fix-csp/ }), 'the keyless phone box is in the same group')

  // Dissolving the group clears the assignment from storage.
  await view.press({ type: 'IconButton', label: /Dissolve group Record logging/ })
  assert.deepEqual(view.persisted.storage.clusterOf, {})
  assert.equal(view.findAll({ text: /Record logging/ }).length, 0, 'the header is gone after dissolving')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a box joins a group from the inline "group" affordance in its references row', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    },
    // The group "Epic" already exists (phone is in it); open only the INT-4527 box's refs row.
    storage: {
      view: 'boards',
      groupMode: 'ticket',
      sleepMode: 'show',
      clusterOf: { 'solo:r::phone': 'Epic' },
      openInitiatives: ['jira:INT-4527']
    }
  })
  const view = await mount(panel, { host })

  // Nothing group-related is shown until you click "group" — like "+ link".
  assert.equal(view.findAll({ type: 'Input', label: 'New group name' }).length, 0, 'no form until asked')

  // Click the box's "group" button, then pick the existing "Epic" from the inline picker.
  await view.press({ type: 'Button', text: 'group' })
  await view.settled()
  await view.press({ type: 'Button', text: 'Epic' })
  assert.equal((view.persisted.storage.clusterOf as Record<string, string>)['jira:INT-4527'], 'Epic')
  assert.ok(view.find({ text: /2 tickets/ }), 'the group now holds both boxes')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a box names a brand-new group from the inline picker', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    },
    storage: { view: 'boards', groupMode: 'ticket', sleepMode: 'show', openInitiatives: ['solo:r::contacts'] }
  })
  const view = await mount(panel, { host })

  await view.press({ type: 'Button', text: 'group' })
  await view.settled()
  await view.type({ type: 'Input', label: 'New group name' }, 'Cross-repo epic')
  await view.settled()
  await view.press({ type: 'Button', text: 'Add' })
  assert.equal((view.persisted.storage.clusterOf as Record<string, string>)['solo:r::contacts'], 'Cross-repo epic')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a box auto-links its specs doc and lets you attach (and remove) manual links', async () => {
  const host = mockHost({
    requests: {
      'hierarchy.get': () => SAMPLE_FOREST,
      'navigate.focus': () => ({ ok: true, via: 'workspace' as const })
    }
  })
  const view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'boards')
  await view.toggle({ type: 'Collapsible', text: /INT-4527/ })
  assert.ok(view.find({ text: 'Specs' }), 'the sample box shows its auto-resolved Specs link')

  // Add a manual link through the inline form; with no label it takes the URL host.
  await view.press({ type: 'Button', text: 'link' })
  await view.type({ type: 'Input', label: 'Link URL' }, 'https://www.notion.so/design')
  await view.press({ type: 'Button', text: 'Add' })
  assert.ok(view.find({ text: /notion\.so/ }), 'the saved link renders as a button')
  assert.deepEqual(view.persisted.storage.docLinks, {
    'jira:INT-4527': [{ label: 'notion.so', url: 'https://www.notion.so/design' }]
  })

  // A non-URL is rejected and nothing more is stored.
  await view.press({ type: 'Button', text: 'link' })
  await view.type({ type: 'Input', label: 'Link URL' }, 'not-a-url')
  await view.press({ type: 'Button', text: 'Add' })
  assert.ok(view.find({ text: /http\(s\) URL/ }), 'a bad URL shows the validation error')
  assert.equal((view.persisted.storage.docLinks as Record<string, unknown[]>)['jira:INT-4527'].length, 1)

  // Removing the link clears it from storage.
  await view.press({ type: 'IconButton', label: /Remove notion\.so/ })
  assert.equal((view.persisted.storage.docLinks as Record<string, unknown>)['jira:INT-4527'], undefined)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
