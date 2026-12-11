import type { ReactNode } from "react";

// A table that can be long or wide scrolls inside its own box (max height relative to the viewport, overflow in
// both directions), so its header row stays on top and its lead columns stay on the left while the cells scroll.
// The box sits below the app's sticky header, so nothing overlaps it. The table inside stays a real <table> with
// <th scope>; the box is a focusable, labelled region so keyboard users can scroll it with the arrow keys.
//
// `sticky` is how many leading columns stay put (0, 1 or 2). With 2, the first column is a narrow fixed-width
// one (the pin star on Repos) and the second (the name) sticks right after it.

export function ScrollTable({
  label,
  sticky = 1,
  bare = false,
  children,
}: {
  label: string;
  sticky?: 0 | 1 | 2;
  bare?: boolean;
  children: ReactNode;
}) {
  const cls = ["table-wrap", "table-scroll", sticky > 0 && `sticky-${sticky}`, bare && "bare"].filter(Boolean);
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box must be focusable to scroll by keyboard.
    <section className={cls.join(" ")} aria-label={label} tabIndex={0}>
      {children}
    </section>
  );
}
