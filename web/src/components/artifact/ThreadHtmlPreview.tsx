import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { RelayArtifact } from "relay-core";
import { readArtifactBlob } from "../../api";
import { artifactFileName } from "../../lib/artifactPreview";
import { blobToDataUrl } from "../../lib/blobToDataUrl";
import { imageMimeForFile } from "../../lib/fileKinds";
import { DetailSkeleton } from "../DetailSkeleton";

// Keep the generated document on an opaque origin. Install the policy before
// any authored markup so even parser-initiated requests are restricted.
const policy = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; worker-src 'none'"><meta name="referrer" content="no-referrer">`;

const maxBytes = 8 * 1024 * 1024;
const maxFiles = 32;

function resourceType(tag: string, name: string) {
  if (tag === "SCRIPT" && /\.m?js$/i.test(name)) return "text/javascript";
  if (tag === "LINK" && /\.css$/i.test(name)) return "text/css";
  return tag === "IMG" ? imageMimeForFile(name) : null;
}

async function prepareHtml(html: string, sessionId: string, files: RelayArtifact[], signal: AbortSignal) {
  // Parsing in a detached document keeps scripts inert and avoids issuing
  // resource requests relative to the Relay page while resolving filenames.
  const doc = document.implementation.createHTMLDocument("");
  doc.documentElement.innerHTML = html;
  const missing = new Set<string>();
  const urls = new Map<string, { url: string; size: number }>();
  let remaining = maxBytes;
  let attempts = 0;
  for (const node of doc.querySelectorAll('script[src], link[rel~="stylesheet"][href], img[src]')) {
    const attr = node.tagName === "LINK" ? "href" : "src";
    const ref = node.getAttribute(attr)?.trim();
    if (!ref || /^(data:|#)/i.test(ref)) continue;
    const path = ref.split(/[?#]/)[0].replace(/^(\.\/)+/, "");
    try {
      const name = decodeURIComponent(path);
      const mime = resourceType(node.tagName, name);
      const file = mime && !/[/\\:]/.test(name) && files.find(item => artifactFileName(item).split("/").pop() === name);
      if (file && mime) {
        let resource = urls.get(file.id);
        if (!resource && attempts < maxFiles && (file.bytes ?? 0) <= remaining) {
          attempts++;
          const blob = await readArtifactBlob(sessionId, file.id, signal);
          if (blob.size <= remaining) {
            resource = { url: await blobToDataUrl(blob, mime), size: blob.size };
            urls.set(file.id, resource);
          }
        }
        if (resource && resource.size <= remaining) {
          remaining -= resource.size;
          node.setAttribute(attr, resource.url);
          continue;
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
    }
    if (node.tagName === "SCRIPT") node.remove();
    else node.removeAttribute(attr);
    missing.add(path.slice(0, 100));
  }
  const source = urls.size || missing.size ? doc.documentElement.outerHTML : html;
  return { src: policy + source, missing: [...missing] };
}

export function ThreadHtmlPreview({ html, artifact, sessionId, files }: {
  html: string;
  artifact: RelayArtifact;
  sessionId: string;
  files: RelayArtifact[];
}) {
  const { t } = useTranslation();
  const path = artifactFileName(artifact);
  const folder = path.slice(0, path.lastIndexOf("/") + 1);
  const siblings = files.filter(file => {
    const other = artifactFileName(file);
    return file.kind === "workspace_file" && !!artifact.agentRunId && file.agentRunId === artifact.agentRunId
      && other.slice(0, other.lastIndexOf("/") + 1) === folder;
  });
  const { data, isError } = useQuery({
    queryKey: ["thread-html", sessionId, artifact.id, siblings.map(file => file.id).sort()],
    queryFn: ({ signal }) => prepareHtml(html, sessionId, siblings, signal),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  if (isError) return <p role="alert" className="artifact-viewer-status">{t("artifact.preview_unavailable")}</p>;
  if (!data) return <DetailSkeleton variant="file" label={t("artifact.loading_preview")} />;
  return (
    <>
      {data.missing.length > 0 && (
        <p role="status" className="artifact-viewer-status">
          {t("artifact.unavailable_resources", { names: data.missing.slice(0, 3).join(", ") })}
        </p>
      )}
      <iframe className="artifact-frame-preview" title={artifact.title} sandbox="allow-scripts"
        referrerPolicy="no-referrer" srcDoc={data.src} />
    </>
  );
}
