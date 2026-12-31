# Relay technical design

Every agent must apply this guide when designing, implementing or reviewing
a feature. Choose the simplest design that satisfies the current requirements,
preserves Relay's guarantees and leaves the next change easy to understand.

## Start with the existing flow

Describe the observable outcome and what must stay unchanged. Trace the
closest existing operation from its entry point to the module that owns the
decision. Identify where the result is stored and who reads it.

Use the [system architecture](docs/system-architecture.md) for boundaries,
the [architecture guide](docs/agents/architecture.md) for affected consumers
and the [relevant agent guides](AGENTS.md#technical-guides) for implementation
rules. Check the status of relevant [architecture decisions](docs/adr/README.md)
and verify current behavior against code and tests.

## Keep the design small

- **Give each rule one owner.** Extend the responsible module. Keep adapters
  focused on translating inputs and outputs. Use [Relay terms](GLOSSARY.md)
  consistently so callers can recognize the same concept across modules.
- **Keep the path easy to trace.** Prefer direct calls and explicit inputs,
  outputs and side effects. Extract a helper when it names a meaningful
  operation, isolates a difficult boundary or keeps one rule consistent.
  Similar-looking code can stay separate when it changes for different reasons.
- **Justify added complexity.** Before adding a dependency, abstraction,
  configuration option, cache or background job, explain which current
  requirement the existing approach cannot meet. Defer speculative extension
  points. Measure the bottleneck before optimizing for performance.
- **Store each fact once.** Derive summaries from authoritative state.
  If a projection needs persistence, define how it stays current and how to
  rebuild it. Session and Task event logs remain authoritative.

For example, a new Task count on Home can use the existing queue rule when
the client has the complete input. If the client only has one page, compute
the total in the owning backend query. Check that the count and list agree
across page boundaries before considering a separate counter.

## Preserve system guarantees

- The backend authorizes and queues work. Only Daemons execute Agents.
  Validate inputs at trust boundaries, enforce ownership and workspace
  isolation, and keep credentials out of responses and logs.
- For a changed [API](docs/api.md), event or protocol, identify producers
  and consumers. Explain how existing data and older clients behave during
  rollout. Include migration and recovery steps when stored data changes.
- For work that can be interrupted or retried, define what survives a
  failure, how duplicate delivery is handled and how callers learn the
  outcome. Exercise the failure that would cause the most harm.

## Scale the design note to the risk

For a local change, a short explanation in the implementation plan is enough.
For changes crossing module boundaries or affecting durable state, permissions
or public contracts, cover these points in the feature plan or
[spec](docs/agents/issue-tracker.md) before implementation.

1. **Outcome** — What changes for the caller, and what stays unchanged?
2. **Ownership** — Which module decides, what data flows through it and
   which consumers are affected?
3. **Trade-off** — What simpler option was considered? Which concrete
   constraint makes the chosen approach worth its cost?
4. **Recovery** — What happens on failure, retry or rollback?
5. **Evidence** — Which tests or measurements will demonstrate the outcome
   and protect existing behavior?

Record durable architectural decisions through the [ADR process](docs/agents/domain.md).
Call out conflicts with accepted decisions explicitly.

## Review before handoff

- [ ] Can a maintainer trace the change and find the owner of each rule?
- [ ] Does every new layer, dependency and stored value serve a current need?
- [ ] Do affected consumers agree on behavior, including failure and recovery?
- [ ] Do focused tests cover the changed behavior and its main risk?
- [ ] Have the applicable [verification checks](docs/agents/verification.md)
      run, with results and remaining risks reported?
