import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAppPath } from '../src/lib/appRoute.ts';
import { resolveWorkspaceRoute } from '../src/lib/workspaceScope.ts';
import type { RelaySession, RelayTaskListItem } from '../src/types.ts';

const baseTask: RelayTaskListItem = {
  id: 't1',
  title: 'Work',
  description: '',
  priority: 'normal',
  status: 'backlog',
  isRoutine: false,
  linkedSessionIds: [],
  createdAt: '2026-12-21',
  updatedAt: '2026-12-21',
};

const nodes = [{ id: 'n1', userId: 'u1', workspaceId: 'm1' }];

function resolve(path: string, {
  search = '',
  tasks = [] as RelayTaskListItem[],
  sessions = [] as RelaySession[],
  ready = true,
  failed = false,
} = {}) {
  return resolveWorkspaceRoute({
    location: parseAppPath(path),
    search,
    tasks,
    sessions,
    nodes,
    ready,
    failed,
  });
}

test('global Tasks and Automations keep Computer-bound, Project-owned, and unplaced records global', () => {
  const scopes = [
    { label: 'computer', projectId: undefined, computerId: 'device:u1:m1' },
    { label: 'project', projectId: 'p1', computerId: undefined },
    { label: 'unplaced', projectId: undefined, computerId: undefined },
  ];
  for (const scope of scopes) {
    const task: RelayTaskListItem = { ...baseTask, id: 't1', ...scope };
    const routine: RelayTaskListItem = { ...baseTask, id: 'a1', isRoutine: true, ...scope };
    const run: RelayTaskListItem = { ...baseTask, id: 'r1', sourceRoutineId: 'a1', ...scope };

    assert.deepEqual(resolve('/tasks/t1', { search: '?tab=artifacts&q=abc', tasks: [task] }),
      { destination: null, pending: false }, `task ${scope.label}`);
    assert.deepEqual(resolve('/automations/a1', { search: '?tab=artifacts', tasks: [routine] }),
      { destination: null, pending: false }, `routine ${scope.label}`);
    assert.deepEqual(resolve('/automations/a1/runs/r1', { search: '?tab=artifacts', tasks: [run] }),
      { destination: null, pending: false }, `run ${scope.label}`);
    assert.deepEqual(resolve('/tasks/r1', { search: '?tab=artifacts', tasks: [run] }),
      { destination: null, pending: false }, `run on global tasks ${scope.label}`);
  }
});

test('global shape corrections stay on global routes and preserve query state', () => {
  const computerRoutine: RelayTaskListItem = { ...baseTask, id: 'a1', isRoutine: true, computerId: 'c1' };
  const computerRun: RelayTaskListItem = { ...baseTask, id: 'r1', sourceRoutineId: 'a1', computerId: 'c1' };
  const projectRun: RelayTaskListItem = { ...baseTask, id: 'r1', sourceRoutineId: 'a1', projectId: 'p1' };
  const computerTask: RelayTaskListItem = { ...baseTask, id: 't1', computerId: 'c1' };

  assert.deepEqual(
    resolve('/automations/r1', { search: '?tab=artifacts&state=paused', tasks: [computerRun] }),
    { destination: '/automations/a1/runs/r1?tab=artifacts&state=paused', pending: true },
  );
  assert.deepEqual(
    resolve('/automations/wrong/runs/r1', { search: '?tab=activity', tasks: [projectRun] }),
    { destination: '/automations/a1/runs/r1?tab=activity', pending: true },
  );
  assert.deepEqual(
    resolve('/tasks/a1', { search: '?tab=workspace&q=nightly', tasks: [computerRoutine] }),
    { destination: '/automations/a1?tab=artifacts&q=nightly', pending: true },
  );
  assert.deepEqual(
    resolve('/automations/t1', { search: '?tab=artifacts', tasks: [computerTask] }),
    { destination: '/tasks/t1?tab=artifacts', pending: true },
  );
});

test('explicit Project scope keeps own records and redirects conflicting ones', () => {
  const projectTask: RelayTaskListItem = { ...baseTask, id: 't1', projectId: 'p1' };
  const computerTask: RelayTaskListItem = { ...baseTask, id: 't2', computerId: 'c1' };
  const unplacedTask: RelayTaskListItem = { ...baseTask, id: 't3' };

  assert.deepEqual(
    resolve('/projects/p1', { search: '?task=t1', tasks: [projectTask] }),
    { destination: null, pending: false },
  );
  assert.deepEqual(
    resolve('/projects/wrong', { search: '?task=t1&recordTab=artifacts&q=x', tasks: [projectTask] }),
    { destination: '/projects/p1?q=x&task=t1&recordTab=artifacts', pending: true },
  );
  assert.deepEqual(
    resolve('/projects/p1', { search: '?task=t2&recordTab=artifacts&q=x', tasks: [computerTask] }),
    { destination: '/computers/c1/tasks/t2?tab=artifacts&q=x', pending: true },
  );
  assert.deepEqual(
    resolve('/projects/p1', { search: '?task=t3&recordTab=artifacts', tasks: [unplacedTask] }),
    { destination: '/tasks/t3?tab=artifacts', pending: true },
  );
});

test('explicit Computer scope keeps own records and redirects conflicting, Project, and unplaced records', () => {
  const computerTask: RelayTaskListItem = { ...baseTask, id: 't1', computerId: 'c1' };
  const computerRoutine: RelayTaskListItem = { ...baseTask, id: 'a1', isRoutine: true, computerId: 'c1' };
  const computerRun: RelayTaskListItem = { ...baseTask, id: 'r1', sourceRoutineId: 'a1', computerId: 'c1' };
  const projectTask: RelayTaskListItem = { ...baseTask, id: 'pt', projectId: 'p1' };
  const unplacedTask: RelayTaskListItem = { ...baseTask, id: 'ut' };
  const legacyTask: RelayTaskListItem = { ...baseTask, id: 'lt', linkedSessionIds: ['s1'] };
  const legacySessions = [{ id: 's1', daemonNodeId: 'n1' }] as RelaySession[];

  assert.deepEqual(
    resolve('/computers/c1/tasks/t1', { tasks: [computerTask] }),
    { destination: null, pending: false },
  );
  assert.deepEqual(
    resolve('/computers/c1/automations/a1/runs/r1', { tasks: [computerRun] }),
    { destination: null, pending: false },
  );
  assert.deepEqual(
    resolve('/computers/c1/automations/r1', { tasks: [computerRun] }),
    { destination: '/computers/c1/automations/a1/runs/r1', pending: true },
  );
  assert.deepEqual(
    resolve('/computers/c1/tasks/a1', { tasks: [computerRoutine] }),
    { destination: '/computers/c1/automations/a1', pending: true },
  );
  assert.deepEqual(
    resolve('/computers/c2/tasks/t1', { search: '?tab=artifacts', tasks: [computerTask] }),
    { destination: '/computers/c1/tasks/t1?tab=artifacts', pending: true },
  );
  assert.deepEqual(
    resolve('/computers/c1/tasks/pt', { search: '?tab=artifacts', tasks: [projectTask] }),
    { destination: '/projects/p1?task=pt&recordTab=artifacts', pending: true },
  );
  assert.deepEqual(
    resolve('/computers/c1/tasks/ut', { tasks: [unplacedTask] }),
    { destination: '/tasks/ut', pending: true },
  );
  assert.deepEqual(
    resolve('/computers/c1/tasks/lt', { tasks: [legacyTask], sessions: legacySessions }),
    { destination: '/computers/device%3Au1%3Am1/tasks/lt', pending: true },
  );
});

test('pending does not unmount global task or automation routes while loading', () => {
  for (const path of [
    '/tasks',
    '/automations',
    '/threads',
    '/threads/new',
    '/tasks/t1',
    '/automations/a1',
    '/automations/a1/runs/r1',
    '/computers/c1/tasks/t1',
    '/projects/p1',
  ]) {
    assert.deepEqual(resolve(path, { ready: false }), { destination: null, pending: false }, path);
  }
  assert.deepEqual(resolve('/threads/s1', { ready: false }), { destination: null, pending: true });
  assert.deepEqual(resolve('/tasks/t1/threads/s1', { ready: false }), { destination: null, pending: true });
  assert.deepEqual(resolve('/threads/s1', { ready: false, failed: true }), { destination: null, pending: false });
  assert.deepEqual(resolve('/unknown/path', { ready: false }), { destination: null, pending: false });
});

test('thread links still redirect to their owning Project or Computer workspace', () => {
  const projectSession = { id: 'sp', projectId: 'p1' } as RelaySession;
  const computerSession = { id: 'sc', daemonNodeId: 'n1' } as RelaySession;

  assert.deepEqual(
    resolve('/threads/sp', { search: '?space=1', sessions: [projectSession] }),
    { destination: '/projects/p1/threads/sp?space=1', pending: true },
  );
  assert.deepEqual(
    resolve('/threads/sc', { search: '?space=1', sessions: [computerSession] }),
    { destination: '/computers/device%3Au1%3Am1/threads/sc?space=1', pending: true },
  );
  assert.deepEqual(
    resolve('/computers/other/threads/sc', { sessions: [computerSession] }),
    { destination: '/computers/device%3Au1%3Am1/threads/sc', pending: true },
  );
});
