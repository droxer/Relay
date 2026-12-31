/** Keep the draft as entered so blank lines and the cursor survive edits.
 * The backend additionally enforces the Computer's deliverable scope. */
export function parseRequiredFiles(text = "") {
  const paths: string[] = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const path = line.trim();
    if (!path) continue;
    if (paths.length === 20) return { paths, error: "task_delivery.limit", line: index + 1 };
    if (Array.from(path).length > 512 || /[\\:\p{C}]/u.test(path)
      || path.split("/").some(part => !part || part === "." || part === "..") || paths.includes(path)) {
      return { paths, error: "task_delivery.invalid", line: index + 1 };
    }
    paths.push(path);
  }
  return { paths, error: undefined, line: undefined };
}
