"use client";

import "../styles/features/project-identity.css";
import { ICON, NavProjects } from "./icons";

/** The project glyph, as the page header, empty states, and rails draw it. */
export function ProjectMark({ size = ICON.lg }: { size?: number }) {
  return (
    <span className="project-mark" aria-hidden="true">
      <NavProjects size={size} />
    </span>
  );
}
