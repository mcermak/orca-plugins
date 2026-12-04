# Agent Factory

An Orca sidebar panel that turns one **unit of work** (a Jira ticket / spec / investigation) into a
**delivery pipeline** you can watch and drive from one place — not a hierarchy tree, but "what stage
is this at, and what's holding it back".

It builds on the [`agent-hierarchy`](../agent-hierarchy) plugin's data layer (the same
`orca worktree list` + `gh` + finish-task enrichment the Boards dashboard uses) and folds that
forest into a single-root pipeline instead of a tree.

## What it shows

A **root** is one unit of work — an orchestrator plus any per-repo units it fanned out, folded into
one pipeline. The panel lists the roots (most-recently-active first) and, for the selected one, draws
its current **stage** along the pipeline the CloudTalk tooling already runs today:

```
Developing → Internal review → PR draft → CodeRabbit → Human review → Done
```

- **Developing** — agents are writing code; no PR yet.
- **Internal review** — the finish-task `readying` phase (the review-changes / code-review self-heal
  loop and PR prep).
- **PR draft** — a draft PR exists.
- **CodeRabbit** — the finish-task `rabbit_loop` (the pr-fix-comments / pr-watch CodeRabbit loop).
- **Human review** — the review has been requested; awaiting Morty / a human (loop `review_requested`
  / `review_loop`, or an open non-draft PR).
- **Done** — the PR is merged, or the loop reported done.

**Blocked** is an overlay, not a stage: a finish-task `needs_human` flag, a parked loop, a blocked
agent, or a red build turns the current stage red and names the reason.

The stage shown for a root is its **bottleneck** — the least-advanced deliverable unit — so the root
is only "Done" once every unit is. The **coordinator** (the orchestrator worktree that fanned work
out and owns no PR) is tagged as such and does *not* define the stage; the units that ship do.

Each stage change is **surfaced as it happens**: the worker diffs each read against the previous one
and fires a desktop notification (and an in-panel banner) when a root advances, becomes blocked,
recovers, or reaches done.

## Act on a stage

Per unit, the panel offers the controls Orca's APIs actually support, appropriate to the stage:

- **Open PR** / **Slack review** / **Jira** / **Specs** — jump to the artifacts.
- **Jump** — focus the agent's terminal (or open the workspace).
- **Nudge** — type a short message into a stuck agent's terminal and press Enter (seeded with a
  sensible default for the stage). A real write to the agent, so it only happens on your button press.
- **Peek** — read the tail of the agent's terminal (read-only) to see where it's stuck before acting.

## How it works

Orca's plugin host API exposes workspaces and agents but **not** the worktree lineage, so the
`trusted-worker` (`src/worker.ts`) shells out to `orca worktree list --json` / `orca agent list
--json`, joins them into a forest (`src/forest.ts`, pure), enriches each unit with its PR
(`gh pr view`) and finish-task loop state (`~/.claude/finish-task/<slug>/<pr>/state.json`), and folds
it into pipeline roots (`src/pipeline.ts`, pure and unit-tested). The panel (`src/panel.tsx`) renders
the selected root's stage, reloads on Orca's `agent.status.changed` / `workspace.changed` events, and
polls every 45 s so PR / CodeRabbit / review / CI moves (which fire no Orca event) still surface.

Control actions are worker requests: `navigate.focus` (`terminal.focus` / `workspace.open`),
`agent.nudge` (`terminal.sendText`), and `agent.tail` (`terminal.read`). Stage transitions are
detected in the worker (it holds the previous snapshot across reads) and announced via
`notifications.show`.

## Develop

```sh
orca plugin dev watch . --check --shot ./.orca/shots   # live reload + render checks + screenshots
orca plugin test .                                      # unit tests (pipeline logic + worker + panel render)
orca plugin check .                                     # render every scenario in src/panel.check.ts
orca plugin open local.agent-factory --panel agent-factory
```

## Capabilities

- `trusted-worker` — the worker runs Node and invokes the `orca` / `gh` CLIs to read lineage + PRs.
- `agent:read`, `workspace:read` — reload on agent/workspace events, and list a workspace's agents.
- `workspace:write` — focus a terminal / open a workspace when you jump to a unit (desktop app only).
- `terminal:send` — the **Nudge** action types into an agent's terminal.
- `terminal:read` — the **Peek** action reads an agent's terminal tail.
- `notifications:show` — a desktop notification on a stage transition.
- `storage:own` — remembers which root you have selected.

## Scope (v1)

v1 is deliberately **single-root-at-a-time**. It makes the pipeline that already exists today visible
and controllable for one unit of work. It does **not** implement spaces, cross-root dependency
graphs, the append-only event log, or any multi-root coordination — those are deferred to a future
v2 (space-level coordination).
