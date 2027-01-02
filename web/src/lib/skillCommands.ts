/**
 * Client-side mirror of `skill_commands()` in `backend/relay/skills/rules.py`.
 *
 * Only leading `$slug` command tokens immediately after optional leading
 * `@Agent` addresses are required skills — paths, URLs, and dollar signs later in
 * prose stay plain text.
 */

const SKILL_PART = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_TOKEN_LENGTH = 513;

export type SkillCommandRange = {
  start: number;
  end: number;
  text: string;
};

export type SkillTextSegment = {
  text: string;
  skill: boolean;
};

export function isSkillCommandToken(token: string): boolean {
  if (!token.startsWith("$") || token.length > MAX_SKILL_TOKEN_LENGTH) return false;
  const parts = token.slice(1).split("/");
  const name = parts.pop();
  if (!name || !SKILL_NAME.test(name)) return false;
  return parts.every((part) => SKILL_PART.test(part));
}

function skipWhitespace(text: string, offset: number): number {
  let cursor = offset;
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  return cursor;
}

/**
 * Find the ranges of leading `$skill` tokens in `text`, immediately after any
 * recognized `leadingMentions` prefix. An unrecognized leading `@` stops parsing
 * so blocked/unknown addresses never highlight skills that will not run.
 */
export function leadingSkillRanges(
  text: string,
  leadingMentions: readonly string[] = [],
): SkillCommandRange[] {
  let cursor = skipWhitespace(text, 0);
  if (text.startsWith("@", cursor)) {
    const addresses = [...new Set(leadingMentions.filter(Boolean).map((item) => item.toLowerCase()))]
      .sort((left, right) => right.length - left.length);
    if (!addresses.length) return [];
    while (text.startsWith("@", cursor)) {
      const lowered = text.slice(cursor).toLowerCase();
      const matched = addresses.find((address) => {
        if (!lowered.startsWith(address)) return false;
        const next = text[cursor + address.length];
        return next === undefined || /\s/.test(next);
      });
      if (!matched) return [];
      cursor = skipWhitespace(text, cursor + matched.length);
    }
  }
  return skillRangesAt(text, cursor);
}

/** The composer has already resolved addresses and any Goal shortcut. */
export function skillRangesAt(text: string, offset: number): SkillCommandRange[] {
  let cursor = skipWhitespace(text, offset);
  if (!text.startsWith("$", cursor)) return [];

  const ranges: SkillCommandRange[] = [];
  while (cursor < text.length) {
    let end = cursor;
    while (end < text.length && !/\s/.test(text[end])) end += 1;
    const token = text.slice(cursor, end);
    if (!isSkillCommandToken(token)) break;
    ranges.push({ start: cursor, end, text: token });
    cursor = skipWhitespace(text, end);
  }
  return ranges;
}

export function extractLeadingSkillTokens(
  text: string,
  leadingMentions: readonly string[] = [],
): string[] {
  return leadingSkillRanges(text, leadingMentions).map((range) => range.text);
}

/**
 * Split a string starting immediately after optional leading mention nodes so
 * only matching leading `$skill` tokens become skill chips.
 */
export function splitLeadingSkillPrefix(
  text: string,
  tokens: readonly string[],
): SkillTextSegment[] {
  if (!tokens.length || !text) return [{ text, skill: false }];
  const segments: SkillTextSegment[] = [];
  let cursor = 0;
  let matchedAny = false;

  for (const token of tokens) {
    const nextStart = skipWhitespace(text, cursor);
    if (!text.startsWith(token, nextStart)) break;
    const nextEnd = nextStart + token.length;
    const after = text[nextEnd];
    if (after !== undefined && !/\s/.test(after)) break;
    if (nextStart > cursor) segments.push({ text: text.slice(cursor, nextStart), skill: false });
    segments.push({ text: token, skill: true });
    cursor = nextEnd;
    matchedAny = true;
  }

  if (!matchedAny) return [{ text, skill: false }];
  if (cursor < text.length) segments.push({ text: text.slice(cursor), skill: false });
  return segments;
}
