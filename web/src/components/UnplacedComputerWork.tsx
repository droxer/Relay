"use client";
import "../styles/features/tasks-workspace.css";

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUpdateTaskMutation } from "../hooks/mutations/useTaskMutations";
import type { RelayTaskListItem } from '../types';
import { Button } from '@/components/ui/button';
import { Pagination } from '@/components/ui/Pagination';
import type { Page } from '../lib/pagination';

type UnplacedTask = Pick<RelayTaskListItem, 'id' | 'title'>;

/** Old intake and Automations have no saved Computer; placement is explicit. */
export function UnplacedComputerWork({ computerId, tasks, page, onPageChange }: {
  computerId: string;
  tasks: UnplacedTask[];
  page?: Page<UnplacedTask>;
  onPageChange?: (page: number) => void;
}) {
  const { t } = useTranslation();
  const updateTaskMutation = useUpdateTaskMutation();
  const [pending, setPending] = useState<string | null>(null);
  if (!tasks.length) return null;
  return <details className="computer-unplaced-work">
    <summary>{t('computer.unplaced_work', { count: page?.total ?? tasks.length })}</summary>
    <ul>{tasks.map(task => <li key={task.id}>
      <span>{task.title}</span>
      <Button variant="outline" size="sm" disabled={pending !== null} onClick={async () => {
        setPending(task.id);
        try { await updateTaskMutation.mutateAsync({ taskId: task.id, input: { computerId } }); }
        catch { /* The mutation reports the error and preserves this placement choice. */ }
        finally { setPending(null); }
      }}>{t('computer.place_work_here')}</Button>
    </li>)}</ul>
    {page && onPageChange ? <Pagination page={page} onPageChange={onPageChange} label={t('computer.unplaced_work', { count: page.total })} /> : null}
  </details>;
}
