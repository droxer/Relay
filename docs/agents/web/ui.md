# UI and responsive layout

## Design preview

Before implementing any UI change, including copy, styling and interaction
changes, show the user the proposed result and wait for approval. Use a
mockup, annotated screenshot or isolated prototype. For a copy-only change,
show the current and proposed wording in context. Include affected states
and screen sizes when the design differs between them.

## Implementation

Keep shared CSS in `web/src/styles/app.css`. Load feature styles with their
owner through `styles/features/`. Keep shared Drawer defaults before mobile
overlays in `app.css` and form-specific styles with their feature. The later
`relay-overrides` layer keeps native touch and responsive rules authoritative
across route-loading order.

For layout or touch changes, check [browser and phone tests](../verification.md).
For a new public route, check History API state, deep links and the backend
catch-all alongside the app router.

- **Home's queue is derived; only snoozes are stored.** `/home` is the signed-in landing (`APP_HOME_PATH`; `/`, a finished sign-in, and an unusable `returnTo` all land there). Its "Up next" queue is `homeQueue` (`web/src/lib/homeQueue.ts`), computed once in `AuthenticatedApp` from the tasks, threads, and computers the app already loads — it feeds both Home and the rail badge, which counts only the `paused` and `needs_you` tiers. Tiers: a live run's open permission prompt; a task waiting on its responsible person (the Tasks `needs_me` rule) or in review; blocked work or a dark computer of yours while your work waits to start; overdue work, intake with no project, and a finished thread's `nextSteps`. A row never answers, approves, accepts, or sends from Home: it opens the thread (or the task record, computer, or intake list) where that happens; snoozing is its only in-place action. A snooze stores `{key, stamp}` on the Account (`homeSnoozes`, `backend/relay/security/home_snoozes.py`, through `PATCH /auth/preferences`) and hides the item only while its stamp is unchanged; the server never interprets either.
- **Onboarding progress is derived; only choices are stored.** The wizard's steps (Computer connected with a ready runtime → Agent available → a completed run) are computed by `onboardingProgress` in `web/src/lib/onboarding.ts` from the nodes, agents, and threads the app already loads — never persisted. The Account's `onboarding` preference (`introSeenAt`, `dismissedAt`, `closedCards`) holds only what the person chose; clients send intents through `PATCH /auth/preferences` and the server stamps them (`backend/relay/security/onboarding.py`). Migration `20261016_0098` dismisses the wizard for every pre-existing account. Guide: `docs/guides/accounts.md`.
