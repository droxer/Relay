# Web entry and transport

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Web transport boundary | `web/src/api.ts` | backend route and `web/src/types.ts` |
| Issues, project boards, and routines | `web/src/components/IssuesPage.tsx`, `BacklogPage.tsx`, `RoutinesPage.tsx` | `lib/issueQueues.ts`, `backlog.ts`, `routine.ts`, task API contract |

- **root `web/`** — Next.js web UI (static export served by the backend at the
  root path `/`; the backend registers the web catch-all last so explicit API
  routes take precedence; dev mode proxies API routes to the backend). Primary
  surfaces: threads, task backlog, recurring automations, agent configuration,
  teams, and channels. Includes the admin page (`AdminPage.tsx`) with a
  dashboard (`components/admin/dashboard/` — `DashboardView`, `KpiTile`,
  `NodeStatusCard`, `ActivityChart`, `ActivityFeed`, `TokenUsageChart`,
  `TopUsers`), node management (`NodeCard`, `AssignNodeDrawer`), and
  executor management (`ManageExecutorsDrawer`). The page's root is
  `components/RelayEntry.tsx`. The public landing page uses the global
  `styles.css`, and sign-in, waitlist, and password reset load through
  `components/AuthScreens.tsx`. Once `/auth/me` confirms the Account, the
  entry loads `App.tsx` with `styles/app.css` alongside the destination's
  chunk. Keep heavy surfaces such as `ProjectWorkspacePage` lazy. The entry
  renders the resolved screens directly to avoid Suspense's reveal delay.
  An open tab notices a newer deploy: each build's id (`NEXT_PUBLIC_RELAY_BUILD_ID`,
  set once in `next.config.ts`; `RELAY_BUILD_ID` pins it) is inlined and
  published at `/version.json`, and `lib/buildFreshness.ts` offers a reload and
  turns the next move to another page into a full load; a chunk a deploy
  removed reloads once (`lib/chunkReload.ts`, via `ScreenErrorBoundary`).

Mutation observers belong to individual actions under `web/src/hooks/mutations/`.
Their domain cache helpers are plain functions; callers must not initialize
unrelated mutations.

### Batch actions

Backlog, Issues and Automations pass visible selections from `useTaskSelection`
to `task-board/TaskBatchBar.tsx`. Keep confirmation, pending state, feedback
and retry handling in that component. Issues supplies its own project move
operation and eligible records. Add edit choices to `BatchTaskActions.tsx`
and their eligibility rules to `lib/batchTaskActions.ts`. Exercise the flow in
`web/interaction-tests/batchTaskActions.test.tsx`, including partial failures.

### Browser read

```text
web hook -> web/src/api.ts -> FastAPI route -> actor/access helper
         -> persistence query/projection -> JSON cache -> component
```

For a list-latency change, inspect all of the following before editing:

- response completeness, pagination, and summary/detail contracts;
- database filtering, ordering, indexes, and transferred columns;
- frontend query keys, polling interval, and cache merge behavior;
- mutations that change a second aggregate, such as a session updating a task.

The browser task board opts into `GET /tasks?view=summary`; the unqualified
public `GET /tasks` contract still returns complete task records. The global
Issues page owns its paged query and carries the active filters, sort and
positions. It gets full-collection counts with the visible rows. Open Task
records request the snapshot projection, and Activity has its own reader.
