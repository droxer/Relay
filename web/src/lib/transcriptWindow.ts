/* How much of a transcript is mounted.

   Every turn used to mount on open — a 300-turn thread was 25k DOM nodes and a
   single 1.5s main-thread task before the reader saw its newest message, which
   is the only part they came for. The window opens on the newest page and
   grows a page at a time as the reader scrolls up. Following the latest
   output releases older mounted turns while retaining the cached history. */

export const TRANSCRIPT_PAGE_SIZE = 40;

/** Index of the first mounted message when `visible` messages are mounted. */
export function transcriptWindowStart(total: number, visible: number): number {
  return Math.max(0, total - visible);
}

/** The window after the reader reaches the top of what is mounted. */
export function nextTranscriptWindow(visible: number, total: number): number {
  return Math.min(total, visible + TRANSCRIPT_PAGE_SIZE);
}

/** The mounted count after the transcript changes length.
 *
 *  Readers in history keep their mounted turns as new output arrives.
 *  At the bottom, the window follows the newest page. */
export function transcriptVisibleAfter(previousTotal: number, visible: number, total: number, followingLatest = false): number {
  const grew = total - previousTotal;
  if (followingLatest && grew > 0) return Math.min(total, TRANSCRIPT_PAGE_SIZE);
  return Math.min(total, visible + Math.max(0, grew));
}
