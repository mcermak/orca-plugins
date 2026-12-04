# orca-plugins

Personal collection of [Orca](https://orca.do) plugins.

## Plugins

### [`agent-hierarchy`](./agent-hierarchy)

A sidebar panel that visualizes **which agents and sub-agents belong to one parent** when work is
spread across multiple repos. It joins Orca's worktree lineage (`parentWorktreeId` /
`childWorktreeIds`) with the agents running in each worktree, and renders the forest as a tree —
each node showing its PR status (`N/A · Draft · Open · Comments · Approved · Merged`), the
finish-task loop phase, CI, and a link to the review Slack thread. Double-click a node to jump to
the agent's terminal; select one for a detail card with **Open PR** / **Open Slack thread**.

See [`agent-hierarchy/README.md`](./agent-hierarchy/README.md) for how it works, develop/test, and
capabilities.

### [`agent-factory`](./agent-factory)

A control surface for **one unit of work**. Where `agent-hierarchy` answers "who is whose child",
Agent Factory answers "what **stage** is this ticket at, and what's holding it back". It reuses the
same data layer (worktree lineage + `gh` PR + finish-task loop state) and folds it into a single-root
**delivery pipeline** — `Developing → Internal review → PR draft → CodeRabbit → Human review → Done`,
with a *blocked* overlay — then lets you act on the current stage: open the PR / Slack thread, jump to
the agent, **nudge** a stuck agent (type into its terminal), or **peek** at its terminal tail. Stage
transitions are surfaced live (desktop notification + banner). Single-root-at-a-time; spaces and
cross-root coordination are deferred to v2.

See [`agent-factory/README.md`](./agent-factory/README.md) for how it works, develop/test, and
capabilities.

## Working on a plugin

```sh
cd agent-hierarchy   # or: cd agent-factory
orca plugin dev watch . --check --shot ./.orca/shots --json   # live reload + render checks
orca plugin test .                                            # unit tests
orca plugin check .                                           # render every scenario
orca plugin validate .                                        # manifest check
```
