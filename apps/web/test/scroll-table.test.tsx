import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { ScrollTable } from "../src/ui/ScrollTable.tsx";

const css = readFileSync(new URL("../src/ui/styles.css", import.meta.url), "utf8");

// The declarations of every top-level CSS rule whose selector list includes `selector` exactly, in source order
// (so the last z-index found is the one that wins).
function rule(selector: string): string {
  const bodies: string[] = [];
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if ((m[1] ?? "").split(",").some((s) => s.trim() === selector)) bodies.push(m[2] ?? "");
  }
  if (bodies.length === 0) throw new Error(`no rule for ${selector}`);
  return bodies.join("\n");
}
const zIndex = (selector: string) => Number([...rule(selector).matchAll(/z-index:\s*(\d+)/g)].at(-1)?.[1]);

describe("ScrollTable", () => {
  const table = (
    <table>
      <thead>
        <tr>
          <th scope="col">Repository</th>
          <th scope="col">Level</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row">checkout-web</th>
          <td>2</td>
        </tr>
      </tbody>
    </table>
  );

  test("wraps a real table in a labelled, focusable scroll box with the sticky classes", () => {
    const html = renderToStaticMarkup(
      <ScrollTable label="Repos" sticky={2}>
        {table}
      </ScrollTable>,
    );
    expect(html).toStartWith('<section class="table-wrap table-scroll sticky-2" aria-label="Repos" tabindex="0">');
    expect(html).toContain('<th scope="col">Repository</th>');
    expect(html).toContain('<th scope="row">checkout-web</th>');
  });

  test("defaults to one sticky column; bare drops the border; 0 sticks only the header", () => {
    expect(renderToStaticMarkup(<ScrollTable label="T">{table}</ScrollTable>)).toContain(
      'class="table-wrap table-scroll sticky-1"',
    );
    expect(
      renderToStaticMarkup(
        <ScrollTable label="T" sticky={0} bare>
          {table}
        </ScrollTable>,
      ),
    ).toContain('class="table-wrap table-scroll bare"');
  });

  test("the box scrolls both ways and stays within the window below the app header", () => {
    const box = rule(".table-scroll");
    expect(box).toContain("overflow: auto");
    expect(box).toMatch(/max-height: calc\(100dvh - 3\.25rem/);
    expect(rule(".shell-header-inner")).toContain("height: 3.25rem");
  });

  test("header sticks on top, lead columns on the left, the corner above both, all opaque", () => {
    expect(rule("thead th")).toContain("position: sticky");
    expect(rule(".table-scroll thead th")).toContain("top: 0");
    const lead = rule(".table-scroll.sticky-1 tr > :first-child");
    expect(lead).toContain("position: sticky");
    expect(lead).toContain("left: 0");
    expect(lead).toContain("background: var(--surface-1)");
    expect(rule(".table-scroll.sticky-2 tr > :nth-child(2)")).toContain("left: var(--sticky-lead)");
    expect(rule(".table-scroll tbody tr:hover > *")).toContain("background: var(--surface-2)");
    const corner = zIndex(".table-scroll.sticky-1 thead tr > :first-child");
    expect(corner).toBeGreaterThan(zIndex(".table-scroll thead th"));
    expect(corner).toBeGreaterThan(zIndex(".table-scroll.sticky-1 tr > :first-child"));
    expect(zIndex(".table-scroll.sticky-2 thead tr > :nth-child(2)")).toBe(corner);
  });
});
