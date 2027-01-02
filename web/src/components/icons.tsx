// Curated icon set for the Relay web UI. Wraps lucide-react so every glyph
// in the app shares one stroke width and we have one place to swap
// semantics later.

import {
  Activity,
  Maximize,
  Minimize,
  WrapText,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpRight,
  AtSign,
  Bell,
  BookOpen,
  Bot,
  Box,
  Building2,
  CalendarClock,
  CalendarDays,
  Check,
  Check as LucideCheck,
  ChevronDown as LucideChevronDown,
  ChevronLeft as LucideChevronLeft,
  ChevronRight as LucideChevronRight,
  ChevronsUpDown,
  ChevronUp as LucideChevronUp,
  CircleAlert,
  Circle,
  CircleCheck,
  CircleDot,
  CircleDashed,
  CircleX,
  Clock3,
  ClockAlert,
  Cloud,
  Columns3,
  Copy,
  CornerDownRight,
  Cpu,
  Download,
  EllipsisVertical,
  File,
  FileDiff,
  FileText,
  FolderClosed,
  FolderOpen as LucideFolderOpen,
  FolderPlus,
  Forward,
  GitBranch,
  GitCommitHorizontal,
  GripVertical,
  Hash,
  House,
  ImagePlus,
  Inbox,
  Info,
  KeyRound,
  Languages,
  Laptop,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  ListChecks,
  ListFilter,
  ListFilterPlus,
  ListPlus,
  ListTodo,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  MailPlus,
  MessageSquare,
  Minus,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Paperclip,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plug,
  Plus,
  Power,
  Radio,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Rows3,
  Scan,
  ScanEye,
  Search,
  Settings,
  Settings2,
  Shield,
  ShieldCheck,
  SignalHigh,
  SlidersHorizontal,
  Square,
  SquarePen,
  Star,
  Sun,
  SunMoon,
  Tag,
  Target,
  Terminal,
  Trash2,
  TriangleAlert,
  Ungroup,
  UserCheck,
  UserPlus,
  UserRound,
  UsersRound,
  WifiOff,
  Workflow,
  X,
  X as LucideX,
  Zap,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { createElement, forwardRef, type ComponentProps } from "react";

/**
 * The prop surface a glyph accepts. Re-exported here so a caller that needs to
 * type an icon slot does not have to import from lucide-react to do it — the
 * module's "only place allowed to import lucide" rule covers the type as well
 * as the pictures, or the import creeps back in one `type` keyword at a time.
 */
export type GlyphProps = Pick<LucideProps, "size" | "className">;

export const ICON_STROKE = 1.25;

export const ICON_STROKE_LARGE = 1.0;

/**
 * Glyph sizes. The one scale for anything drawn as a square picture: lucide
 * icons, vendor AgentMarks, IdentityMarks, the Relay mark.
 *
 * This module already insisted on being the single source for WHICH glyph and
 * for its stroke — "one shared value so future large icons don't each pick
 * their own number" is the note on ICON_STROKE_LARGE, three lines up. Size was
 * the one property left to the call site, and it went exactly where you would
 * expect: 183 hardcoded numbers across eleven distinct values, including 24
 * uses of a bare 13 and 12 of a bare 15 — a pixel off the neighbouring rung in
 * each direction, with nothing to say why. The CSS half of the app has
 * tokenised colour, spacing, radii, type, and motion; this was the last
 * dimension still being eyeballed.
 *
 * Rungs are sized against the TYPE they sit beside, which is what makes a
 * glyph look right or wrong next to a label:
 *
 *   xs  12  inside a badge or pill, beside --type-micro
 *   sm  14  the default — chrome icons beside a --type-body-sm label
 *   md  16  a standalone control glyph with no adjacent label (icon buttons,
 *           composer actions), and vendor marks in a chip
 *   lg  18  section- and utility-level glyphs, beside --type-heading
 *   nav 20  primary sidebar navigation glyphs (collapsed rail & expanded menu)
 *   xl  24  a glyph that is the subject rather than a label's companion
 *   hero 40 empty-state illustrations; pair with ICON_STROKE_LARGE so the
 *           optical weight matches the chrome tiers
 *
 * Reach for `ICON.sm` by default. If a glyph looks wrong at every rung, the
 * problem is usually the type beside it, not the scale.
 */
export const ICON = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 18,
  nav: 20,
  xl: 24,
  hero: 40,
} as const;

/**
 * Avatar box sizes — a different question from ICON above. An avatar is a
 * container that holds a glyph, initials, or a photograph and carries its own
 * presence pip; a glyph is the picture inside. They ran together at 24, 28,
 * 32, 36, 40 and 56px, so the two questions are separated here and answered
 * once each.
 *
 *   xs  20  dense row image
 *   sm  24  inline with a line of text
 *   md  32  a list row's identity slot
 *   lg  40  a card header
 *   xl  56  an empty state or a page hero
 */
export const AVATAR = {
  xs: 20,
  sm: 24,
  md: 32,
  lg: 40,
  xl: 56,
} as const;

// Strokes scale with the 24-unit viewBox. Light optical compensation keeps
// glyphs around ~0.9–1.05px rendered stroke across UI tiers.
const smallIconStroke: Partial<Record<number, number>> = {
  [ICON.xs]: 1.8,
  [ICON.sm]: 1.65,
  [ICON.md]: 1.5,
  [ICON.lg]: 1.35,
  [ICON.nav]: 1.25,
};

function withStandardStroke(Icon: LucideIcon, displayName: string) {
  const Wrapped = forwardRef<SVGSVGElement, LucideProps>((props, ref) => {
    // Select and calendar controls size their glyphs through CSS.
    const stroke = smallIconStroke[Number(props.size ?? ICON.md)] ?? ICON_STROKE;
    return <Icon ref={ref} strokeWidth={stroke} aria-hidden="true" {...props} />;
  });
  Wrapped.displayName = displayName;
  return Wrapped;
}

// Semantic exports. Anywhere we want to swap the underlying glyph, do it
// here — no caller in the app has to know which lucide picture we chose.
// Keep menu destinations on the same stroke scale. Identity marks in
// roster avatars keep their own artwork.
export const NavHome = withStandardStroke(House, "NavHome");
export const NavThreads = withStandardStroke(MessageSquare, "NavThreads");
export const NavAdmin = withStandardStroke(Shield, "NavAdmin");
export const NavBacklog = withStandardStroke(ListTodo, "NavBacklog");
export const NavProjects = withStandardStroke(Box, "NavProjects");
export const NavRoutine = withStandardStroke(Zap, "NavRoutine");
export const NavWorkflows = withStandardStroke(Workflow, "NavWorkflows");
export const NavAgents = withStandardStroke(Bot, "NavAgents");
export const NavTeams = withStandardStroke(UsersRound, "NavTeams");
export const NavSkills = withStandardStroke(BookOpen, "NavSkills");
export const ActionGoal = withStandardStroke(Target, "ActionGoal");
export const NavConnections = withStandardStroke(Plug, "NavConnections");
export const NavChannels = withStandardStroke(Hash, "NavChannels");
export const NavPreferences = withStandardStroke(Settings, "NavPreferences");
export const NavLogout = withStandardStroke(LogOut, "NavLogout");
export const NavNotifications = withStandardStroke(Bell, "NavNotifications");
export const NavRefresh = withStandardStroke(RefreshCw, "NavRefresh");
export const NavSidebarCollapse = withStandardStroke(PanelLeft, "NavSidebarCollapse");
export const NavSidebarExpand = withStandardStroke(PanelLeft, "NavSidebarExpand");
export const NavMore = withStandardStroke(MoreHorizontal, "NavMore");
export const NavComputer = withStandardStroke(Monitor, "NavComputer");
// Compose a new thread (pencil-in-square), the messaging-app convention.
export const ActionCompose = withStandardStroke(SquarePen, "ActionCompose");

export const ActionCopy = withStandardStroke(Copy, "ActionCopy");
export const ActionMention = withStandardStroke(AtSign, "ActionMention");
export const ActionScrollBottom = withStandardStroke(ArrowDown, "ActionScrollBottom");
export const ActionRetry = withStandardStroke(RefreshCw, "ActionRetry");
export const ActionSend = withStandardStroke(ArrowUp, "ActionSend");
// Starter-prompt chip affordance — the arrow reads as "drop this into the
// composer" without reusing the send glyph's meaning.
export const ActionPrompt = withStandardStroke(ArrowUpRight, "ActionPrompt");
// A suggested follow-up under a finished turn — the reply hook reads as
// "continue from here" and stays distinct from the send glyph it pairs with.
export const ActionFollowUp = withStandardStroke(CornerDownRight, "ActionFollowUp");
export const ActionAdoptStep = withStandardStroke(ListPlus, "ActionAdoptStep");
export const ActionApprove = withStandardStroke(Check, "ActionApprove");
export const ActionHandoff = withStandardStroke(Forward, "ActionHandoff");
// Linear step-by-step workflow pipeline — node-on-track silhouette stays
// distinct from email-forward handoff arrows.
export const WorkflowPipeline = withStandardStroke(GitCommitHorizontal, "WorkflowPipeline");
// Routing a turn to another agent — the two-way arrows read as "pass along",
// matching the transcript handoff phase divider.
export const ActionRoute = withStandardStroke(ArrowRightLeft, "ActionRoute");
export const ActionStart = withStandardStroke(Play, "ActionStart");
// Composer stop glyph — a solid square reads as "stop" instantly at small
// sizes, where the outline circle-stop collapses into a fuzzy ring. Solid
// fill, no stroke, so it sits cleanly on the filled plate.
export const ComposerStop = forwardRef<SVGSVGElement, LucideProps>((props, ref) => (
  <Square ref={ref} fill="currentColor" stroke="none" strokeWidth={0} aria-hidden="true" {...props} />
));
ComposerStop.displayName = "ComposerStop";
export const ComposerPermissionShield = withStandardStroke(ShieldCheck, "ComposerPermissionShield");
export const ActionRemove = withStandardStroke(X, "ActionRemove");
export const NavBack = withStandardStroke(ArrowLeft, "NavBack");
export const ActionSearch = withStandardStroke(Search, "ActionSearch");
export const ActionCalendar = withStandardStroke(CalendarDays, "ActionCalendar");
export const ActionSnooze = withStandardStroke(Clock3, "ActionSnooze");
// Automation filters use distinct silhouettes so status is legible without colour.
export const AutomationAll = withStandardStroke(Layers, "AutomationAll");
export const AutomationRunning = withStandardStroke(Activity, "AutomationRunning");
export const AutomationDue = withStandardStroke(ClockAlert, "AutomationDue");
export const AutomationScheduled = withStandardStroke(Clock3, "AutomationScheduled");
export const AutomationListening = withStandardStroke(Radio, "AutomationListening");
export const AutomationOnDemand = withStandardStroke(Play, "AutomationOnDemand");
export const AutomationPaused = withStandardStroke(Pause, "AutomationPaused");
// A file is a blank sheet wherever it appears — the workspace tree and the
// artifact strip must not picture the same object two ways. `FileText`
// (ruled lines) is reserved for written prose, i.e. the summary artifact.
export const WorkspaceFile = withStandardStroke(File, "WorkspaceFile");
export const FolderOpen = withStandardStroke(LucideFolderOpen, "FolderOpen");
export const ActivityInbox = withStandardStroke(Inbox, "ActivityInbox");
export const WorkspaceFolder = withStandardStroke(FolderClosed, "WorkspaceFolder");
export const ViewBoard = withStandardStroke(Columns3, "ViewBoard");
export const ViewList = withStandardStroke(Rows3, "ViewList");
export const ViewGrid = withStandardStroke(LayoutGrid, "ViewGrid");
export const ActionKey = withStandardStroke(KeyRound, "ActionKey");
export const ActionImage = withStandardStroke(ImagePlus, "ActionImage");

// Computer ownership glyphs. These answer "whose machine is this?", not "how
// does the daemon sandbox a run?" — sandbox mode stays a text-only badge. A
// cloud computer Relay provisions is a cloud; a local computer is a person's
// own machine (a laptop, the shape everyone reads as "my computer"); pending
// ownership is an unresolved ring. The earlier container/terminal pair
// pictured the runtime instead and read as "box" and "shell".
const NodeManaged = withStandardStroke(Cloud, "NodeManaged");
const NodeLocal = withStandardStroke(Laptop, "NodeLocal");
const NodePending = withStandardStroke(CircleDashed, "NodePending");

/** The one map from ownership to glyph. Two call sites — the placement badge
 *  and the node profile badges — each kept a private copy of this record, so
 *  a fourth ownership kind (or a different picture for an existing one) would
 *  have had to be remembered twice. */
export type NodeOwnership = "managed" | "local" | "pending";

const NODE_OWNERSHIP_ICON: Record<NodeOwnership, typeof NodeManaged> = {
  managed: NodeManaged,
  local: NodeLocal,
  pending: NodePending,
};

/** The card/row avatar is a computer's logo, so it carries the ownership
 *  glyph rather than one generic machine for every computer. One stable
 *  component resolves the glyph, so no caller binds a looked-up glyph to a
 *  local and renders it as a tag — that picks a component type mid-render. */
export function NodeOwnershipIcon({
  ownership,
  ...props
}: { ownership: NodeOwnership } & ComponentProps<typeof NodeManaged>) {
  return createElement(NODE_OWNERSHIP_ICON[ownership], props);
}

// Preferences category glyphs.
export const PrefTags = withStandardStroke(Tag, "PrefTags");
export const PrefAppearance = withStandardStroke(SunMoon, "PrefAppearance");
export const PrefLanguage = withStandardStroke(Languages, "PrefLanguage");

// Outcome markers, shared by every surface that reports one (stream status
// lines, destructive dialogs). A deliberate geometric family: circle /
// circle / triangle / circle for info / ok / warn / error, so severity is
// carried by the enclosing shape and not by colour alone.
export const StepPending = withStandardStroke(Circle, "StepPending");
export const StepActive = withStandardStroke(CircleDot, "StepActive");
export const StatusOk = withStandardStroke(CircleCheck, "StatusOk");
export const StatusInfo = withStandardStroke(Info, "StatusInfo");
export const StatusWarn = withStandardStroke(TriangleAlert, "StatusWarn");
export const StatusError = withStandardStroke(CircleAlert, "StatusError");
export const StatusCancelled = withStandardStroke(CircleX, "StatusCancelled");
export const StatusOverdue = withStandardStroke(CalendarClock, "StatusOverdue");
// Presence, not ownership. This lived in the ownership block above and
// answered a different question there: a computer is a cloud or a laptop
// whether or not it is reachable right now.
export const NodeOffline = withStandardStroke(WifiOff, "NodeOffline");
export const StreamAttachment = withStandardStroke(Paperclip, "StreamAttachment");

// The thread space toggle shows and hides the right-hand panel; it is a
// panel control, not an attachment. A paperclip pictured "something clipped
// to this message" — the wrong object, since the panel holds what the thread
// *produced*. `PanelRight` joins the existing PanelLeft* sidebar pair so
// every chrome control that reveals a panel is drawn the same way, and the
// filled edge points at the side the panel appears on.
export const ThreadSpaceToggle = withStandardStroke(PanelRight, "ThreadSpaceToggle");

// The team/project lead. A star marks one member of a roster as first among
// equals without spending a word on it — a crown would read as ownership of
// the people rather than of the work, and the roster already spends its
// horizontal room on the role pill.
export const MarkLead = withStandardStroke(Star, "MarkLead");

export const IdentityUser = withStandardStroke(UserRound, "IdentityUser");

export const ArtifactPlan = withStandardStroke(ListChecks, "ArtifactPlan");
export const ArtifactDiff = withStandardStroke(FileDiff, "ArtifactDiff");
export const ArtifactReview = withStandardStroke(ScanEye, "ArtifactReview");
export const ArtifactTest = withStandardStroke(CircleCheck, "ArtifactTest");
export const ArtifactCommand = withStandardStroke(Terminal, "ArtifactCommand");
export const ArtifactSummary = withStandardStroke(FileText, "ArtifactSummary");
export const ArtifactOutput = withStandardStroke(Cpu, "ArtifactOutput");
export const ArtifactFile = withStandardStroke(File, "ArtifactFile");

// shadcn primitives (sheet, select) reach for these by their original
// names; wrap them so they share the stroke scale with the rest of the app.
export const CheckIcon = withStandardStroke(LucideCheck, "CheckIcon");
export const ChevronDownIcon = withStandardStroke(LucideChevronDown, "ChevronDownIcon");
export const ChevronUpIcon = withStandardStroke(LucideChevronUp, "ChevronUpIcon");
export const XIcon = withStandardStroke(LucideX, "XIcon");

// Column-header sort affordance. Three states, one glyph slot: the active
// column shows the direction it is sorted in, every other sortable column
// shows the neutral double caret so the header advertises that it CAN sort
// without four competing arrows fighting the column labels for attention.
export const SortAscending = withStandardStroke(LucideChevronUp, "SortAscending");
export const SortDescending = withStandardStroke(LucideChevronDown, "SortDescending");
export const SortInactive = withStandardStroke(ChevronsUpDown, "SortInactive");

// Disclosure affordance for a collapsible block (the transcript's reasoning
// header). It points at the closed state and the component rotates it open, so
// one glyph covers both states and the rotation carries the transition.
export const DisclosureChevron = withStandardStroke(LucideChevronRight, "DisclosureChevron");

// Pager steps. Same chevron family as the sort carets, one axis over.
export const ReaderExpand = withStandardStroke(Maximize, "ReaderExpand");
export const ReaderRestore = withStandardStroke(Minimize, "ReaderRestore");
export const ReaderWrap = withStandardStroke(WrapText, "ReaderWrap");
export const PagePrevious = withStandardStroke(LucideChevronLeft, "PagePrevious");
export const PageNext = withStandardStroke(LucideChevronRight, "PageNext");

// Trailing mark on a list row whose whole body is a link to another record
// (a routine's run ledger) — says "this opens" without a second target.
export const RowOpen = withStandardStroke(LucideChevronRight, "RowOpen");

// Between the levels of a page header's location trail.
export const BreadcrumbSeparator = withStandardStroke(LucideChevronRight, "BreadcrumbSeparator");

// Generic actions not covered above.
export const ActionAdd = withStandardStroke(Plus, "ActionAdd");
export const ActionImport = withStandardStroke(Download, "ActionImport");
export const ActionSubtract = withStandardStroke(Minus, "ActionSubtract");
export const ActionEdit = withStandardStroke(Pencil, "ActionEdit");
export const ActionPin = withStandardStroke(Pin, "ActionPin");
export const ActionUnpin = withStandardStroke(PinOff, "ActionUnpin");
export const ActionToggle = withStandardStroke(Power, "ActionToggle");
export const ActionFitView = withStandardStroke(Scan, "ActionFitView");

// Admin page glyphs — node/user management and channel setup.
// Same machine as NavComputer — the admin fleet section and the computers
// nav are one object seen from two surfaces.
export const AdminNode = withStandardStroke(Monitor, "AdminNode");
export const AdminManageExecutors = withStandardStroke(Settings2, "AdminManageExecutors");
export const FilterPriority = withStandardStroke(SignalHigh, "FilterPriority");
export const FilterAssignment = withStandardStroke(UserCheck, "FilterAssignment");
export const FilterSource = withStandardStroke(GitBranch, "FilterSource");
export const MetaUpdated = withStandardStroke(Clock3, "MetaUpdated");
export const AdminBatchInvite = withStandardStroke(UserPlus, "AdminBatchInvite");
export const AdminDelete = withStandardStroke(Trash2, "AdminDelete");
export const AdminRestore = withStandardStroke(RotateCcw, "AdminRestore");
export const AdminDashboard = withStandardStroke(LayoutDashboard, "AdminDashboard");
export const AdminUsers = withStandardStroke(UsersRound, "AdminUsers");
export const AdminLocked = withStandardStroke(LockKeyhole, "AdminLocked");
export const AdminVerified = withStandardStroke(ShieldCheck, "AdminVerified");
export const AdminInbox = withStandardStroke(Inbox, "AdminInbox");
export const AdminInvite = withStandardStroke(MailPlus, "AdminInvite");
export const AdminOrganization = withStandardStroke(Building2, "AdminOrganization");

// Theme switch on the signed-out landing page: each glyph names the theme a
// click moves TO, so the button reads as the destination, not the state.
export const ThemeLight = withStandardStroke(Sun, "ThemeLight");
export const ThemeDark = withStandardStroke(Moon, "ThemeDark");

// ReUI component glyphs. The vendored ReUI components (components/reui/)
// name their icons by lucide name through `IconPlaceholder`
// (components/reui/icon-placeholder.tsx); this table is where each name gets
// the product's stroke, so a vendored component cannot draw an off-weight glyph.
export const REUI_GLYPHS = {
  ArrowLeftRightIcon: withStandardStroke(ArrowLeftRight, "ReuiArrowLeftRight"),
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon: PagePrevious,
  ChevronRightIcon: PageNext,
  CircleAlertIcon: withStandardStroke(CircleAlert, "ReuiCircleAlert"),
  CopyIcon: ActionCopy,
  CornerDownRightIcon: withStandardStroke(CornerDownRight, "ReuiCornerDownRight"),
  EllipsisVerticalIcon: withStandardStroke(EllipsisVertical, "ReuiEllipsisVertical"),
  FolderPlusIcon: withStandardStroke(FolderPlus, "ReuiFolderPlus"),
  GripVerticalIcon: withStandardStroke(GripVertical, "ReuiGripVertical"),
  LayersIcon: withStandardStroke(Layers, "ReuiLayers"),
  ListFilterIcon: withStandardStroke(ListFilter, "ReuiListFilter"),
  ListFilterPlusIcon: withStandardStroke(ListFilterPlus, "ReuiListFilterPlus"),
  LoaderCircleIcon: withStandardStroke(LoaderCircle, "ReuiLoaderCircle"),
  MinusIcon: ActionSubtract,
  PlusIcon: ActionAdd,
  RefreshCwIcon: withStandardStroke(RefreshCw, "ReuiRefreshCw"),
  RotateCwIcon: withStandardStroke(RotateCw, "ReuiRotateCw"),
  SlidersHorizontalIcon: withStandardStroke(SlidersHorizontal, "ReuiSlidersHorizontal"),
  UngroupIcon: withStandardStroke(Ungroup, "ReuiUngroup"),
  XIcon: ActionRemove,
} as const;
