# Published skills

## Summary

Relay stores a published skill once in the control plane and resolves who
receives it at dispatch time. A publication is not copied into every agent
record. Assignments target a user, team, project, agent, or the
organization, so membership changes automatically affect later runs.

The design follows the useful parts of other agent platforms: a central
catalog, user and workspace scopes, immutable portable bundles, explicit
version selection, and administrative organization scope. Relay keeps its own
stronger execution boundary: the backend never runs an agent and daemons only
receive the exact revisions authorized for one command.

## Model

The four concepts are deliberately separate:

1. **Publication** — identity, ownership, visibility, source, and revision
   pointers for a catalog entry.
2. **Revision** — an immutable manifest of paths and content digests.
3. **Assignment** — the target scope, delivery requirement, invocation policy,
   and revision pin.
4. **Materialization** — a command-scoped daemon view assembled immediately
   before execution.

Visibility answers who may discover a publication. Assignment answers where it
is available. Neither implies the other.

The catalog shows authorization for the signed-in User's own Agents, including
inherited user, team, and organization scopes and legacy direct grants. Project
assignments apply only inside their Project and are excluded from this reading.
The authorization filter separates available public Skills from Skills already
assigned to the User's Agents. Each Skill card opens authorization directly.
The detail view supports individual Agent authorization and an assignment for
all current and future Agents. Removing that user assignment preserves direct,
team, and organization assignments; inherited access is managed at its source.

### Assignment scopes

| Scope | Meaning |
|---|---|
| `user` | Every current and future agent owned by that user |
| `team` | Agents currently in the team |
| `project` | The lead and enabled project members, only for runs in that project |
| `agent` | One logical agent |
| `org` | Every user agent; administrator-only to assign |

More specific scopes override less specific scopes for the same publication:
`org < user < team < project < agent`. Assignments are evaluated on every
dispatch; Relay does not fan them out into per-agent grants.
An explicit or suggested assignment at a more specific scope suppresses
automatic delivery from a less specific scope for that publication.

The Agent's Skills tab lists node-local inventory alongside managed skills
effective outside a Project, including user, team, organization, and Agent
assignments. Project-only assignments apply within that Project's runs. A direct
Agent assignment can be revoked from the tab; inherited assignments are managed
at their original scope in the skill catalog.

### Assignment policy

- `mode`: `optional`, `required`, or `suggested`.
- `invocation`: `implicit` or `explicit`. Suggested assignments must be
  explicit and are not automatically materialized.
- `pin`: `stable`, `latest`, or an exact `{revisionId}`.

Optional failures produce a thread notice and allow the run to continue.
Required failures block dispatch or daemon execution. This includes a missing
revision, lost visibility, unsupported daemon capability, failed blob fetch,
or invalid materialization.

## Agent Skills specification

Published bundles validate the Agent Skills core fields and supported runtime extensions:

- Names are lowercase hyphen-separated identifiers of at most 64 characters.
- `SKILL.md` requires `name` and `description`; supported optional frontmatter
  is validated by type and length and unknown fields are rejected.
- Runtime extensions `disable-model-invocation` and `user-invocable` must be
  booleans; `argument-hint` must be a nonempty string of at most 1024 characters.
  Metadata values may also be one nested map of strings (for example, credits).
  Original files are preserved; these runtime hints do not replace Relay's
  assignment invocation policy. Malformed YAML and unsupported types remain
  per-Skill import failures.
- The installed directory leaf always matches the frontmatter name.
- Catalog collisions add a parent namespace such as `alice/code-review`; they
  never rewrite the leaf into a nonconforming name.
- Pi receives paths from a named immutable run view rather than hash-named
  content-store directories.

Compliance is enforced by the skills test suites under `backend/tests/`
(bundle, store, import, grants, routes, and dispatch coverage).

## Storage

Catalog metadata, immutable revision manifests, assignments, and their events
live in the configured database. Bundle bytes use a storage abstraction:

```text
<relay-state>/skills/objects/<sha256[0:2]>/<sha256[2:]>
```

The initial implementation is `LocalSkillObjectStore`. Objects are addressed
by SHA-256, written atomically, created with mode `0600`, and verified on read.
The database stores the digest and byte count, not new blob content. A nullable
legacy content column remains temporarily so upgraded installations can read
objects published by older builds.

`SkillObjectStore` is the extension seam for object storage; catalog and
dispatch code do not depend on the filesystem layout. With
`RELAY_BLOB_STORE=r2`, `BlobSkillObjectStore` keeps objects in R2 under
`skills/objects/<sha256[0:2]>/<sha256[2:]>`, reading the data dir as a fallback
for objects an earlier build wrote there and copying them up on read;
`relay migrate-blobs-to-r2` moves the rest.

Limits are enforced before publication: 300 files, 1 MiB per file, and 4 MiB
per revision. Paths must be confined relative paths, `SKILL.md` is required,
and manifest frontmatter must agree with the catalog name.

## Revisions and portability

Every edit, upload, or re-import creates a new immutable revision.

For GitHub publishing, leaving the directory blank discovers all Skills from
one repository archive and publishes them as separate catalog entries. The
result lists created Skills and failures per directory; a rejected Skill does
not prevent valid siblings from being published. Names come from `SKILL.md`.
An explicit directory publishes only that Skill. Each entry retains its own
source directory for re-importing; repository imports are limited to 100 Skills.

- `currentRevisionId` is the newest revision (`latest`).
- `stableRevisionId` is initialized to revision 1 and changes only through an
  explicit promotion.
- Exact revision pins never float.

Publication owners can select **Use as stable** on a revision in the web
revision history. Shared assignments use that revision on their next run;
uploading or re-importing alone does not promote it. The current stable
revision is labeled in the history.

`GET /api/v1/skills/{id}/export?channel=stable|latest` returns a portable ZIP
containing the original bundle paths. Export reads through the object-store
interface and is subject to the same visibility rules as catalog detail.

## API

Catalog:

- `GET /api/v1/skills`
- `POST /api/v1/skills`
- `POST /api/v1/skills/import`
- `GET /api/v1/skills/{id}`
- `PATCH /api/v1/skills/{id}`
- `DELETE /api/v1/skills/{id}`
- `POST /api/v1/skills/{id}/revisions`
- `POST /api/v1/skills/{id}/revisions/{revisionId}/promote`
- `POST /api/v1/skills/{id}/import`
- `GET /api/v1/skills/{id}/export`

Assignments:

- `POST /api/v1/skills/{id}/assignments`
- `DELETE /api/v1/skills/{id}/assignments/{assignmentId}`

The older per-agent grant endpoints remain as a compatibility layer. Direct
v1 grants override inherited assignments for the same skill during migration;
new web flows create scoped assignments.

## Dispatch and daemon isolation

The backend resolves effective assignments to immutable revision manifests.
Run commands carry paths, byte counts, and digests only. A daemon fetches a blob
only when it is absent from its verified content-addressed cache. The blob
endpoint authenticates the daemon and checks that the digest belongs to that
specific command.

Each run gets an immutable skill view. All six runtimes receive the assigned
skill names and `SKILL.md` paths in the task prompt. The prompt instructs the
agent to read every required skill before starting work, stop and report any
it cannot read, and use optional skills when relevant. Sandboxed Claude and
Codex also receive isolated config directories. Local Claude and Codex keep
their native configuration. Pi also receives explicit `--skill` paths with
discovery disabled. Node-local inventory stays separate from managed assignments.

The daemon reports prepared skill IDs in `run.executing`. Relay checks them
against the issued bundle and records an `agent.skills` event in Thread history
with the run ID, delivered revisions, assignment modes and any skips. Older
daemons can report skips alone. Delivery confirms preparation only. It cannot
verify that the model read or followed a file.

## Authorization and governance boundary

- Owners may revise, promote, update, and delete their publications; visible
  publications may be exported.
- A caller may assign a visible publication only to a target they own.
- Organization assignments require an administrator.
- Private publications can be viewed and used only by their owner; `public`
  publications are discoverable and usable by all signed-in users. Only the
  owner may edit, publish revisions, change visibility, or delete a publication.
  Public visibility does not assign a skill automatically: each user chooses
  which of their agents or scopes receives it. Making a skill private again
  blocks other users from reading or downloading it and skips it on their
  subsequent runs, even when an assignment or grant still exists.
- Soft deletion and immutable events keep historical failures explainable.

Approval workflows, scanning attestations, quarantine, and cross-organization
marketplaces are intentionally later governance layers. The assignment and
stable-channel model is designed so those checks can be inserted before
promotion or dispatch without changing daemon delivery.

## Object-storage extension

When Relay adds remote object storage, implement the existing
`SkillObjectStore` protocol and select it in `skill_store_from_env`. Required
properties are content-addressed keys, atomic visibility after a successful
put, digest verification, bounded reads, and no public object URLs. Database
events and revision manifests remain authoritative.


### Upgrading skill visibility

Migration `20261112_0124` renames the former `org` publication visibility to
`public`; `private` publications keep their owner-only audience. Stop old
backend writers before running `make backend-migrate`, then deploy the updated
backend and web client together. API create, import, and update requests now
accept `private` or `public`. The migration updates catalog projections and
appends visibility events so event replay agrees without rewriting earlier
history. Downgrading appends the reverse events and restores `org` validation.
The administrator-only `org` assignment target remains a separate delivery scope.
