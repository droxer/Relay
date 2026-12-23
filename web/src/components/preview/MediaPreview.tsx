"use client";

import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { DetailSkeleton } from "../DetailSkeleton";
import { WorkspaceFileIcon } from "../artifact/ArtifactKindIcon";
import { ICON } from "../icons";

export function AudioPreview({ src, name, contentType }: { src: string; name: string; contentType?: string }) {
  return (
    <div className="file-preview-media-card">
      <div className="file-preview-media-head inline-cluster">
        <WorkspaceFileIcon name={name} contentType={contentType} size={ICON.xl} />
        <span className="file-preview-media-name">{name}</span>
      </div>
      <audio className="file-preview-audio" controls preload="metadata" src={src} />
    </div>
  );
}

export function VideoPreview({ src, name }: { src: string; name: string }) {
  return (
    <div className="file-preview-video-wrap">
      <video className="file-preview-video" controls preload="metadata" src={src} aria-label={name} />
    </div>
  );
}

export function FontPreview({ bytes, name }: { bytes: Uint8Array; name: string }) {
  const { t } = useTranslation();
  const rawId = useId();
  const familyName = `relay-preview-font-${rawId.replace(/[^a-zA-Z0-9]/g, "")}`;
  const fontApiSupported = typeof FontFace === "function" && typeof document !== "undefined" && "fonts" in document;
  const [status, setStatus] = useState<"loading" | "ready" | "error">(fontApiSupported ? "loading" : "error");

  useEffect(() => {
    if (!fontApiSupported) return;
    let cancelled = false;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const face = new FontFace(familyName, copy.buffer);
    face.load()
      .then((loaded) => {
        if (cancelled) return;
        document.fonts.add(loaded);
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });
    return () => {
      cancelled = true;
      try {
        document.fonts.delete(face);
      } catch {
        // Ignore cleanup errors when FontFace was never added.
      }
    };
  }, [bytes, familyName, fontApiSupported]);

  if (status === "error") {
    return <p className="artifact-viewer-status">{t("preview.font_error")}</p>;
  }
  if (status === "loading") {
    return <DetailSkeleton variant="file" label={t("artifact.loading_preview")} />;
  }

  return (
    <div className="file-preview-font" style={{ fontFamily: `"${familyName}", sans-serif` }}>
      <div className="file-preview-meta-bar">
        <span>{name}</span>
      </div>
      <p className="file-preview-font-sample is-xl">The quick brown fox jumps over the lazy dog</p>
      <p className="file-preview-font-sample is-lg">ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz</p>
      <p className="file-preview-font-sample is-md">0123456789 !@#$%^&amp;*()_+-=[]{}|;:&apos;&quot;,./&lt;&gt;?</p>
      <p className="file-preview-font-sample is-sm">永和九年，岁在癸丑，暮春之初，会于会稽山阴之兰亭。</p>
    </div>
  );
}
