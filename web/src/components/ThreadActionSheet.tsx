import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ActionEdit, ActionPin, ActionUnpin, AdminDelete, ICON } from "./icons";
import { Dialog, DialogBackdrop, DialogContent, DialogPortal, DialogTitle, DialogViewport } from "./ui/dialog";

type Props = {
  title: string;
  trigger: RefObject<HTMLButtonElement | null>;
  onOpenChange: (open: boolean) => void;
  onSelectMultiple?: () => void;
  selectDisabled?: boolean;
  onPin?: () => void;
  pinned?: boolean;
  pinDisabled?: boolean;
  onRename?: () => void;
  onDelete?: () => void;
  deleteEnabled: boolean;
};

export function ThreadActionSheet({
  title, trigger, onOpenChange, onSelectMultiple, selectDisabled,
  onPin, pinned, pinDisabled, onRename, onDelete, deleteEnabled,
}: Props) {
  const { t } = useTranslation();
  const actions = [
    { label: t("project.discussions_select"), run: onSelectMultiple, disabled: selectDisabled },
    { label: t(pinned ? "project.discussions_unpin" : "project.discussions_pin"), run: onPin,
      Icon: pinned ? ActionUnpin : ActionPin, disabled: pinDisabled },
    { label: t("thread.rename"), run: onRename, Icon: ActionEdit },
    { label: t(deleteEnabled ? "thread.delete" : "thread.delete_blocked"), run: onDelete,
      Icon: AdminDelete, disabled: !deleteEnabled, danger: true },
  ];

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogBackdrop className="more-sheet-backdrop" />
        <DialogViewport className="more-sheet-viewport">
          <DialogContent className="more-sheet" finalFocus={trigger}>
            <header className="more-sheet-head py-3">
              <DialogTitle className="more-sheet-title truncate">{title}</DialogTitle>
            </header>
            <ul className="more-sheet-group">
              {actions.map(({ label, run, Icon, disabled, danger }) => run && (
                <li key={label}>
                  <button
                    type="button"
                    className={danger ? "more-sheet-row more-sheet-row--danger" : "more-sheet-row"}
                    disabled={disabled}
                    onClick={() => { onOpenChange(false); run(); }}
                  >
                    {Icon && <Icon size={ICON.sm} aria-hidden="true" />}
                    {label}
                  </button>
                </li>
              ))}
            </ul>
            <div className="more-sheet-group">
              <button type="button" className="more-sheet-row" onClick={() => onOpenChange(false)}>
                {t("dialog.cancel")}
              </button>
            </div>
          </DialogContent>
        </DialogViewport>
      </DialogPortal>
    </Dialog>
  );
}
