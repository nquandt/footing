import type { ReactNode } from "react";

// Loading, error and empty states shared by the lenses.

export function Loading({ what = "data" }: { what?: string }) {
  return (
    <p className="muted" aria-live="polite">
      Loading {what}…
    </p>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  return (
    <p role="alert" className="notice">
      Couldn't load this: {error instanceof Error ? error.message : String(error)}
    </p>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function NoData() {
  return (
    <Empty>
      No repositories yet. Run <code>bun run footing discover</code> and <code>bun run footing assess</code>, then
      reload.
    </Empty>
  );
}

export function Tile({ value, label, hint }: { value: ReactNode; label: string; hint?: string }) {
  return (
    <div className="tile">
      <div className="value">{value}</div>
      <div className="label">{label}</div>
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}
