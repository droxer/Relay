"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useTagCatalog } from "../../hooks/useTagCatalog";
import { mergeTagNames } from "../../lib/tagCatalog";
import { Field } from "@/components/ui/field";
import { ActionRemove, ICON } from "../icons";
import { TagBadge, TagMark } from "../TaskTags";
import { MAX_TAGS, addTags, hasTag, removeTag, tagTone } from "../../lib/taskTags";

const MAX_OFFERED = 12;

/**
 * The drawer's tag editor, as one control: an input-shaped box holding the
 * task's tag badges and, after them, the text the next tag is typed into.
 * Enter or a comma adds a tag (a pasted "a, b" adds both); Backspace in the
 * empty input removes the last one. `suggestions` — every tag already in use
 * on the page — are offered as tappable chips under the field, so filing a task
 * under an existing tag never means retyping it in a slightly different
 * spelling.
 */
export function TaskTagsField({
  tags,
  suggestions = [],
  name,
  disabled = false,
  onChange,
}: {
  tags: string[];
  suggestions?: readonly string[];
  name: string;
  disabled?: boolean;
  onChange: (tags: string[]) => void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const listId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const full = tags.length >= MAX_TAGS;
  const catalog = useTagCatalog();
  const available = mergeTagNames(suggestions, (catalog.data?.tags ?? []).map(entry => entry.name)).filter((tag) => !hasTag(tags, tag));
  const query = draft.trim().toLowerCase();
  // Typing narrows the list; the cap keeps a large catalog from pushing the
  // drawer's other fields off a phone's screen.
  const offered = (query ? available.filter((tag) => tag.toLowerCase().includes(query)) : available).slice(0, MAX_OFFERED);

  function commit(value: string): void {
    const next = addTags(tags, value);
    if (next.length !== tags.length) onChange(next);
    setDraft("");
  }

  function remove(tag: string): void {
    onChange(removeTag(tags, tag));
    // The button that was clicked is gone; keep the reader in the field.
    inputRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter" || event.key === ",") {
      // Enter must not submit the drawer's form while a tag is being typed.
      if (event.key === "," || draft.trim()) event.preventDefault();
      if (draft.trim()) commit(draft);
      return;
    }
    if (event.key === "Backspace" && !draft && tags.length) {
      onChange(tags.slice(0, -1));
    }
  }

  return (
    <Field label={t("tags.label")} htmlFor={inputId} wrapper="div">
      {/* A click on the box's empty space lands in the input, as it would
          on a plain text field; the badges' own buttons keep their clicks. */}
      <div
        className="tag-field"
        data-disabled={disabled || undefined}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault();
            inputRef.current?.focus();
          }
        }}
      >
        {tags.map((tag) => (
          <TagBadge key={tag} tag={tag} className="tag-badge--removable">
            <button
              type="button"
              className="tag-badge-remove"
              disabled={disabled}
              aria-label={t("tags.remove", { tag })}
              onClick={() => remove(tag)}
            >
              <ActionRemove size={ICON.xs} aria-hidden="true" />
            </button>
          </TagBadge>
        ))}
        <input
          ref={inputRef}
          id={inputId}
          name={name}
          className="tag-field-input"
          autoComplete="off"
          value={draft}
          disabled={disabled || full}
          placeholder={full ? t("tags.limit", { count: MAX_TAGS }) : tags.length ? t("tags.placeholder_more") : t("tags.placeholder")}
          aria-describedby={hintId}
          onChange={(event) => {
            const value = event.target.value;
            // A paste that carries a comma commits every piece at once.
            if (value.includes(",")) commit(value);
            else setDraft(value);
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            if (draft.trim()) commit(draft);
          }}
        />
      </div>
      {offered.length && !full ? (
        <div className="tag-offers grid gap-(--sp-1) min-w-0" role="group" aria-labelledby={listId}>
          <span id={listId} className="tag-offers-label">{t("tags.suggested")}</span>
          <ul className="tag-offers-list">
            {offered.map((tag) => (
              <li key={tag}>
                <button
                  type="button"
                  className="tag-badge tag-offer"
                  data-tone={tagTone(tag)}
                  disabled={disabled}
                  aria-label={t("tags.add_existing", { tag })}
                  onClick={() => { commit(tag); inputRef.current?.focus(); }}
                >
                  <TagMark tag={tag} />
                  <span className="tag-badge-text min-w-0 overflow-hidden text-ellipsis">{tag}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p id={hintId} className="m-0 text-sm leading-normal text-muted-foreground">{t("tags.hint")}</p>
    </Field>
  );
}
