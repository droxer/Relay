import type { ComponentProps } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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
  const activity = within(rail).getByRole('list', { name: project.name });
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

it('toggles the segmented quick filters on the Threads rail only', () => {
  const onKindFilterChange = vi.fn();
  const options = { onKindFilterChange };
  const view = render(panel('/projects/p/threads/s1', 's1', options));
  const group = screen.getByRole('group', { name: 'thread.kind_filter_label' });
  expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual([
    'thread.kind_filter_all', 'thread.kind_filter_tasks', 'thread.kind_filter_chats',
  ]);
  const [all, tasks, chats] = within(group).getAllByRole('button');
  expect(all.getAttribute('aria-pressed')).toBe('true');
  expect(tasks.getAttribute('aria-pressed')).toBe('false');
  expect(chats.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(tasks);
  expect(onKindFilterChange).toHaveBeenLastCalledWith('tasks');
  view.rerender(panel('/projects/p/threads/s1', 's1', { ...options, kindFilter: 'tasks' }));
  expect(all.getAttribute('aria-pressed')).toBe('false');
  expect(tasks.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: 'thread.remove_filter' })).toBeNull();
  fireEvent.click(chats);
  expect(onKindFilterChange).toHaveBeenLastCalledWith('chats');
  view.rerender(panel('/projects/p/threads/s1', 's1', { ...options, kindFilter: 'chats' }));
  expect(all.getAttribute('aria-pressed')).toBe('false');
  expect(tasks.getAttribute('aria-pressed')).toBe('false');
  expect(chats.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(chats);
  expect(onKindFilterChange).toHaveBeenLastCalledWith('all');
  fireEvent.click(all);
  expect(onKindFilterChange).toHaveBeenLastCalledWith('all');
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

it('renders an older project thread alongside OlderThreadsLoader without duplicate keys', () => {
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
    expect(screen.getByRole('list', { name: project.name })).toBeTruthy();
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

afterEach(() => sessionStorage.removeItem('relay.threadList.collapsedProjects'));

it('remembers collapsed projects but temporarily reveals search and project matches', () => {
  const view = render(panel('/threads', 'outside'));
  const toggle = () => screen.getByRole('button', { name: /Harness Research/ });
  const list = screen.getByRole('list', { name: project.name });
  expect(toggle().getAttribute('aria-controls')).toBe(list.id);
  fireEvent.click(toggle());
  expect(list.hidden).toBe(true);
  expect(list.childElementCount).toBe(0);
  view.unmount();
  const restored = render(panel('/threads', 'outside'));
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  for (const options of [{ query: 'Conversation' }, { projectFilter: 'project:p' }] as const) {
    restored.rerender(panel('/threads', 'outside', options));
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle());
    expect(screen.getByText('Conversation')).toBeTruthy();
    restored.rerender(panel('/threads', 'outside'));
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  }
  restored.rerender(panel('/threads', 's0', { threads: [] }));
  restored.rerender(panel('/threads', 's0'));
  expect(toggle().getAttribute('aria-expanded')).toBe('true');
});

it('keeps the selected marker and updates the highest priority signal until selection changes', () => {
  const threads = sessions.map((session, index) => ({
    session: { ...session, status: index ? 'running' as const : 'waiting_for_human' as const },
  }));
  const view = render(panel('/threads', 's1', { threads }));
  const button = screen.getByRole('button', { name: /Harness Research/ });
  fireEvent.click(button);
  expect(button.dataset.containsSelected).toBe('true');
  expect(button.textContent).toContain('thread.project_attention');
  view.rerender(panel('/threads', 's1', { threads: threads.slice(1) }));
  expect(button.textContent).toContain('thread.project_running');
  expect(button.getAttribute('aria-expanded')).toBe('false');
  view.rerender(panel('/threads', 's2', { threads }));
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.dataset.containsSelected).toBeUndefined();
});

it('keeps No project independent and works when session storage is blocked', () => {
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  try {
    render(panel('/threads', 's0', { threads: [
      { session: sessions[0] },
      { session: { ...sessions[1], projectId: undefined } },
    ] }));
    const button = screen.getByRole('button', { name: /thread.project_filter_none/ });
    fireEvent.click(button);
    expect(screen.queryByText('Task run')).toBeNull();
    expect(screen.getByText('Conversation')).toBeTruthy();
    fireEvent.click(button);
    expect(screen.getByText('Task run')).toBeTruthy();
  } finally {
    read.mockRestore();
    write.mockRestore();
  }
});

it('loads ten recent Threads per Project and remembers pins by account', () => {
  const threads = ['p', 'q'].flatMap(projectId => Array.from({ length: 22 }, (_, index) => ({
    projectName: projectId,
    session: { ...sessions[0], projectId, id: projectId + index, title: projectId + index,
      updatedAt: new Date(Date.UTC(2026, 10, index + 1)).toISOString() },
  })));
  const props = { account: 'folder-test', threads };
  const view = render(panel('/threads', 'outside', props));
  const groups = () => screen.getAllByRole('list');
  const sizes = () => groups().map(group => group.childElementCount);
  expect(sizes()).toEqual([10, 10]);
  expect(screen.getByText('p21')).toBeTruthy();
  expect(screen.queryByText('p0')).toBeNull();
  fireEvent.click(screen.getAllByText('folders.more')[0]);
  expect(sizes()).toEqual([20, 10]);
  fireEvent.click(screen.getAllByText('folders.more')[0]);
  expect(sizes()).toEqual([22, 10]);
  expect(screen.getAllByText('folders.more')).toHaveLength(1);
  fireEvent.click(screen.getAllByRole('button', { name: 'folders.pin' })[1]);
  expect(groups()[0].getAttribute('aria-label')).toBe('q');
  view.unmount();
  const next = render(panel('/threads', 'outside', props));
  expect(groups()[0].getAttribute('aria-label')).toBe('q');
  next.unmount();
  render(panel('/threads', 'outside', { ...props, account: 'different' }));
  expect(groups()[0].getAttribute('aria-label')).toBe('p');
  localStorage.removeItem('relay.pinnedProjects.folder-test');
});
