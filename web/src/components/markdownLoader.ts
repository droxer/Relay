/* Keep the Markdown pipeline off pages that never render a message.
   preloadMarkdown() lets a conversation start that download early. */

type MarkdownModule = typeof import("./Markdown");

/* React.lazy suspends on its first render even when the chunk is already
   here, and a Suspense boundary that has shown its fallback holds the content
   back for React's ~300ms reveal throttle — so a preloaded pipeline still
   painted every turn as plain text and reflowed it a beat later. Once the
   module has resolved it is rendered directly; lazy only covers the wait.
   Each instance picks its path once, at mount: switching an instance mounted
   during the wait over to the direct path would remount its subtree. */
export let loadedMarkdown: MarkdownModule | null = null;
let markdownRequest: Promise<MarkdownModule> | null = null;
export const loadMarkdown = (): Promise<MarkdownModule> => {
  markdownRequest ??= import("./Markdown").then(
    (module) => (loadedMarkdown = module),
    (error: unknown) => {
      // A failed chunk may load on the next attempt (a deploy in between).
      markdownRequest = null;
      throw error;
    },
  );
  return markdownRequest;
};

export function preloadMarkdown(): void {
  void loadMarkdown().catch(() => undefined);
}
