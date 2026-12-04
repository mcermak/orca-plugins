// `orca plugin check` renders the panel once per scenario. Stub the worker's factory.get so the
// render is deterministic (the real worker shells out to the orca/gh CLIs).
import { defineCheck } from 'orca/testing'
import { SAMPLE_FACTORY } from './sample.ts'

const empty = {
  roots: [],
  generatedAt: 0,
  stats: { worktrees: 0, agents: 0, roots: 0, withLineage: 0 },
  transitions: []
}

export default defineCheck({
  // The default view: the top (most-recent) INT-4527 root selected, blocked at PR draft.
  populated: { requests: { 'factory.get': () => SAMPLE_FACTORY } },
  // A done root selected instead.
  ansible: {
    requests: { 'factory.get': () => SAMPLE_FACTORY },
    persisted: { plugin: { selected: 'root:r::ansible' } }
  },
  // A stage-transition banner.
  transition: {
    requests: {
      'factory.get': () => ({
        ...SAMPLE_FACTORY,
        transitions: [{ rootKey: 'root:r::contacts', label: 'INT-4527', from: 'pr_draft', to: 'coderabbit', kind: 'advanced' }]
      })
    }
  },
  empty: { requests: { 'factory.get': () => empty } },
  failed: {
    requests: { 'factory.get': () => ({ ...empty, error: 'orca: command not found' }) }
  }
})
