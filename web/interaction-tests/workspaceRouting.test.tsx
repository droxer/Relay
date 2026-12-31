import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useWorkspaceRoute } from '../src/hooks/useWorkspaceRoute';
import { useThreadNavigation } from '../src/hooks/useThreadNavigation';
import { parseAppPath } from '../src/lib/appRoute';
import { workspaceNavigationHref } from '../src/lib/workspaceScope';
import type { RelayTaskListItem, RelaySession } from '../src/types';

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../src/lib/appRoute', async importOriginal => ({ ...await importOriginal<object>(), navigateToAppPath: navigate }));
const task = { id: 't', projectId: 'p', linkedSessionIds: [], isRoutine: false } as RelayTaskListItem;
const session = { id: 's', projectId: 'p' } as RelaySession;
const inputs = { tasks: [task], sessions: [session], agents: [], teams: [], nodes: [], ready: true };
beforeEach(() => { navigate.mockClear(); window.history.replaceState({}, '', '/home'); });

it.each([
  ['/computers/c/tasks/t', '/projects/p?task=t'],
  ['/threads/s', '/projects/p/threads/s'],
  ['/computers/c/threads/s', '/projects/p/threads/s'],
])('moves %s into its owning workspace', async (path, destination) => {
  window.history.replaceState({}, '', path);
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, location: parseAppPath(path) }));
  expect(result.current).toBe(true);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith(destination, { replace: true }));
});

it('keeps a correctly scoped Project conversation open', () => {
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, location: parseAppPath('/projects/p/threads/s') }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it('corrects a record opened under a different Project', () => {
  window.history.replaceState({}, '', '/projects/wrong?task=t');
  renderHook(() => useWorkspaceRoute({ ...inputs, location: parseAppPath(window.location.pathname) }));
  expect(navigate).toHaveBeenCalledWith('/projects/p?task=t', { replace: true });
});

it('corrects a standalone Task opened on the wrong Computer', () => {
  renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [{ ...task, projectId: undefined, computerId: 'node:a' }], location: parseAppPath('/computers/node%3Ab/tasks/t') }));
  expect(navigate).toHaveBeenCalledWith('/computers/node%3Aa/tasks/t', { replace: true });
});

it('waits for data before canonicalizing a legacy record', () => {
  renderHook(() => useWorkspaceRoute({ ...inputs, ready: false, location: parseAppPath('/tasks/t') }));
  expect(navigate).not.toHaveBeenCalled();
});

it('starts a Project conversation without turning it into a global Task', () => {
  const syncThreadUrl = vi.fn();
  const { result } = renderHook(() => useThreadNavigation({
    route: 'projects', myThreads: [], tasks: [], tasksStatus: 'ready', activeSession: undefined,
    composingNew: false, routedSessionId: null, routedProjectId: 'p', recordTaskId: null,
    threadComputers: [], assignableComputers: [], composerRef: { current: null },
    pinTranscriptToBottom: vi.fn(), showThreadList: vi.fn(), syncThreadUrl, navigateToProject: vi.fn(),
  }));
  result.current.startNewThread('p');
  expect(syncThreadUrl).toHaveBeenCalledWith(null, false, 'p');
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps Project filters on the global Tasks collection', () => {
  window.history.replaceState({}, '', '/tasks?project=p');
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, location: parseAppPath('/tasks') }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it('moves an Automation run out of a mismatched Project', () => {
  window.history.replaceState({}, '', '/projects/wrong?tab=automations&automation=a&run=r');
  const occurrence = { ...task, id: 'r', sourceRoutineId: 'a' };
  renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [occurrence], location: parseAppPath(window.location.pathname) }));
  expect(navigate).toHaveBeenCalledWith('/projects/p?tab=automations&automation=a&run=r', { replace: true });
});

it('keeps a run in its correct Automation workspace', () => {
  const occurrence = { ...task, id: 'r', projectId: undefined, computerId: 'c', sourceRoutineId: 'a' };
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [occurrence], location: parseAppPath('/computers/c/automations/a/runs/r') }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});


it('preserves the task file scope when an older Thread finishes loading', () => {
  const location = parseAppPath('/tasks/t/threads/older');
  const { result, rerender } = renderHook(({ sessions }) => useWorkspaceRoute({ ...inputs, sessions, location }), { initialProps: { sessions: [] as RelaySession[] } });
  expect(navigate).not.toHaveBeenCalled();
  expect(result.current).toBe(false);
  rerender({ sessions: [{ ...session, id: 'older' }] });
  expect(navigate).toHaveBeenCalledWith('/projects/p/threads/older?fileTask=t', { replace: true });
});

it.each(['/tasks/missing', '/automations/missing', '/automations/missing/runs/missing-run'])(
  'keeps an unresolved global record %s available for its not-found state', path => {
    const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, location: parseAppPath(path) }));
    expect(result.current).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  },
);


it.each([null, undefined])('keeps a Computer Thread open when the summary Project is %s', projectId => {
  const thread = { ...session, projectId, computerId: 'c' } as unknown as RelaySession;
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, sessions: [thread], location: parseAppPath('/computers/c/threads/s') }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it.each([
  ['/computers/b/tasks/t?tab=artifacts&priority=high', { ...task, projectId: undefined, computerId: 'a' }, '/computers/a/tasks/t?tab=artifacts&priority=high'],
  ['/computers/c/tasks/t?tab=artifacts&priority=high', task, '/projects/p?priority=high&task=t&recordTab=artifacts'],
  ['/tasks/t?tab=artifacts&q=nightly', { ...task, projectId: undefined, computerId: 'c', isRoutine: true }, '/automations/t?tab=artifacts&q=nightly'],
])('preserves the selected record tab while moving %s to its canonical address', (url, record, expected) => {
  window.history.replaceState({}, '', url);
  renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [record as RelayTaskListItem], location: parseAppPath(window.location.pathname) }));
  expect(navigate).toHaveBeenCalledWith(expected, { replace: true });
});

// Records opened from the global Tasks/Automations pages stay there, whether
// owned by a Project, bound to a Computer, or unplaced.
it.each([
  ['/tasks/t?tab=workspace', task],
  ['/automations/t?tab=artifacts', { ...task, isRoutine: true }],
  ['/tasks/t?tab=artifacts&priority=high', { ...task, projectId: undefined, computerId: 'c' }],
  ['/automations/t?tab=artifacts', { ...task, projectId: undefined, computerId: 'c', isRoutine: true }],
  ['/automations/a/runs/t?tab=artifacts', { ...task, projectId: undefined, computerId: 'c', sourceRoutineId: 'a' }],
])('keeps the record at %s on its global page', (url, record) => {
  window.history.replaceState({}, '', url);
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [record as RelayTaskListItem], location: parseAppPath(window.location.pathname) }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it.each([
  { label: 'Project', projectId: 'p', computerId: undefined },
  { label: 'Computer', projectId: undefined, computerId: 'c' },
])('keeps a $label Automation run opened from the global Tasks list on that page', ({ projectId, computerId }) => {
  window.history.replaceState({}, '', '/tasks/r?tab=artifacts');
  const occurrence = { ...task, id: 'r', projectId, computerId, sourceRoutineId: 'a' };
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [occurrence], location: parseAppPath('/tasks/r') }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it.each([
  ['/automations/r', { ...task, id: 'r', sourceRoutineId: 'a' }, '/automations/a/runs/r'],
  ['/automations/r', { ...task, id: 'r', projectId: undefined, computerId: 'c', sourceRoutineId: 'a' }, '/automations/a/runs/r'],
  ['/tasks/a', { ...task, id: 'a', projectId: undefined, computerId: 'c', isRoutine: true }, '/automations/a'],
])('corrects the record at %s without leaving the global pages', (url, record, destination) => {
  window.history.replaceState({}, '', url);
  renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [record as RelayTaskListItem], location: parseAppPath(window.location.pathname) }));
  expect(navigate).toHaveBeenCalledWith(destination, { replace: true });
});

it('keeps global record routes mounted while data loads and suspends bare thread links', () => {
  for (const path of ['/tasks/t', '/automations/a', '/automations/a/runs/r']) {
    window.history.replaceState({}, '', path);
    const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, ready: false, location: parseAppPath(path) }));
    expect(result.current).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  }
  window.history.replaceState({}, '', '/threads/s');
  const pendingThread = renderHook(() => useWorkspaceRoute({ ...inputs, ready: false, location: parseAppPath('/threads/s') }));
  expect(pendingThread.result.current).toBe(true);
  expect(navigate).not.toHaveBeenCalled();
});

// Global collection destinations must stay accessible from the main navigation.
it.each(['/threads', '/threads/new', '/tasks', '/automations'])(
  'keeps the global collection %s open before and after data loads', path => {
    window.history.replaceState({}, '', path);
    const { result, rerender } = renderHook(({ ready }) => useWorkspaceRoute({
      ...inputs, ready, location: parseAppPath(path),
    }), { initialProps: { ready: false } });
    expect(result.current).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    rerender({ ready: true });
    expect(result.current).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  },
);

it.each([
  ['/tasks/unplaced', false], ['/automations/unplaced', true],
] as const)('opens an unplaced record at %s without choosing a Computer', (path, isRoutine) => {
  const unplaced = { ...task, id: 'unplaced', projectId: undefined, isRoutine };
  window.history.replaceState({}, '', path);
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, tasks: [unplaced], location: parseAppPath(path) }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps a legacy unplaced Thread readable without choosing a Computer', () => {
  const unplaced = { ...session, id: 'unplaced', projectId: undefined };
  const { result } = renderHook(() => useWorkspaceRoute({ ...inputs, sessions: [unplaced], location: parseAppPath('/threads/unplaced') }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it('shows record recovery instead of waiting forever after a routing source fails', () => {
  const { result } = renderHook(() => useWorkspaceRoute({
    ...inputs, ready: false, failed: true, location: parseAppPath('/tasks/missing'),
  }));
  expect(result.current).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it.each([['main', '/threads'], ['routine', '/automations'], ['backlog', '/tasks']] as const)(
  'builds the unscoped %s workspace link to its list', (route, href) => {
    expect(workspaceNavigationHref(route, null, null)).toBe(href);
  },
);
it('retains the current workspace for local navigation', () => {
  expect(workspaceNavigationHref('routine', 'c', null)).toBe('/computers/c/automations');
  expect(workspaceNavigationHref('main', null, 'p')).toBe('/projects/p');
  expect(workspaceNavigationHref('routine', null, 'p')).toBe('/projects/p?tab=automations');
});
