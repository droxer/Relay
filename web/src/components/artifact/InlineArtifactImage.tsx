import { useState } from "react";
import type { RelayArtifact } from "relay-core";
import { artifactRawHref, artifactRenderMode, artifactSvgSrc } from "../../lib/artifactPreview";
import { useArtifactBody } from "../../lib/useArtifactBody";

export function InlineArtifactImage({ artifact, sessionId, alt }: {
  artifact: RelayArtifact;
  sessionId: string;
  alt: string;
}) {
  const [broken, setBroken] = useState(false);
  // Older SVG artifacts can have a generic MIME type. Decode their text in
  // an image context, just like the full preview.
  const isSvg = artifactRenderMode(artifact) === "svg";
  const needsSvgText = isSvg
    && artifact.contentType?.split(";")[0].trim().toLowerCase() !== "image/svg+xml";
  const body = useArtifactBody(sessionId, artifact.id, { enabled: needsSvgText });
  const src = needsSvgText ? artifactSvgSrc(body.data) : artifactRawHref(sessionId, artifact.id);
  if (!src || broken) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- the browser lazy-loads generated, user-owned artifacts
    <img className={`md-artifact-image${isSvg ? " is-svg" : ""}`} src={src} alt={alt} loading="lazy" decoding="async" onError={() => setBroken(true)} />
  );
}
