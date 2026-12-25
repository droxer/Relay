import { readStyleSource } from "./readStyleSource.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolve } from "node:path";

import { activityChartMetrics } from "../src/lib/activityChart.ts";

const readWeb = (path: string) => readStyleSource(resolve("web", path));

describe("reviewed design regressions", () => {
  it("keeps record detail tabs visible on mobile routes", () => {
    const responsive = readWeb("src/styles/responsive.css");

    // The shared hiding rule must have lower specificity than route overrides.
    // Merely finding a later `position: static` does not prove it wins.
    assert.match(responsive, /\.messenger-shell:where\(\[data-route\]:not\(\[data-route="main"\], \[data-route="home"\]\)\) \.page-header-lead\s*\{/);
    assert.doesNotMatch(responsive, /\.messenger-shell\[data-route\]:not\(\[data-route="main"\]\) \.page-header-lead\s*\{/);

    for (const route of ["agents", "workflows", "projects"]) {
      assert.match(
        responsive,
        new RegExp(`\\.messenger-shell\\[data-route="${route}"\\] \\.page-header-lead[\\s\\S]*?position:\\s*static`),
        `${route} must restore the header lead that contains its tabs`,
      );
    }
  });

  // Agent Back/discard behavior is exercised in e2e/frontendRecovery.spec.ts.

  it("uses compact pagination on narrow screens, including its page readout", () => {
    const pager = readWeb("src/components/ui/Pagination.tsx");
    assert.match(pager, /useMediaQuery\("\(max-width: 820px\)"\)/);
    assert.match(pager, /const isCompact = compact \|\| narrow;/);
    assert.match(pager, /const numbers = isCompact \? \[\] : pageNumbers/);
    assert.match(pager, /\{isCompact[\s\S]*?pagination_range_compact/);
  });

  it("does not display a failed token total as a measured value", () => {
    const dashboard = readWeb("src/components/admin/dashboard/DashboardView.tsx");
    assert.match(dashboard, /value=\{tokens\.isError \|\| tokens\.isLoading \? dash : formatCompact\(tokens\.fresh, i18n\.language\)\}/);
    assert.match(dashboard, /hint=\{tokens\.isError \? t\("workspace.load_failed"\)/);
  });

  it("keeps project member actions discoverable without hover", () => {
    // The whole row is the edit button, with a chevron that never hides.
    const panel = readWeb("src/components/ProjectMembersPanel.tsx");
    assert.match(panel, /<button type="button" className=\{className\}[^>]*onClick=\{onEdit\}/);
    assert.match(panel, /<RowOpen className="project-member-row-open"/);
  });

  it("reads artifacts through the authenticated client before copying content", () => {
    const header = readWeb("src/components/artifact/ArtifactPreviewHeader.tsx");
    assert.match(header, /const text = await readArtifactText\(sessionId, artifact\.id\);\s*await navigator\.clipboard\.writeText\(text\);/);
  });

  it("preserves a visible unavailable state for failed dashboard data", () => {
    const dashboard = readWeb("src/components/admin/dashboard/DashboardView.tsx");
    const sessionHook = readWeb("src/hooks/useDashboardSessions.ts");
    const tokenHook = readWeb("src/hooks/useTokenUsage.ts");

    assert.match(dashboard, /const sessionsReady = !sessionsQuery\.isLoading && !sessionsQuery\.error;/);
    assert.match(dashboard, /<TopUsers[\s\S]*?error=\{sessionsQuery\.error\}/);
    assert.match(sessionHook, /isError: boolean/);
    assert.match(tokenHook, /isError:/);
  });

  it("lets agent and team routes distinguish failed loads from empty results", () => {
    const agents = readWeb("src/hooks/useUserAgents.ts");
    const teams = readWeb("src/hooks/useTeams.ts");

    assert.match(agents, /error: string \| null/);
    assert.match(teams, /error: string \| null/);
  });

  it("keeps chart scale padding separate from the reported data peak", () => {
    assert.deepEqual(activityChartMetrics([]), { dataPeak: 0, scaleMax: 4 });
    assert.deepEqual(
      activityChartMetrics([{ date: "2026-08-29", count: 2, completed: 0, failed: 0 }]),
      { dataPeak: 2, scaleMax: 4 },
    );
    assert.deepEqual(
      activityChartMetrics([{ date: "2026-08-29", count: 7, completed: 0, failed: 0 }]),
      // The ceiling rounds up so four gridlines read 2/4/6/8; the peak stays 7.
      { dataPeak: 7, scaleMax: 8 },
    );
  });

  it("keeps workspace destinations primary and puts secondary routes in More", () => {
    const nav = readWeb("src/components/SideNav.tsx");
    const responsive = readWeb("src/styles/responsive.css");

    // Hidden by specificity, not !important: shell + panel + button class
    // outranks every `.sidenav-btn` display rule in sidenav.css.
    assert.match(responsive, /\.messenger-shell \.sidenav-panel \.sidenav-btn\.sidenav-secondary-item[^{]*\{[^}]*display:\s*none;/s);
    assert.doesNotMatch(responsive, /\.sidenav-secondary-item[^{]*\{[^}]*!important/s);

    // The secondary destinations live in the More sheet, as one MORE_GROUPS
    // table rendered by MobileMoreSheet, so the check reads the table rather
    // than the markup it expands to.
    const table = nav.match(/const MORE_GROUPS[\s\S]*?\n\];/)?.[0];
    assert.ok(table, "SideNav must declare a MORE_GROUPS table");
    for (const route of ["routine", "agents", "workflows", "computers", "skills", "settings", "admin"]) {
      assert.match(table, new RegExp(`route: "${route}"`));
    }
    // Sections and order match the desktop rail's groups.
    const headings = [...table.matchAll(/labelKey: "(nav\.[a-z_]+)", routes/g)].map((match) => match[1]);
    assert.deepEqual(headings, ["nav.workspace", "nav.workforce", "nav.infra", "nav.manage"]);
    const workspace = nav.match(/aria-label=\{t\("nav\.workspace"\)\}>([\s\S]*?)<\/div>/)?.[1];
    assert.ok(workspace, "SideNav must keep a Workspace group");
    assert.deepEqual([...workspace.matchAll(/data-nav="([a-z]+)"/g)].map(match => match[1]), ["backlog", "routine", "projects"]);
    const resources = table.split('labelKey: "nav.infra"')[1]!.split('labelKey: "nav.manage"')[0]!;
    assert.deepEqual([...resources.matchAll(/route: "([a-z]+)"/g)].map(match => match[1]),
      ["computers", "skills", "connections", "channels"]);
    // Still real links, and still the app's own client-side navigation.
    const sheet = readWeb("src/components/MobileMoreSheet.tsx");
    assert.match(nav, /<MobileMoreSheet[\s\S]*?groups=\{visibleMoreGroups\(isAdmin\)\}[\s\S]*?onNavigate=\{handleRouteClick\}/);
    assert.match(sheet, /<a[\s\S]*?href=\{hrefForRoute\(route\)\}[\s\S]*?onNavigate\(event, route\)/);
    // Sign out stays out of the destination list.
    assert.ok(sheet.indexOf("</nav>") < sheet.indexOf("runThenClose(onLogout)"), "Sign out must follow the destination nav");
    assert.doesNotMatch(nav, /channelsHint|coming_soon_short/);
  });

  it("uses a one-pane list/detail flow for agents and teams on mobile", () => {
    const agents = readWeb("src/components/AgentsPage.tsx");
    const teams = readWeb("src/components/TeamsPage.tsx");
    const agentStyles = readWeb("src/styles/agents.css");
    const teamStyles = readWeb("src/styles/teams.css");

    assert.match(agents, /data-view=\{detailAgent \? "detail" : "list"\}/);
    assert.match(agents, /className="agents-mobile-back"/);
    assert.match(agentStyles, /\.agents-page\[data-view="list"\]\s+\.agents-detail\s*\{[^}]*display:\s*none/s);
    assert.match(agentStyles, /\.agents-page\[data-view="detail"\]\s+\.agents-roster\s*\{[^}]*display:\s*none/s);

    assert.match(teams, /data-view=\{selectedTeam \? "detail" : "list"\}/);
    assert.match(teams, /className="teams-mobile-back"/);
    assert.match(teamStyles, /\.teams-page\[data-view="list"\]\s+\.teams-detail\s*\{[^}]*display:\s*none/s);
    assert.match(teamStyles, /\.teams-page\[data-view="detail"\]\s+\.teams-roster\s*\{[^}]*display:\s*none/s);
  });

  it("keeps empty states free of a decorative layer", () => {
    const emptyState = readWeb("src/components/RelayEmptyState.tsx");
    const board = readWeb("src/components/BoardEmpty.tsx");
    const styles = readWeb("src/styles/empty-state.css");

    // No plate frame, crop ticks, corner doodle, watermark glyph, or orbit
    // ring: an empty state composes from type, spacing, and one mark tile.
    for (const source of [emptyState, board]) {
      assert.doesNotMatch(source, /marginalia|RelayDoodle|relay-plate|relay-bleed-mark/);
    }
    assert.doesNotMatch(styles, /relay-bleed-mark|relay-plate|marginalia|--et-tick/);
    assert.doesNotMatch(styles, /\.relay-empty(-avatar)?::(before|after)/);
    // Empty states render settled. The one exception is the new-thread
    // landing, whose pieces rise in once as the welcome (the calm pass,
    // 2026-10-22) — so a rise may only ever be scoped to .transcript-empty.
    for (const rule of styles.matchAll(/([^{}]+)\{[^}]*animation:\s*rise/g)) {
      assert.match(rule[1], /^\s*\.transcript-empty\b/, `rise outside the landing: ${rule[1].trim()}`);
    }
  });

  it("associates reviewed select triggers with their visible labels", () => {
    const taskDrawer = readWeb("src/components/task-board/TaskDrawer.tsx");

    assert.match(taskDrawer, /labelId=\{priorityLabelId\}[\s\S]*?aria-labelledby=\{priorityLabelId\}/);
  });

  it("reserves fallback space for markdown images", () => {
    const markdownStyles = readWeb("src/styles/markdown.css");
    assert.match(markdownStyles, /\.md-body img\s*\{[^}]*aspect-ratio:\s*auto 16 \/ 9/s);
  });

  it("insets a rendered file body, and never via the transcript's prose class", () => {
    /* Every surface that shows a whole file renders <Markdown variant="document">,
       which emits .doc-prose — .agent-prose is the TRANSCRIPT's class and cannot
       appear inside an artifact body. Two sheets in a row insets their document
       by naming .agent-prose there, so the rule matched nothing and the file sat
       flush against the panel edge with its text clipped at the border. Both the
       gutter and the class it hangs on are asserted, because the gutter passing
       through a dead selector is exactly what this looked like. */
    const artifact = readWeb("src/styles/artifact.css");
    const workspace = readWeb("src/styles/workspace-files.css");
    // Selectors only: both sheets NAME .agent-prose in the comment explaining
    // why it must not be used here, and a comment is not a rule.
    const rules = (sheet: string) => sheet.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [name, sheet] of [["artifact.css", artifact], ["workspace-files.css", workspace]] as const) {
      assert.ok(
        !/\.(?:artifact-viewer-body|workspace-preview-viewport)[^{;]*\.agent-prose[^{;]*\{/.test(rules(sheet)),
        `${name} insets a file body through .agent-prose, which never renders there`,
      );
    }
    assert.match(artifact, /\.artifact-viewer-body > \.doc-prose\s*\{[^}]*padding:\s*var\(--doc-inset-block\) var\(--doc-inset-inline\)/s);
    // Prose and source share the inset: differing values jolt the text sideways
    // on every Preview/Source toggle of one file.
    assert.match(artifact, /\.artifact-viewer-body > \.code-view\s*\{[^}]*margin:\s*var\(--doc-inset-block\) var\(--doc-inset-inline\)/s);
    // A panel a few hundred pixels wide cannot spend the page's 32px a side.
    assert.match(readWeb("src/styles/thread-space.css"), /\.thread-space-panel\s*\{[^}]*--doc-inset-inline:/s);
  });

  it("keeps one dismissal in the panel header and backs out from the file's row", () => {
    /* The panel header used to swap its title for a `← Files` button whenever a
       file was open, seating a back control and the close control side by side
       in one row — two controls that both read as "get me out of here", and a
       panel whose identity row disappeared the moment you used it. The header
       now always states the panel's name and carries only the close; going back
       is the file header's job, one row down, where the project Files tab had
       been putting it all along. */
    const panel = readWeb("src/components/space/ThreadSpacePanel.tsx");
    assert.match(panel, /<h2 className="thread-space-title"[^>]*>\s*\{fileRunId \? t\("space.reply_files"\) : panelName\}/);
    assert.ok(
      !/thread-space-header[\s\S]{0,400}onSelectArtifact\(null\)/.test(panel),
      "the panel header backs out of a file again, beside its close button",
    );
    assert.match(panel, /<ArtifactPreviewHeader[\s\S]{0,350}onBack=\{\(\) => \{\s*setTab\("thread"\);\s*onSelectArtifact\(null\);/);

    // One back control, one spelling of it, on every surface a file opens on.
    for (const surface of [
      "src/components/space/ThreadSpaceFiles.tsx",
      "src/components/artifact/ArtifactPreviewHeader.tsx",
    ]) {
      assert.match(readWeb(surface), /<FilePaneBack/, `${surface} rolls its own back control`);
    }
  });

  it("gives a workspace file one set of controls, wherever it opens", () => {
    /* The switch used to sit in the panel header on one surface and in the body
       on another, spelled "Preview/Source" here and "Rendered/Source" there,
       with a download on only one of the three. All three now mount the same
       component in the file's own header row. */
    const surfaces = [
      "src/components/workspace/WorkspaceFilePanes.tsx",
      "src/components/space/ThreadSpaceFiles.tsx",
    ];
    for (const surface of surfaces) {
      assert.match(readWeb(surface), /<WorkspaceFileActions/, `${surface} builds its own file controls`);
    }
    for (const surface of ["src/components/ProjectWorkspaceFiles.tsx", "src/components/task-record/RecordWorkspace.tsx"]) {
      assert.match(readWeb(surface), /<WorkspaceFilePanes/, `${surface} must reuse the shared file panes`);
    }
    // The preview is controlled: a header cannot read state its sibling holds.
    assert.ok(
      !/ToggleGroup/.test(readWeb("src/components/workspace/WorkspaceFilePreview.tsx")),
      "the preview body renders its own view switch again",
    );
  });

  it("dims the page behind an overlay with a restrained cool scrim in both themes", () => {
    // Cool Mist uses blue-charcoal depth. Keep it dark and low-chroma so the
    // scrim dims the underlying content without becoming a colored overlay.
    const palette = readWeb("src/styles/tokens/palette.css");
    const scrims = [...palette.matchAll(/--scrim:\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/g)];
    assert.equal(scrims.length, 2, "one scrim per register");
    for (const [declaration, r, g, b, opacity] of scrims) {
      const [red, green, blue] = [r, g, b].map(Number);
      assert.ok(red <= green && green <= blue, `${declaration} must lean cool`);
      assert.ok(blue - red <= 24 && blue <= 64, `${declaration} must remain dark and low-chroma`);
      assert.ok(Number(opacity) > 0 && Number(opacity) < 1, `${declaration} must dim without hiding the page`);
    }
  });

  it("lays the record drawer out like the record pages it mirrors", () => {
    const view = readWeb("src/components/task-record/TaskRecordView.tsx");
    const styles = readWeb("src/styles/task-record.css");
    const actions = readWeb("src/components/task-record/TaskRecordActions.tsx");
    // Tabs sit on the drawer header's rule and the band runs flush, as on /agents.
    assert.match(view, /bodyClassName="record-drawer-body"/);
    assert.match(styles, /\.adm-drawer-body\.record-drawer-body\s*\{[^}]*padding:\s*0/);
    assert.match(styles, /\.adm-drawer-head:has\(\+ \.record-drawer-body\)\s*\{[^}]*border-bottom:\s*0/);
    assert.doesNotMatch(styles, /\.record-drawer \.record-band\s*\{[^}]*border-top/);
    // Record actions are the quiet 32px tier every other record header uses.
    assert.doesNotMatch(actions, /size="cta"/);
    assert.match(actions, /<ActionEdit/);
  });

  it("browses a record's files with the project workspace's explorer, not a boxed copy", () => {
    const record = readWeb("src/components/task-record/RecordWorkspace.tsx");
    // The record's sheet is two files: the drawer chrome, then its tab panels.
    const styles = readWeb("src/styles/task-record.css") + readWeb("src/styles/record-panels.css");
    // Same path bar as the project: live source and the refresh at its end.
    assert.match(record, /homeStatus=\{workspaceHomeStatus\(fileQuery\.data\)\}/);
    assert.match(record, /barActions=/);
    // No second heading over the explorer, and no bordered card around it.
    assert.doesNotMatch(record, /record-panel-title/);
    assert.doesNotMatch(styles, /\.record-workspace-files\s*\{[^}]*border:/);
    // A task record has no Workspace tab: its project page (or, for an
    // automation run, the routine's Runs tab) browses the live folder.
    const page = readWeb("src/components/task-record/TaskRecordPage.tsx");
    assert.doesNotMatch(page, /<RecordWorkspace\b/);
    assert.doesNotMatch(page, /<TabsContent value="workspace"/);
  });

  it("reads a task's files in place beside their list, not in a second drawer", () => {
    const list = readWeb("src/components/task-record/RecordArtifacts.tsx");
    const preview = readWeb("src/components/task-record/RecordArtifactPreview.tsx");
    const page = readWeb("src/components/task-record/TaskRecordPage.tsx");
    const styles = readWeb("src/styles/task-record.css") + readWeb("src/styles/record-panels.css");
    assert.doesNotMatch(list, /useArtifactViewer/, "picking a file must not stack the artifact drawer over the record");
    assert.match(list, /lazy\(\(\) => import\("\.\/RecordArtifactPreview"\)/, "the viewers load with the first file, not the record");
    // One set of file controls, the artifact drawer's header and body.
    assert.match(preview, /<ArtifactPreviewHeader[\s\S]*?onBack=\{onBack\}/);
    assert.match(preview, /<ArtifactBody\b/);
    assert.match(page, /<TabsContent value="artifacts" className="record-artifacts-panel">\s*<RecordArtifacts/);
    // Flush like the Runs split, folding to one pane by its own width.
    assert.match(styles, /\.record-drawer \.workspace-body > \.record-artifacts-panel\s*\{[^}]*padding:\s*0/);
    assert.match(styles, /@container record-artifacts \(max-width: 640px\)/);
  });
});

describe("team and workflow tokens", () => {
  const workflow = [
    "styles/workflow.css",
    "styles/workflow-editor.css",
    "styles/workflow-library.css",
    "styles/workflow-progress.css",
    "styles/workflow-task.css",
    "styles/workflow-detail.css",
    "components/workflow/WorkflowGraph.module.css",
  ].map((file) => readWeb(`src/${file}`)).join("\n");
  const collab = readWeb("src/styles/collab-style.css");

  it("draws marks and rails from tokens, not raw values", () => {
    assert.doesNotMatch(collab, /\.collab-style-arrow\s*\{[^}]*\b16px/s);
    assert.doesNotMatch(workflow, /\.workflow-timeline-step:not\(:last-child\)::before\s*\{[^}]*(?<![-\w])(?:0\.5|1)px/s);
    assert.doesNotMatch(workflow, /opacity:\s*0\.\d/);
    assert.doesNotMatch(workflow, /color-mix\(in oklab, var\(--warn\)/);
  });

  it("keeps workflow cards and marks on whatever plane holds them", () => {
    // --surface-1 reads sunken on the dark drawer and vanishes on the light one.
    assert.doesNotMatch(workflow, /\.workflow-step-card\s*\{[^}]*background:\s*var\(--surface-1\)/s);
    assert.doesNotMatch(workflow, /\.workflow-timeline-head > \.workflow-step-index\s*\{[^}]*background/s);
  });

  it("marks a team lead with the shared LeadBadge", () => {
    const picker = readWeb("src/components/TeamMemberPicker.tsx");
    assert.match(picker, /<LeadBadge/);
    assert.doesNotMatch(picker, /label=\{t\("project\.lead_badge"\)\}/);
  });
});

describe("project discussions tokens and styles", () => {
  const styles = readWeb("src/styles/project-discussions.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const panel = readWeb("src/components/ProjectDiscussionsPanel.tsx");
  const page = readWeb("src/components/ProjectWorkspacePage.tsx");

  it("aligns the Discussions tab to the shared page gutter", () => {
    assert.match(page, /<TabsContent value="discussions" className="project-discussions-panel">/);
    assert.match(styles, /\.project-discussions-panel\s*\{[^}]*padding:[^;]*var\(--page-gutter\)/s);
  });

  it("keeps discussion rows on the shared rail hover and avoids focus-clipping overflow", () => {
    assert.doesNotMatch(styles, /\.project-discussions\s+\.conversation-row-inner:hover\b/);
    assert.doesNotMatch(styles, /\.discussion-row-main:hover\b/);
    assert.doesNotMatch(styles, /\.discussion-rows\s*\{[^}]*overflow:\s*hidden/s);
    assert.doesNotMatch(styles, /\.discussion-row-main:focus-visible\s*\{[^}]*outline-offset:\s*-\d+px/s);
  });

  it("uses field-border contrast on search and matches toolbar controls on --control-h-sm", () => {
    assert.match(styles, /\.project-discussions-toolbar\s*>\s*\.list-filter-search\s*\{[^}]*var\(--field-border\)/s);
    assert.match(styles, /\.project-discussions-toolbar\s*>\s*\.list-filter-search:hover\s*\{[^}]*var\(--field-border-hover\)/s);
    assert.doesNotMatch(styles, /\.project-discussions-toolbar\s*>\s*\.list-filter-search:focus-within\s*\{[^}]*border-color:/s);
    assert.match(panel, /<SearchInput[\s\S]*?iconSize=\{ICON\.sm\}/);
    assert.match(panel, /<Button type="button" size="sm" onClick=\{onNewThread\}>/);
    assert.match(panel, /<Button type="button" size="icon-sm" aria-label=\{t\("project_manager\.quick_topics"\)\}>/);
    assert.match(styles, /\.project-discussions\s+\[data-slot="button-group-separator"\]\s*\{[^}]*var\(--on-action\)/s);
  });

  it("scopes coarse touch sizing out of desktop viewports and preserves the a11y overflow-button exception", () => {
    assert.doesNotMatch(styles, /@media\s*\(max-width:\s*820px\)\s*,\s*\(pointer:\s*coarse\)/);
    assert.doesNotMatch(styles, /\.project-discussions\s+\.conversation-more-btn\b/);
  });

  it("keeps the discussion selection bar visible below a confirmation dialog", () => {
    assert.match(styles, /\.project-discussions\s+\.task-selection-bar\s*\{[^}]*z-index:\s*var\(--z-drawer\);[^}]*display:\s*flex;/s);
  });

  it("reuses ListSkeleton, WorkspaceEmpty actions, and explicit alert typography", () => {
    assert.match(panel, /<ListSkeleton\b/);
    assert.match(panel, /<WorkspaceEmpty[\s\S]*?actions=/);
    assert.match(styles, /\.project-discussions-more\s+\[role="alert"\]\s*\{[^}]*margin:\s*0;[^}]*font:\s*var\(--type-body-sm\);[^}]*letter-spacing:\s*var\(--type-body-sm-track\);/s);
  });
});

describe("task list framed-sheet surface and column alignment", () => {
  const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

  it("defines --surface-sheet for dark (:root) and light (Framed Sheet) registers", () => {
    const roles = stripComments(readWeb("src/styles/tokens/roles.css"));
    assert.match(roles, /:root\s*\{[^}]*--surface-sheet:\s*var\(--surface-0\);/s);
    assert.match(roles, /html\[data-theme="light"\]\s*\{\s*--surface-sheet:\s*var\(--surface-1\);/);
  });

  it("keeps filter bar, page sheet, sticky table header, and desktop group bands on --surface-sheet", () => {
    const backlogToolbar = stripComments(readWeb("src/styles/backlog-toolbar.css"));
    const backlogTableColumns = stripComments(readWeb("src/styles/backlog-list-table-columns.css"));
    const backlogTable = stripComments(readWeb("src/styles/backlog-list-table.css"));
    const listGroup = stripComments(readWeb("src/styles/list-group.css"));
    const issues = stripComments(readWeb("src/styles/issues.css"));

    assert.match(backlogToolbar, /\.backlog-page\s*\{[^}]*background:\s*var\(--surface-sheet\);/s);
    assert.match(backlogToolbar, /\.backlog-filter-bar\s*\{[^}]*background:\s*var\(--surface-sheet\);/s);
    assert.match(backlogTableColumns, /\.backlog-rows-head\s*>\s*th\s*\{[^}]*background:\s*var\(--surface-sheet\);/s);
    assert.match(backlogTableColumns, /\.backlog-row\s*\{[^}]*--agent-pip-surface:\s*var\(--surface-sheet\);/s);
    assert.match(backlogTableColumns, /\.task-table\s+th\[data-slot="table-head"\]:last-child[\s\S]*padding-inline-end:\s*var\(--sp-2\);/s);
    assert.match(backlogTable, /\.task-table\s+td\[data-slot="table-cell"\]\.task-col-due\s+\.inline-field\s*\{[^}]*margin-inline-end:\s*0;/s);
    assert.match(listGroup, /\.list-group-band\s*\{[^}]*background:\s*var\(--surface-sheet\);/s);
    assert.match(issues, /\.issues-band\s*>\s*td\s*\{[^}]*background:\s*var\(--surface-sheet\);/s);
    assert.match(issues, /@media\s*\(max-width:\s*820px\)[\s\S]*\.task-table\s+\.issues-band\s*>\s*td\[data-slot="table-cell"\]\s*\{[^}]*background:\s*var\(--surface-band\);/s);
  });

  it("right-aligns the due sort column header and keeps table headers aligned with row cells", () => {
    const issuesTable = readWeb("src/components/issues/IssuesTable.tsx");
    const backlogRecords = readWeb("src/components/task-board/BacklogRecords.tsx");

    assert.match(issuesTable, /head\("title",\s*t\("issues\.col_issue"\),\s*"task-col-title"\)/);
    assert.match(issuesTable, /head\("due",\s*t\("backlog\.due"\),\s*"task-col-due",\s*"end"\)/);
    assert.match(issuesTable, /<TableCell className="w-4 task-col-select" aria-hidden="true" \/>/);
    assert.match(issuesTable, /<TaskTagList tags=\{task\.tags\} max=\{2\} \/>/);
    assert.match(backlogRecords, /headClass:\s*"task-col-title"/);
    assert.match(backlogRecords, /sortHead\("due",\s*s\.t\("backlog\.due"\),\s*"end"\)/);
  });

  it("keeps seniority badges neutral, aligns unassigned rows, distinguishes holdup icons, and positions rail tooltips", () => {
    const roleBadge = readWeb("src/components/RoleLevelBadge.tsx");
    const rosterCss = stripComments(readWeb("src/styles/roster-select.css"));
    const assignee = readWeb("src/components/TaskAssignee.tsx");
    const holdup = readWeb("src/components/task-board/TaskHoldupLine.tsx");
    const sectionNav = readWeb("src/components/SectionNav.tsx");
    const columnsCss = stripComments(readWeb("src/styles/backlog-list-table-columns.css"));
    const indicatorsCss = stripComments(readWeb("src/styles/task-status-indicators.css"));
    const taskStatusCss = stripComments(readWeb("src/styles/task-status.css"));

    assert.match(roleBadge, /variant="neutral"/);
    assert.doesNotMatch(roleBadge, /variant=\{[^}]*"warning"/);
    assert.match(rosterCss, /\.role-level-badge\s*\{[^}]*font-weight:\s*600;/s);
    const seniorRule = rosterCss.match(/\.role-level-badge\[data-role-level="senior"\]\s*\{([^}]*)\}/s);
    assert.ok(seniorRule);
    assert.match(seniorRule[1], /color:\s*var\(--ink-1\);/);
    for (const [, weight] of seniorRule[1].matchAll(/font-weight\s*:\s*([^;}\s][^;}]*)/g)) {
      assert.equal(weight.trim(), "600");
    }
    assert.match(rosterCss, /\.role-level-badge\[data-role-level="junior"\]\s*\{[^}]*color:\s*var\(--ink-3\);[^}]*font-weight:\s*500;/s);
    assert.match(indicatorsCss, /\.priority-glyph\s*\{[^}]*width:\s*var\(--icon-sm\);[^}]*height:\s*var\(--icon-sm\);/s);
    assert.match(assignee, /agent-state--empty/);
    assert.match(holdup, /import \{ taskHoldup, type TaskHoldup \} from "\.\.\/\.\.\/lib\/taskExceptions"/);
    assert.match(holdup, /function CompactHoldupIcon\([^\n]*kind: TaskHoldup\["kind"\]/);
    assert.match(holdup, /function HoldupDisclosure\([\s\S]*?kind: TaskHoldup\["kind"\];/);
    assert.doesNotMatch(holdup, /\bStatusInfo\b/);
    assert.match(holdup, /kind === "blocked"\) return <StatusError/);
    assert.match(holdup, /kind === "waiting"\) return <StatusWarn/);
    assert.match(holdup, /kind === "capacity"\) return <MetaUpdated/);
    assert.match(holdup, /kind === "prerequisites"\) return <FilterSource/);
    assert.match(taskStatusCss, /\.task-holdup:not\(\.task-holdup--compact\)\[data-kind="prerequisites"\]\s*>\s*svg\s*\{[^}]*color:\s*var\(--ink-3\);/s);
    assert.doesNotMatch(taskStatusCss, /\.task-holdup\[data-kind="prerequisites"\]\s*>\s*svg\b/);
    assert.match(taskStatusCss, /\.task-holdup--compact:not\(\[data-kind="blocked"\]\):not\(\[data-kind="waiting"\]\):hover\s*\{[^}]*color:\s*var\(--ink-1\);/s);
    assert.match(sectionNav, /<Tooltip content=\{item\.hint\} side=\{tabs \? "bottom" : "right"\}>/);
    assert.doesNotMatch(sectionNav, /title=\{item\.hint\}/);
    assert.match(columnsCss, /\.task-table\s+\.inline-field--icon:has\(\.priority-glyph\[data-priority="high"\]\)\s+\.priority-label/);
    assert.doesNotMatch(columnsCss, /:not\(\[data-priority="normal"\]\)\)\s+\.priority-label/);
  });
});

describe("unified breathing loading skeletons", () => {
  const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

  it("defines a theme- and plane-independent --skeleton-fill token with contrast boost", () => {
    const roles = stripComments(readWeb("src/styles/tokens/roles.css"));
    assert.match(roles, /--skeleton-fill:\s*color-mix\(in srgb,\s*var\(--ink-1\)\s*10%,\s*transparent\);/);
    assert.match(roles, /@media\s*\(prefers-contrast:\s*more\)[\s\S]*?--skeleton-fill:\s*color-mix\(in srgb,\s*var\(--ink-1\)\s*18%,\s*transparent\);/);
  });

  it("retires the sliding workspace-loading bar in favor of shared breathing skeletons", () => {
    const workspaceFilesCss = stripComments(readWeb("src/styles/workspace-files.css"));
    const workspacePrimitives = readWeb("src/components/workspace/WorkspacePrimitives.tsx");
    assert.doesNotMatch(workspaceFilesCss, /workspace-loading-slide|\.workspace-loading-bar/);
    assert.doesNotMatch(workspacePrimitives, /export function WorkspaceLoading\b/);
  });

  it("uses unified blink breathing and forced-colors outline across all skeleton stylesheets", () => {
    for (const sheetPath of [
      "src/styles/list-skeleton.css",
      "src/styles/auth-gate.css",
      "src/styles/home.css",
      "src/styles/admin-v2-dashboard.css",
      "src/styles/workspace-dossier.css",
    ]) {
      const css = stripComments(readWeb(sheetPath));
      assert.match(css, /background:\s*var\(--skeleton-fill\);/, `${sheetPath} must use --skeleton-fill`);
      assert.match(css, /animation:\s*blink\s+var\(--t-pulse\)\s+var\(--ease-breathe\)\s+infinite;/, `${sheetPath} must breathe on blink`);
      assert.match(css, /@media\s*\(forced-colors:\s*active\)[\s\S]*?outline:\s*var\(--stroke-w\) solid GrayText;/, `${sheetPath} must support forced-colors`);
    }
  });

  it("uses ListSkeleton / DetailSkeleton across routes, lists, records, and previews", () => {
    for (const [path, pattern] of [
      ["src/components/AppShell.tsx", /<DetailSkeleton[\s\S]*?variant="page"/],
      ["src/components/ThreadsView.tsx", /<DetailSkeleton\s+variant="transcript"/],
      ["src/components/BacklogPage.tsx", /<ListSkeleton\s+label=\{t\("issues\.loading"\)\}/],
      ["src/components/IssuesPage.tsx", /<ListSkeleton\s+label=\{t\("issues\.loading"\)\}/],
      ["src/components/RoutinesPage.tsx", /<ListSkeleton\s+label=\{t\("routine\.loading"\)\}/],
      ["src/components/task-record/TaskRecordView.tsx", /<DetailSkeleton\s+variant="record"/],
      ["src/components/admin/UsersView.tsx", /<ListSkeleton\s+label=\{t\("admin\.loading"\)\}/],
      ["src/components/admin/waitlist/WaitlistView.tsx", /<ListSkeleton\s+label=\{t\("admin\.loading"\)\}/],
      ["src/components/artifact/ArtifactBody.tsx", /<DetailSkeleton\s+variant="file"/],
      ["src/components/workspace/WorkspaceFileList.tsx", /<ListSkeleton\s+compact/],
      ["src/components/workspace/WorkspaceFilePreview.tsx", /<DetailSkeleton\s+variant="file"/],
    ] as const) {
      assert.match(readWeb(path), pattern, `${path} must render unified skeleton`);
    }
  });
});
