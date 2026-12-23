# CodeGraph and Context7

<!-- context7 -->
## Context7

Use Context7 MCP to fetch current documentation whenever the user asks about a
library, framework, SDK, API, CLI tool, or cloud service, including well-known
tools such as React, Next.js, Prisma, Express, Tailwind, Django, or Spring Boot.
This includes API syntax, configuration, version migration, library-specific
debugging, setup instructions, and CLI tool usage. Prefer Context7 over web
search for library docs.

Do not use Context7 for refactoring, writing scripts from scratch, debugging
business logic, code review, or general programming concepts.

Steps:

1. Always start with `resolve-library-id` using the library name and the user's
   question, unless the user provides an exact library ID in `/org/project`
   format.
2. Pick the best match by exact name match, description relevance, code snippet
   count, source reputation, and benchmark score. Use version-specific IDs when
   the user mentions a version.
3. Run `query-docs` with the selected library ID and the user's full question.
4. Answer using the fetched docs.
<!-- context7 -->

<!-- CODEGRAPH_START -->
## CodeGraph

This project has a CodeGraph MCP server (`codegraph_*` tools) configured.
CodeGraph is a tree-sitter-parsed knowledge graph of every symbol, edge, and
file. Use it for structural questions.

Prefer CodeGraph for:

- `codegraph_search`: where a symbol is defined.
- `codegraph_callers`: what calls a function.
- `codegraph_callees`: what a function calls.
- `codegraph_impact`: what changing a symbol could affect.
- `codegraph_node`: a symbol's signature, source, or docstring.
- `codegraph_context`: focused context for a task or area.
- `codegraph_explore`: several related symbols' source at once.
- `codegraph_files`: files under a path.
- `codegraph_status`: index health.

Use native search such as `rg` for literal text queries, comments, log messages,
or after you already have a specific file open.

Rules of thumb:

- For architecture or trace questions, start with `codegraph_context`, then use
  one focused `codegraph_explore` if source is needed.
- Do not grep first when looking up a symbol by name.
- Do not chain many `codegraph_node` calls; use `codegraph_explore` for grouped
  source.
- The index watcher can lag writes by about 500 ms, so do not re-query
  immediately after editing a file.

If `.codegraph/` does not exist and the MCP server reports "not initialized,"
ask the user whether to run `codegraph init -i`.
<!-- CODEGRAPH_END -->

## How to Navigate Efficiently

Use CodeGraph first for symbol structure when it is available:

1. `codegraph_context` for the concern or behavior.
2. `codegraph_explore` for the small related symbol set.
3. `codegraph_callers`, `codegraph_callees`, or `codegraph_impact` before a
   cross-cutting change.

Use `rg` for route strings, event names, error messages, configuration keys,
comments, and tests. Once a concrete file is known, read the narrow surrounding
range rather than scanning the entire repository.

Useful literal searches:

```bash
rg -n 'relay_event\(|relay_task_event\(' backend/relay backend/tests
rg -n '@router\.(get|post|put|patch|delete)' backend/relay/api
rg -n 'queryKey|invalidateQueries|setQueryData' web/src
rg -n 'RELAY_[A-Z0-9_]+' backend packages web docs
```

Do not search generated `dist/`, `.next/`, `node_modules/`, `.relay/`, or
`web/out/` unless the task specifically concerns an artifact produced there.
