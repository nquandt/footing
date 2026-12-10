// Mustache-lite for `explain` templates: `{{matches[0]}}`, `{{ageDays}}`, `{{value}}`.

export function lookup(data: unknown, path: string): unknown {
  let cur: unknown = data;
  for (const part of path.match(/[^.[\]]+/g) ?? []) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function render(template: string, data: unknown): string {
  return template.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, path: string) => {
    const v = lookup(data, path);
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

/** Template variables a string uses (for `footing rules lint`-style checks). */
export function templateVars(template: string): string[] {
  return [...template.matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g)].map((m) => m[1] as string);
}
