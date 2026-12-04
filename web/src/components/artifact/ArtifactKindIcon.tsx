import type { RelayArtifact } from "relay-core";
import {
  ArtifactCommand,
  ArtifactDiff,
  ArtifactOutput,
  ArtifactPlan,
  ArtifactReview,
  ArtifactSummary,
  ArtifactTest,
} from "../icons";
import { FileFormatIcon } from "./FileFormatIcon";

export function WorkspaceFileIcon({ name, contentType, size }: { name: string; contentType?: string; size: number }) {
  return <FileFormatIcon name={name} contentType={contentType} size={size} />;
}

export function ArtifactKindIcon({ kind, size, name, contentType }: {
  kind: RelayArtifact["kind"];
  size: number;
  /** A workspace file's name, which picks its official format icon. */
  name?: string;
  contentType?: string;
}) {
  switch (kind) {
    case "plan":
      return <ArtifactPlan size={size} />;
    case "diff":
      return <ArtifactDiff size={size} />;
    case "review":
      return <ArtifactReview size={size} />;
    case "test_output":
      return <ArtifactTest size={size} />;
    case "command_log":
      return <ArtifactCommand size={size} />;
    case "summary":
      return <ArtifactSummary size={size} />;
    case "agent_output":
      return <ArtifactOutput size={size} />;
    case "workspace_file":
      return <WorkspaceFileIcon name={name ?? ""} contentType={contentType} size={size} />;
  }
}
