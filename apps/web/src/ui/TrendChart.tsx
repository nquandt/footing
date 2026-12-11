import { useId, useState } from "react";

// One-series line chart with a crosshair tooltip and dashed rule-pack markers. A table view sits below
// it in a <details>, so the chart is never the only way to read the numbers.

export interface TrendPoint {
  date: string;
  value: number;
  /** Extra text for the tooltip. */
  note?: string;
}

export function TrendChart({
  points,
  markers = [],
  label,
  unit = "%",
  max = 100,
}: {
  points: TrendPoint[];
  markers?: Array<{ date: string; label: string }>;
  label: string;
  unit?: string;
  max?: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const titleId = useId();
  if (points.length === 0) return <p className="muted">No history yet: run assess more than once to see a trend.</p>;

  const W = 720;
  const H = 200;
  const pad = { l: 36, r: 12, t: 12, b: 24 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const x = (i: number) => pad.l + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
  const y = (v: number) => pad.t + ih - (v / max) * ih;
  const d = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const ticks = [...new Set([0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(t * max)))];
  const labelEvery = Math.max(1, Math.ceil(points.length / 6));
  const h = hover === null ? null : points[hover];

  function onMove(e: React.PointerEvent<SVGRectElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const rel = ((e.clientX - rect.left) / rect.width) * iw;
    const i = points.length === 1 ? 0 : Math.round((rel / iw) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, i)));
  }

  return (
    <div className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={titleId}>
        <title id={titleId}>{label}</title>
        {ticks.map((t) => (
          <g key={t}>
            <line className="gridline" x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} />
            <text className="axis" x={pad.l - 6} y={y(t) + 4} textAnchor="end">
              {t}
              {unit}
            </text>
          </g>
        ))}
        {points.map((p, i) =>
          i % labelEvery === 0 || i === points.length - 1 ? (
            <text key={p.date} className="axis" x={x(i)} y={H - 6} textAnchor="middle">
              {p.date.slice(5, 10)}
            </text>
          ) : null,
        )}
        {markers.map((m) => {
          const i = points.findIndex((p) => p.date === m.date);
          if (i < 0) return null;
          return (
            <g key={`${m.date}-${m.label}`}>
              <line className="marker" x1={x(i)} x2={x(i)} y1={pad.t} y2={pad.t + ih} />
              <text className="axis" x={x(i) + 4} y={pad.t + 10}>
                {m.label}
              </text>
            </g>
          );
        })}
        <path className="line" d={d} />
        {points.length === 1 && <circle className="dot" cx={x(0)} cy={y(points[0]?.value ?? 0)} r={4} />}
        {h && hover !== null && (
          <g>
            <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + ih} />
            <circle className="dot" cx={x(hover)} cy={y(h.value)} r={4} />
          </g>
        )}
        <rect
          x={pad.l}
          y={pad.t}
          width={iw}
          height={ih}
          fill="var(--chart-hit-area)"
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        />
      </svg>
      {h && hover !== null && (
        <div className="tooltip" style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(h.value) / H) * 100}%` }}>
          <strong>{h.date}</strong>
          <br />
          {h.value}
          {unit} {h.note}
        </div>
      )}
      <details>
        <summary className="small muted">Table view</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col" className="num">
                {label}
              </th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.date}>
                <td>{p.date}</td>
                <td className="num">
                  {p.value}
                  {unit}
                </td>
                <td>{p.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
