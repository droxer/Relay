import { lazy, Suspense, useEffect, useLayoutEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { invocableSkills, type InvocableSkill } from "../../api";
import { isSkillCommandToken } from "../../lib/skillCommands";
import { useKeyChange } from "../../hooks/useKeyChange";

const SkillMenuPopup = lazy(() => import("./SkillMenuPopup"));

export function useSkillMenu(
  text: string, setText: (value: string) => void, input: RefObject<HTMLTextAreaElement | null>,
  recipients: readonly (string | null)[], projectId?: string, task = false, skillStart = 0,
) {
  const { t } = useTranslation();
  const id = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const [dismissed, dismiss] = useState<string | null>(null);
  const [items, setItems] = useState<InvocableSkill[] | null>(null);
  const [failed, setFailed] = useState(false);
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (pendingCaret.current !== null) {
      input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [text, input]);
  const selected = useRef<HTMLButtonElement>(null);
  const prefix = text.slice(skillStart, caret ?? 0).trimStart();
  const tokens = prefix.split(/\s+/);
  const fragment = tokens.pop() ?? "";
  const open = caret !== null && caret > skillStart && text !== dismissed
    && fragment.startsWith("$") && !fragment.startsWith("$$") && tokens.every(isSkillCommandToken);
  const hasDollar = text.includes("$");
  useEffect(() => {
    if (open || hasDollar) void import("../../styles/features/composer-skills.css");
  }, [open, hasDollar]);
  const scope = open ? JSON.stringify([...new Set(recipients.filter(Boolean))]) : "";
  useKeyChange(text, () => { dismiss(null); setIndex(0); });
  useKeyChange(scope + ":" + projectId, () => { setItems(null); setFailed(false); setIndex(0); });
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    const ids: string[] = JSON.parse(scope);
    Promise.all(ids.map(agent => invocableSkills(agent, projectId, controller.signal)))
      .then(results => {
        if (controller.signal.aborted) return;
        const others = results.slice(1).map(result => new Set(result.skills.map(item => item.slug)));
        setItems((results[0]?.skills ?? []).filter(item => others.every(set => set.has(item.slug))));
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [scope, projectId]);
  const query = fragment.slice(1).toLowerCase();
  const matches = (items ?? []).filter(item => !tokens.includes("$" + item.slug)
    && (item.slug.includes(query) || item.description.toLowerCase().includes(query)));
  const active = index < matches.length ? index : 0;
  useEffect(() => { selected.current?.scrollIntoView?.({ block: "nearest" }); }, [active, open]);
  function pick(skill: InvocableSkill) {
    if (caret === null) return;
    const before = text.slice(0, caret - fragment.length) + "$" + skill.slug + " ";
    pendingCaret.current = before.length;
    setText(before + text.slice(caret).replace(/^\S*\s?/, ""));
    setCaret(before.length);
    input.current?.focus();
  }
  function handleKey(key: string) {
    if (!open) return false;
    if (key === "Escape") dismiss(text);
    else if ((key === "Enter" || key === "Tab") && matches[active]) pick(matches[active]);
    else if (key === "Enter" && !items && !failed) return true;
    else if (matches.length && key === "Home") setIndex(0);
    else if (matches.length && key === "End") setIndex(matches.length - 1);
    else if (matches.length && (key === "ArrowUp" || key === "ArrowDown")) {
      setIndex((active + (key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length);
    } else return false;
    return true;
  }
  const title = t(task ? "composer.skill_task" : "composer.skill_turn");
  const status = matches.length ? null
    : failed ? { tone: "error" as const, label: t("composer.skill_error") }
    : items ? { tone: "empty" as const, label: t("composer.skill_empty") }
    : { tone: "loading" as const, label: t("composer.skill_loading") };
  const menu = open && (
    <Suspense fallback={null}>
      <SkillMenuPopup
        id={id}
        title={title}
        hint={t("composer.skill_hint")}
        task={task}
        status={status}
        matches={matches}
        active={active}
        selectedRef={selected}
        onHover={setIndex}
        onPick={pick}
      />
    </Suspense>
  );
  function handleTaskKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
      || event.shiftKey || event.ctrlKey || event.metaKey || !handleKey(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
  }
  return {
    menu,
    handleKey,
    handleTaskKey,
    setCaret,
    aria: open && matches.length ? {
      ...(task ? { role: "combobox" as const, "aria-expanded": true } : {}),
      "aria-controls": id,
      "aria-activedescendant": id + active,
      "aria-autocomplete": "list" as const,
    } : {},
  };
}
