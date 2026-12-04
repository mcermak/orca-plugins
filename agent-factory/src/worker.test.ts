// Worker tests for the control handlers (navigate / nudge / tail). factory.get shells out to the
// `orca` and `gh` CLIs, so it is exercised through the pure pipeline.ts tests instead of here.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker.ts'

const AGENTS = {
  agents: [{ terminalId: 't9', sessionId: 's2', agent: 'claude', state: 'working', stateStartedAt: 0, title: null }]
}

test('navigate.focus focuses the agent terminal when resolvable', async () => {
  const host = mockHost({
    results: { 'agents.list': AGENTS, 'terminal.focus': { focused: true }, 'workspace.open': { opened: true } }
  })
  const w = await mountWorker(worker, { host })
  const r = await w.request('navigate.focus', { worktreeId: 'wt1', sessionId: 's2' })
  assert.deepEqual(r, { ok: true, via: 'terminal' })
  assert.ok(host.calls.some((c) => c.method === 'terminal.focus'))
  await w.deactivate()
})

test('navigate.focus falls back to opening the workspace', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [] }, 'workspace.open': { opened: true } } })
  const w = await mountWorker(worker, { host })
  const r = await w.request('navigate.focus', { worktreeId: 'wt1', sessionId: 'missing' })
  assert.deepEqual(r, { ok: true, via: 'workspace' })
  assert.ok(host.calls.some((c) => c.method === 'workspace.open'))
  await w.deactivate()
})

test('agent.nudge types the message into the resolved terminal and presses Enter', async () => {
  const host = mockHost({ results: { 'agents.list': AGENTS, 'terminal.sendText': { accepted: true } } })
  const w = await mountWorker(worker, { host })
  const r = await w.request('agent.nudge', { worktreeId: 'wt1', sessionId: 's2', text: '  please continue  ' })
  assert.deepEqual(r, { sent: true, terminalId: 't9' })
  const sent = host.callsOf('terminal.sendText')[0] as { terminalId: string; text: string; enter: boolean }
  assert.deepEqual(sent, { terminalId: 't9', text: 'please continue', enter: true })
  await w.deactivate()
})

test('agent.nudge refuses an empty message without touching a terminal', async () => {
  const host = mockHost({ results: { 'agents.list': AGENTS, 'terminal.sendText': { accepted: true } } })
  const w = await mountWorker(worker, { host })
  const r = await w.request('agent.nudge', { worktreeId: 'wt1', sessionId: 's2', text: '   ' })
  assert.equal(r.sent, false)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
  await w.deactivate()
})

test('agent.nudge reports when there is no terminal to drive', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [] } } })
  const w = await mountWorker(worker, { host })
  const r = await w.request('agent.nudge', { worktreeId: 'wt1', text: 'go' })
  assert.equal(r.sent, false)
  assert.ok(/no running agent/i.test(r.error ?? ''))
  await w.deactivate()
})

test('agent.tail reads the terminal tail', async () => {
  const host = mockHost({
    results: { 'agents.list': AGENTS, 'terminal.read': { lines: ['building…', 'done'], truncated: false } }
  })
  const w = await mountWorker(worker, { host })
  const r = await w.request('agent.tail', { worktreeId: 'wt1', sessionId: 's2' })
  assert.deepEqual(r, { lines: ['building…', 'done'], terminalId: 't9' })
  const read = host.callsOf('terminal.read')[0] as { terminalId: string; maxLines: number }
  assert.equal(read.terminalId, 't9')
  await w.deactivate()
})
