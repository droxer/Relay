import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "relay-core";
import type { SandboxMount } from "./execution.js";

const CONVERSATION_ROOT = "/relay-runtime-conversations";

/** Each guest sees only the conversation files of the Workspace it mounts. */
export function runtimeConversationMount(boxliteHome: string, workspace: string, sandboxId?: string): SandboxMount {
  const key = createHash("sha256").update(JSON.stringify([sandboxId, realpathSync.native(workspace)])).digest("hex");
  const root = join(boxliteHome, "relay-runtime-conversations");
  const hostPath = join(root, key);
  for (const directory of [root, hostPath]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error("Unsafe BoxLite conversation directory.");
  }
  return { hostPath, guestPath: CONVERSATION_ROOT, readOnly: false };
}

// Keep rollout paths stable while Skills views change. Codex can rebuild its
// local SQLite catalog from these rollouts. Claude stores transcripts under
// projects and their edit snapshots in file-history. The agy CLI profile
// holds the conversation databases, their summaries, and the brain directory.
const PROFILE_DIRECTORIES = {
  ".codex/sessions": "codex-sessions",
  ".codex/archived_sessions": "codex-archived-sessions",
  ".claude/projects": "claude-projects",
  ".claude/file-history": "claude-file-history",
  ".gemini/antigravity-cli": "antigravity",
};

const LINK_PROFILES = `
const fs = require("node:fs");
const path = require("node:path");
const root = ${JSON.stringify(CONVERSATION_ROOT)};
for (const [profile, entry] of Object.entries(${JSON.stringify(PROFILE_DIRECTORIES)})) {
  const destination = path.join(root, entry);
  const original = path.join("/home/agent", profile);
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(destination).isDirectory()) throw new Error("Invalid runtime conversation directory");
  fs.mkdirSync(path.dirname(original), { recursive: true, mode: 0o700 });
  const existing = fs.lstatSync(original, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() && fs.readlinkSync(original) === destination) continue;
  if (existing?.isDirectory()) {
    fs.cpSync(original, destination, { recursive: true, force: false, verbatimSymlinks: true });
    fs.renameSync(original, original + ".relay-image");
  } else if (existing) {
    throw new Error("Unexpected runtime conversation path");
  }
  fs.symlinkSync(destination, original, "dir");
}
`;

/** Called after the guest agent has adopted the Workspace owner's UID. */
export const LINK_RUNTIME_CONVERSATIONS = `
if [ -d ${CONVERSATION_ROOT} ]; then
  chown agent:agent ${CONVERSATION_ROOT}
  su agent -s /bin/bash -c ${shellQuote(`node -e ${shellQuote(LINK_PROFILES)}`)}
fi
`;
