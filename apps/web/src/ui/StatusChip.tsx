import type { RepoListItem } from "@footing/api-contract";

export type Status = NonNullable<RepoListItem["assessment"]>["checks"][number]["status"];

// Neutral colors with an icon and a word: color is never the only signal (web-ui.md, accessibility).
// A failed check is an "opportunity", not a failure (web-ui.md, language and tone).
export const STATUS_LOOK: Record<Status, { icon: string; label: string }> = {
  pass: { icon: "✓", label: "Pass" },
  fail: { icon: "○", label: "Opportunity" },
  warn: { icon: "△", label: "Warn" },
  not_applicable: { icon: "–", label: "N/A" },
  unknown: { icon: "?", label: "Unknown" },
  error: { icon: "!", label: "Error" },
};

export const STATUSES = Object.keys(STATUS_LOOK) as Status[];

export function StatusChip({ status, reason }: { status: Status; reason?: string }) {
  const look = STATUS_LOOK[status];
  return (
    <span className={`chip chip-${status}`} title={reason}>
      <span className="icon" aria-hidden="true">
        {look.icon}
      </span>
      {look.label}
    </span>
  );
}
