# Agent Hierarchy

An Orca sidebar panel that shows **which agents and subagents belong to one parent** when a change
is spread across multiple repos. It reads Orca's own worktree lineage and the agents running in each
worktree, and draws it two ways — a **Tree** and a **Boards** dashboard — in a tab switcher.

## Two views

A `Tabs` switcher at the top picks the visualization; the choice is remembered.

- **Tree** (default) — the forest as nested rows (below). Best for seeing how one orchestrator fanned
  a change out across repos.
- **Boards** — one **box per activity** for fast navigation when you're juggling several at once.
  Each box is a `Collapsible`: collapsed it's a scannable status line (status dot + id + a one-line
  summary); opened it has a **references row** and then each worktree with the buttons to **act on
  it** — Open PR, Open Slack thread, Open Jira, and a jump button per running agent (focuses that
  agent's terminal).

  The references row links the box to its **documentation** and review:
  - **Specs** — the matching `CloudTalk-io/specs` initiative, resolved automatically from the Jira
    key (the worker lists the specs `initiatives/` folders once and matches `<KEY>-…`). When no
    initiative exists, a lighter **Search specs** button opens a GitHub search in the specs repo
    instead.
  - **Slack review** — the `finish-task` review-request thread (the message `/dispatch-task` /
    `/finish-task` posts asking for review), surfaced at the box level so it's one click from the
    dashboard. It comes from the loop state of whichever worktree in the box recorded one; each
    member row still carries its own **Slack** button when a box spans several review threads.
  - **Manual links** — a **＋ link** form attaches any http(s) doc (Notion, Google Doc, Confluence,
    …) to the box. Links are saved in the plugin's own storage, keyed by the box's Jira id when it
    has one — so they follow the ticket across repos and across the activity/ticket toggle — and each
    has a ✕ to remove it. The Tree view's detail card carries the auto **Specs** link too.

  Boxes are grouped by a **Jira id** when one can be derived (from the branch, else the PR title), or
  an **artificial id** otherwise. A `Group by` toggle picks how:
  - **By activity** (default) — lineage wins: a whole fan-out tree is one box, named by its single
    child ticket when the root has none; standalone worktrees sharing a ticket merge.
  - **By ticket** — the Jira key wins: every distinct key is its own box, even inside one tree; a
    worktree with no key stands alone.

  Boxes sort most-recently-active first (see the Sleeping control below), and the Jira link opens at
  `cloudtalk.atlassian.net/browse/<KEY>`.

  **Reorder** is remembered at two levels (keyed by Jira id when a box has one):
  - **Worktree rows inside a box** — ↑/↓ on each row arrange the worktrees the way you work them;
    **Reset rows** (in the box's references row) returns to lineage order.
  - **The boxes themselves** — ↑/↓ on each box, with **Reset order** in the toolbar to go back to the
    automatic recency sort.

  Both follow the same rule: the first move freezes the current order, later moves nudge it, and
  anything new falls in below.

  **Custom groups** gather related activities under one umbrella even when their Jira ids differ (an
  epic spread across INT-4527, INT-4699, INT-4769…). Open a box and click **group** in its references
  row (next to **＋ link**) — an inline picker lets you join an existing group or name a new one.
  Nothing shows until you ask for it. A grouped box carries a small chip (with **✕** to leave).
  Boxes sharing a name render together under a group header (status dot + ticket count); **✕** on the
  header dissolves it. Membership is remembered (by the box's doc key).

  Boards only cards **real activities** — a worktree with an agent, a PR, lineage, or a Jira key. A
  bare checkout sitting on `main` with none of those is left off, so the board isn't flooded by every
  repo you have cloned.

  Boxes are ordered **most-recently-active first** (Orca's `lastActivityAt`), so whatever you just
  touched is on top — even a chat agent that already flipped to `done` while it waits for you (that's
  why "newly active" can't rely on the live `working` flag). A **Sleeping** control then decides what
  happens to the dormant boxes — no live agent, not needing a human, and idle for over an hour:
  - **Active on top** (default) — awake boxes (a live agent, a red *needs-you* box, or activity in the
    last hour) float above the sleeping ones; each group keeps its recency/manual order.
  - **Hide sleeping** — drop the sleeping boxes entirely; the header notes how many were hidden.
  - **Keep in place** — no special treatment (honours the recency/manual order exactly).

## What the Tree shows

```
contacts / orchestrator        feat/cross-repo
  ├─ 🤖 Lead change             claude · ● working
  ├─ integrations / int-4527    int-4527 · PR #1375
  │    └─ 🤖 Wire contract      claude · ● working
  └─ phone / fix-csp            fix-csp
       └─ 🤖 CSP header         codex · ✓ done
```

- Each **worktree** is a node (repo / name, with its branch, linked PR, host and status).
- Child worktrees — the ones Orca records when you fan a change out with
  `orca worktree create --parent-worktree …` (orchestration does this automatically) — nest under
  their parent.
- Each **agent** (chat or terminal) running in a worktree appears as a leaf with its live state
  (`working` / `blocked` / `waiting` / `done`).
- Each first-level row leads with the **PR status**: `PR: N/A · Draft · Open · Comments · Approved`
  (plus `Merged` / `Closed`). `Comments` means a reviewer commented or requested changes.
- When a finish-task loop is running, its phase follows: `CodeRabbit (round N)` · `Review requested` ·
  `In review (r·c)` · `Needs human` · `Ready to merge`, with a `· CI ✗` marker when checks fail. The
  node icon + dot reflect this overall status; the detail card shows both as colored badges.

Status is shown two ways at once (shape + color, not color alone): a per-node **icon**
(`check` ready · `search` in review · `bell` review requested · `bot` CodeRabbit · `flag` needs human ·
`error` CI failing · `file` draft/readying) and a colored **dot** in the label
(🟢 success · 🟠 warning · 🔴 danger · 🔵 in progress · ⚪ neutral). Agent leaves carry a state dot too
(🔵 working · 🟠 waiting · 🔴 blocked · 🟢 done).

**Detail + links:** select a node to open a detail card with the PR state, mergeability, review
decision, CI tally, and buttons to **Open PR** and **Open Slack thread** (the review-request thread
finish-task posted). The Slack link needs `finish-task` to record the channel (see below).

**Active & linked** (default) hides idle standalone repos and shows only worktrees that run an agent
or sit in a parent/child tree. **All worktrees** shows everything. The panel reloads itself on
`agent.status.changed` and `workspace.changed`, and has a manual Refresh.

**Navigate:** double-click (or select + Enter) any node to jump to it. On an agent, the panel focuses
that agent's exact terminal pane; if it can't be resolved (e.g. a chat agent with no terminal), it
opens the agent's workspace instead. A worktree node opens that workspace.

## How it works

Orca's plugin host API exposes workspaces (`workspace.list`) and agents (`agents.list`) but **not**
the worktree lineage. Only the CLI carries `parentWorktreeId` / `childWorktreeIds`, so the
`trusted-worker` (`src/worker.ts`) shells out to `orca worktree list --json` and
`orca agent list --json`, joins agents onto worktrees by id, and builds the forest
(`src/forest.ts`, pure and unit-tested). The components panel (`src/panel.tsx`) renders it with the
native `Tree` component, and the **Boards** tab packs the same forest into initiative boxes via
`groupInitiatives(forest, mode)` (also pure in `src/forest.ts`). The Jira key for each worktree is
derived from its branch, and refined from the PR title in the worker when the branch has none.

PR + loop status is enrichment, added per worktree (bounded to the ones with a PR link or a live
agent, cap `ENRICH_CAP = 40`):

- **PR** — `gh pr view --json number,url,state,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup`,
  run in the worktree.
- **Loop** — read from `~/.claude/finish-task/<owner>__<name>/<pr>/state.json` (the finish-task
  skill's state), for `phase`, round counters, `needs_human`, and the Slack review-request.
- **Slack thread** — built from `review_request.permalink`, else `channel` + `message_ts`. This
  requires the small `finish-task` patch that records `channel`/`permalink` when it posts the review
  request (state files written before that patch have no channel, so the link is omitted for them).
- **Specs** — `gh api repos/CloudTalk-io/specs/contents/initiatives` lists the initiative folders
  (one call, cached ~5 min), and each worktree's Jira key is matched to a `<KEY>-…` folder. Fully
  fail-soft: no `gh`, not authed, or offline just means no auto specs link that round.

## Develop

```sh
orca plugin dev watch . --check --shot ./.orca/shots   # live reload + render checks + screenshots
orca plugin test .                                      # unit tests (forest logic + panel render)
orca plugin check .                                     # render every scenario in src/panel.check.ts
orca plugin open local.agent-hierarchy --panel agent-hierarchy
```

## Capabilities

- `trusted-worker` — the worker runs Node and invokes the `orca` CLI to read lineage.
- `agent:read`, `workspace:read` — so the panel reloads on agent/workspace events (read-only).
- `workspace:write` — to focus a terminal / open a workspace when you click a node (navigation only;
  the plugin calls `terminal.focus` and `workspace.open`, nothing else). Desktop app only.
- `storage:own` — remembers the filter, the view/grouping, the sleeping-box handling, custom groups,
  which nodes and boxes are expanded, the manual box and worktree-row order, and the documentation
  links you attach to a box.

## Known limits / next steps

- Lineage only appears once worktrees are created with a parent (orchestration / `--parent-worktree`).
  A flat set of top-level repos shows as separate roots.
- Scope is the local host (plus SSH targets on the same runtime). Paired environments would need a
  per-environment `orca … --environment` pass.
- If Orca later exposes lineage in the host API, the worker can drop the CLI shell-out.
