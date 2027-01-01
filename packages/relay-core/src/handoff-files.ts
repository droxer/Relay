/**
 * Names of the handoff notes a thread's agents keep in the shared workspace.
 *
 * The backend picks `.relay/threads/<sessionId>/HANDOFF.md` (or `<routineId>`
 * for the shared handoff across automation runs) and sends it as
 * `progress_file` for the current run.
 */

const STEM = "HANDOFF";
const LEGACY_STEM = "PROGRESS";

/** The pre-rename name of a notes file, which a task started before the
 * rename may still have in its workspace; undefined when there is none. */
export function legacyHandoffFile(notesFile: string): string | undefined {
  return notesFile.startsWith(STEM) ? LEGACY_STEM + notesFile.slice(STEM.length) : undefined;
}
