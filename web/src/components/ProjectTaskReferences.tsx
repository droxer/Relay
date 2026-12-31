import { ProjectTaskReferences } from "./markdown/context";
import { useContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { taskRanges } from "../lib/projectTaskReferences";
import { taskRef } from "../lib/taskRef";
import type { RelayTaskListItem } from "../types";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription,
  DialogPortal, DialogTitle, DialogTrigger, DialogViewport } from "./ui/dialog";

function TaskReference({ task, label }: { task: RelayTaskListItem; label: string }) {
  const { t } = useTranslation();
  return (
    <Dialog>
      <DialogTrigger className="msg-task-reference" title={task.title}>{label}</DialogTrigger>
      <DialogPortal>
        <DialogBackdrop className="dialog-backdrop" />
        <DialogViewport className="dialog-viewport">
          <DialogContent className="dialog-modal">
            <div className="meta-text flex items-center justify-between gap-2 px-2 py-1">
              {taskRef(task)} · {t(`backlog.statuses.${task.status}`)}
              <DialogClose>{t("sheet.close")}</DialogClose>
            </div>
            <DialogTitle className="dialog-title">{task.title}</DialogTitle>
            <DialogDescription className="dialog-message whitespace-pre-wrap">{task.description}</DialogDescription>
          </DialogContent>
        </DialogViewport>
      </DialogPortal>
    </Dialog>
  );
}

// Work only on prose nodes. Markdown links, inline code and fences own their text.
export function TaskReferenceText({ children }: { children: ReactNode }) {
  const index = useContext(ProjectTaskReferences)?.index;
  if (!index?.size) return children;
  const render = (child: ReactNode, key: number): ReactNode => {
    if (Array.isArray(child)) return child.map(render);
    if (typeof child !== "string" || !child.includes("#")) return child;
    const parts: ReactNode[] = [];
    let offset = 0;
    for (const { start, end, task } of taskRanges(child, index)) {
      parts.push(child.slice(offset, start), <TaskReference key={`${key}-${start}`} task={task} label={child.slice(start, end)} />);
      offset = end;
    }
    return offset ? [...parts, child.slice(offset)] : child;
  };
  return render(children, 0);
}
