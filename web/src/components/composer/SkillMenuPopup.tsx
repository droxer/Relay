import "../../styles/features/composer-skills.css";
import type { RefObject } from "react";
import type { InvocableSkill } from "../../api";
import { ICON, NavSkills } from "../icons";

type SkillMenuPopupProps = {
  id: string;
  title: string;
  hint: string;
  task: boolean;
  status: { tone: "loading" | "empty" | "error"; label: string } | null;
  matches: readonly InvocableSkill[];
  active: number;
  selectedRef: RefObject<HTMLButtonElement | null>;
  onHover: (index: number) => void;
  onPick: (skill: InvocableSkill) => void;
};

export default function SkillMenuPopup({
  id,
  title,
  hint,
  task,
  status,
  matches,
  active,
  selectedRef,
  onHover,
  onPick,
}: SkillMenuPopupProps) {
  return (
    <div className={task ? "skill-menu-inline" : undefined} data-skills="">
      <div className="skill-menu-head">
        <span>{title}</span>
        {matches.length > 0 && (
          <span className="skill-menu-hint" aria-hidden="true">{hint}</span>
        )}
      </div>
      {status ? (
        <div className="skill-menu-status" data-tone={status.tone} role="status">{status.label}</div>
      ) : null}
      <div role="listbox" id={id} aria-label={title} className="skill-menu-list">
        {matches.map((item, i) => (
          <button
            type="button"
            role="option"
            tabIndex={-1}
            key={item.slug}
            id={id + i}
            ref={i === active ? selectedRef : undefined}
            aria-selected={i === active}
            data-selected={i === active}
            className="skill-option"
            onPointerEnter={() => onHover(i)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(item)}
          >
            <span className="skill-option-icon" aria-hidden="true">
              <NavSkills size={ICON.sm} />
            </span>
            <span className="skill-option-copy">
              <span className="skill-option-slug" translate="no">{item.slug}</span>
              {item.description ? <span className="skill-option-desc">{item.description}</span> : null}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
