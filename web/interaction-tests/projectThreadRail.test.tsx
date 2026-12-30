import type { ComponentProps } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { threadDirectoryMode } from '../src/lib/threads';
import { parseAppPath } from '../src/lib/appRoute';
import { ThreadListPanel } from '../src/components/ThreadListPanel';
import type { ProjectRecord, RelaySession } from '../src/types';

const project = { id: 'p', name: 'Harness Research', members: [], enabled: true } as unknown as ProjectRecord;
const sessions = ['Conversation', 'Task run', 'Automation run'].map((title, index) => ({
  id: `s${index}`, projectId: 'p', title, taskGoal: title, status: 'completed',
  updatedAt: '2026-11-11T00:00:00Z', agentRuns: [],
}) as unknown as RelaySession);

function panel(path: string, selectedSessionId: string | undefined = 's1', overrides: Partial<ComponentProps<typeof ThreadListPanel>> = {}) {
  const location = parseAppPath(path);
  return <ThreadListPanel directoryMode={threadDirectoryMode(location.route, location.sessionId, location.composingNew)} threads={sessions.map(session => ({ session }))}
    tasks={[]} projects={[project]} projectsStatus="ready" projectsError="" onRetryProjects={vi.fn()}
    query="" setQuery={vi.fn()} projectFilter="all" projectFilterOptions={[]} onProjectFilterChange={vi.fn()} kindFilter="all" onKindFilterChange={vi.fn()}
    {...overrides}
    selectedSessionId={selectedSessionId} selectedProjectId={location.projectId ?? null} listOnScreen={false}
    onSelectThread={vi.fn()} onSelectProject={vi.fn()} onCreateProject={vi.fn()} onNewThread={vi.fn()}
    onRenameThread={vi.fn()} onCloseThread={vi.fn()} width={300} onResize={vi.fn()} onResizeActive={vi.fn()} />;
}

it('shows the Thread list beside an open Project thread instead of Project folders', () => {
  render(panel('/projects/p/threads/s1'));
  const rail = screen.getByRole('complementary', { name: 'nav.threads' });
  expect(within(rail).getByRole('heading', { name: 'nav.threads' })).toBeTruthy();
  for (const session of sessions) expect(within(rail).getByText(session.title!)).toBeTruthy();
  expect(rail.querySelector('.project-folder')).toBeNull();
  const activity = within(rail).getByRole('list', { name: /^thread\.activity_group\./ });
  expect(within(activity).getAllByRole('listitem')).toHaveLength(sessions.length);
});

it('keeps the Project directory when no Thread is open', () => {
  render(panel('/projects/p', undefined));
  const rail = screen.getByRole('complementary', { name: 'project.projects' });
  expect(within(rail).getByText(project.name)).toBeTruthy();
  expect(within(rail).queryByText('Task run')).toBeNull();
});

it('restores Project folders after leaving a Thread for the Projects root', () => {
  const view = render(panel('/projects/p/threads/s1'));
  view.rerender(panel('/projects'));
  const rail = screen.getByRole('complementary', { name: 'project.projects' });
  expect(within(rail).getByText(project.name)).toBeTruthy();
  expect(within(rail).queryByText('Task run')).toBeNull();
});

it('keeps project conversation creation in the Threads list', () => {
  render(panel('/projects/p/new', undefined));
  const rail = screen.getByRole('complementary', { name: 'nav.threads' });
  expect(within(rail).getByRole('button', { name: 'thread.new_thread' })).toBeTruthy();
  expect(rail.querySelector('.project-folder')).toBeNull();
});

it('offers the task/chat switch on the Threads rail only', () => {
  const view = render(panel('/projects/p/threads/s1'));
  const trigger = screen.getByRole('button', { name: 'thread.filter_count' });
  fireEvent.click(trigger);
  const group = screen.getByRole('group', { name: 'thread.kind_filter_label' });
  expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual([
    'thread.kind_filter_all', 'thread.kind_filter_tasks', 'thread.kind_filter_chats',
  ]);
  expect(within(group).getByRole('button', { name: 'thread.kind_filter_all' }).getAttribute('aria-pressed')).toBe('true');
  view.rerender(panel('/projects', undefined));
  expect(screen.queryByRole('button', { name: 'thread.filter_count' })).toBeNull();
  expect(screen.queryByRole('group', { name: 'thread.kind_filter_label' })).toBeNull();
});

it('answers a project plus kind filter that empties the list with one message and one clearing button', () => {
  const onProjectFilterChange = vi.fn();
  const onKindFilterChange = vi.fn();
  render(panel('/threads', undefined, {
    threads: [], projectFilter: 'p', kindFilter: 'tasks', onProjectFilterChange, onKindFilterChange,
  }));
  expect(screen.getByText('thread.project_kind_filter_empty_tasks')).toBeTruthy();
  expect(screen.queryByText('thread.project_filter_empty')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'thread.kind_filter_clear' }));
  expect(onProjectFilterChange).toHaveBeenCalledWith('all');
  expect(onKindFilterChange).toHaveBeenCalledWith('all');
});

it('renders the older activity group alongside OlderThreadsLoader without duplicate keys', () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const oldSession = {
      id: 's-old', projectId: 'p', title: 'Old thread', taskGoal: 'Old thread',
      status: 'completed', updatedAt: '2020-01-01T00:00:00Z', agentRuns: [],
    } as unknown as RelaySession;
    render(panel('/threads', 's-old', {
      threads: [{ session: oldSession }],
      paging: { hasMore: true, loading: false, failed: false, loadMore: vi.fn() },
    }));
    expect(screen.getByRole('list', { name: 'thread.activity_group.older' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'thread.load_more' })).toBeTruthy();
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

it('clears the search together with both activity filters in one step', () => {
  const setQuery = vi.fn();
  const onProjectFilterChange = vi.fn();
  const onKindFilterChange = vi.fn();
  render(panel('/threads', undefined, {
    threads: [], query: 'absent', setQuery, projectFilter: 'p', kindFilter: 'tasks',
    onProjectFilterChange, onKindFilterChange,
  }));
  fireEvent.click(screen.getByRole('button', { name: 'thread.kind_filter_clear' }));
  expect(setQuery).toHaveBeenCalledWith('');
  expect(onProjectFilterChange).toHaveBeenCalledWith('all');
  expect(onKindFilterChange).toHaveBeenCalledWith('all');
});

it.each(['/threads', '/projects'])('clears a search with no matches on %s', path => {
  const setQuery = vi.fn();
  render(panel(path, undefined, { threads: [], projects: [], query: 'absent', setQuery }));
  expect(screen.getByText(path === '/projects' ? 'project.no_matches' : 'thread.no_matches')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'filters.clear_search' }));
  expect(setQuery).toHaveBeenCalledWith('');
});
