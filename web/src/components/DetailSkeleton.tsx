import { cn } from "@/lib/utils";

export type DetailSkeletonVariant =
  | "project"
  | "skill"
  | "preview"
  | "file"
  | "page"
  | "record"
  | "transcript"
  | "section";

/** Content-shaped placeholders; the label is the only announced content. */
export function DetailSkeleton({
  label,
  variant = "skill",
  className,
}: {
  label: string;
  variant?: DetailSkeletonVariant;
  className?: string;
}) {
  const hasHeader = variant === "project" || variant === "skill" || variant === "page" || variant === "record";
  const tabCount = variant === "project" ? 6 : variant === "record" ? 4 : 0;

  if (variant === "transcript") {
    return (
      <div
        className={cn("detail-skeleton detail-skeleton--transcript", className)}
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <span className="sr-only">{label}</span>
        <div className="detail-skeleton-transcript" aria-hidden="true">
          <div className="detail-skeleton-turn flex flex-col gap-(--sp-3) detail-skeleton-turn--user">
            <span className="list-skeleton-bar detail-skeleton-turn-line" />
            <span className="list-skeleton-bar detail-skeleton-turn-line detail-skeleton-turn-line--short" />
          </div>
          <div className="detail-skeleton-turn flex flex-col gap-(--sp-3) detail-skeleton-turn--agent">
            <span className="list-skeleton-bar detail-skeleton-heading" />
            <span className="list-skeleton-bar detail-skeleton-line" />
            <span className="list-skeleton-bar detail-skeleton-line" />
            <span className="list-skeleton-bar detail-skeleton-line" />
          </div>
          <div className="detail-skeleton-turn flex flex-col gap-(--sp-3) detail-skeleton-turn--agent">
            <span className="list-skeleton-bar detail-skeleton-line" />
            <span className="list-skeleton-bar detail-skeleton-line" />
          </div>
        </div>
      </div>
    );
  }

  const sectionCount = variant === "file" || variant === "section" ? 1 : 2;
  const lineCount = variant === "file" ? 10 : variant === "section" ? 3 : 4;

  return (
    <div
      className={cn(`detail-skeleton detail-skeleton--${variant}`, className)}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">{label}</span>
      <div aria-hidden="true">
        {hasHeader ? (
          <div className="detail-skeleton-header">
            <span className="list-skeleton-bar detail-skeleton-title" />
            <span className="list-skeleton-bar detail-skeleton-meta" />
            {tabCount > 0 ? (
              <div className="detail-skeleton-tabs">
                {Array.from({ length: tabCount }, (_, index) => <span className="list-skeleton-bar" key={index} />)}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="detail-skeleton-body">
          {Array.from({ length: sectionCount }, (_, section) => (
            <div className="detail-skeleton-section flex flex-col gap-(--sp-4)" key={section}>
              {variant !== "file" ? <span className="list-skeleton-bar detail-skeleton-heading" /> : null}
              {Array.from({ length: lineCount }, (_, line) => (
                <span className="list-skeleton-bar detail-skeleton-line" key={line} />
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
