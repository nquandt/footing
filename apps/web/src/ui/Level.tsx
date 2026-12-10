// Level badge and the level distribution bar. Levels are ordinal: one blue ramp, light to dark;
// level 0 ("no level yet") is gray. Every bar has a legend, labels and a table view.

export function LevelBadge({ level, state }: { level: number | null | undefined; state?: string }) {
  if (level === null || level === undefined) return <span className="muted">–</span>;
  return (
    <span className="level" title={state === "unconfirmed" ? "Unconfirmed: a check couldn't run" : undefined}>
      <span className={`swatch level-${Math.min(level, 4)}`} aria-hidden="true" />
      Level {level}
      {state === "unconfirmed" && <span className="muted">*</span>}
    </span>
  );
}

export interface LevelCount {
  level: number;
  count: number;
}

export function levelName(level: number, names: Map<number, string>): string {
  if (level === 0) return "Level 0 · not yet";
  const n = names.get(level);
  return n ? `Level ${level} · ${n}` : `Level ${level}`;
}

export function LevelBar({ counts, names }: { counts: LevelCount[]; names: Map<number, string> }) {
  const total = counts.reduce((n, c) => n + c.count, 0);
  if (total === 0) return <p className="muted">No assessed repos.</p>;
  const shown = counts.filter((c) => c.count > 0);
  return (
    <figure style={{ margin: 0 }}>
      <div className="stackbar" role="img" aria-label="Repos per level">
        {shown.map((c) => (
          <div
            key={c.level}
            className={`level-${Math.min(c.level, 4)}`}
            style={{ flexGrow: c.count, flexBasis: 0 }}
            title={`${levelName(c.level, names)}: ${c.count} repos (${Math.round((c.count / total) * 100)}%)`}
          />
        ))}
      </div>
      <figcaption className="legend">
        {counts.map((c) => (
          <span key={c.level} className="level">
            <span className={`swatch level-${Math.min(c.level, 4)}`} aria-hidden="true" />
            {levelName(c.level, names)}: <strong>{c.count}</strong>
            <span className="muted">({Math.round((c.count / total) * 100)}%)</span>
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
