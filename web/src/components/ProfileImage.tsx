"use client";

import { useState, type ReactNode } from "react";

/* The largest rendered size, the 64px picker (`--avatar-2xl`). Call sites
   size the box from 16px up and CSS stretches the image to fill it; the
   attributes give the image its square ratio and a reserved box before the
   upload decodes, so a row does not reflow as faces load. */
const PROFILE_IMAGE_PX = 64;

export function ProfileImage({
  src,
  alt,
  fallback,
  className = "",
}: {
  src?: string | null;
  alt: string;
  fallback: ReactNode;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imageSrc = src && src !== failedSrc ? src : null;
  return (
    <span className={`profile-image${className ? ` ${className}` : ""}`} data-has-image={imageSrc ? "true" : "false"}>
      {/* eslint-disable-next-line @next/next/no-img-element -- static export (no next/image optimizer); a user-uploaded image */}
      {imageSrc ? <img src={imageSrc} alt={alt} width={PROFILE_IMAGE_PX} height={PROFILE_IMAGE_PX} onError={() => setFailedSrc(imageSrc)} /> : fallback}
    </span>
  );
}
