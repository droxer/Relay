/* Load highlight.js and its grammars only when a code block needs them. */

type SyntaxModule = typeof import("./syntax");

let loaded: SyntaxModule | null = null;
let pending: Promise<SyntaxModule> | null = null;

export function loadSyntax(): Promise<SyntaxModule> {
  pending ??= import("./syntax").then(
    (module) => (loaded = module),
    (error: unknown) => {
      pending = null;
      throw error;
    },
  );
  return pending;
}

export function getLoadedSyntax(): SyntaxModule | null {
  return loaded;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeCodeHtml(code: string): string {
  return code.replace(/[&<>"']/g, (character) => ESCAPES[character]!);
}
