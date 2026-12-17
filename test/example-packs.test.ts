import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { filesAnalyzer } from "@footing/analyzers";
import type { Fact } from "@footing/domain";
import { memoryFileSource } from "@footing/ports/testing";
import {
  evaluatePack,
  loadRulePackDir,
  packCapturePatterns,
  packContentProbes,
  packPathPatterns,
  probeKey,
} from "@footing/rules";

// The example team pack (docs/guides/team-rule-packs.md) loads with this engine and gives the results its guide
// promises, through the real `files` analyzer. A change that breaks the example breaks this test.

const DIR = fileURLToPath(new URL("../examples/rulepacks/agent-ready-team", import.meta.url));
const pack = await loadRulePackDir(DIR);
const now = new Date("2026-12-17T10:00:00.000Z");
const long = (title: string) => `# ${title}\n\n${"This line is real content about the project. ".repeat(6)}\n`;

async function assess(files: Record<string, string>) {
  const analyzer = filesAnalyzer({
    patterns: packPathPatterns(pack),
    probes: packContentProbes(pack).map((p) => ({ key: probeKey(p), ...p })),
    captures: packCapturePatterns(pack),
  });
  const reader = { get: () => undefined, has: () => false };
  const raw = await analyzer.run({ files: memoryFileSource(files), facts: reader });
  const facts: Fact[] = raw.map((f) => ({ ...f, source: "analyzer:files@test", observedAt: now.toISOString() }));
  const r = evaluatePack(pack, facts, { now });
  return { level: r.level, status: Object.fromEntries(r.results.map((x) => [x.checkId, x.status])) };
}

const READY = {
  "README.md": long("Orders service"),
  "AGENTS.md": long("AGENTS.md"),
  "ARCHITECTURE.md": long("Architecture"),
  ".github/SECURITY.md":
    "# Security\n\nReport a vulnerability privately: https://github.com/o/r/security/advisories/new\n",
};

describe("example team pack: agent-ready-team", () => {
  test("loads with this engine: id, levels, topics", () => {
    expect(pack.manifest.metadata.id).toBe("agent-ready-team");
    expect(pack.manifest.levels.map((l) => l.name)).toEqual(["Briefed", "Guarded"]);
    expect(Object.keys(pack.topics).sort()).toEqual(["context-files", "personal-agent-files", "security-policy"]);
  });

  test("a ready repository reaches level 2", async () => {
    const r = await assess(READY);
    expect(r.level).toBe(2);
    expect(r.status).toMatchObject({
      "team.readme": "pass",
      "team.agents": "pass",
      "team.architecture": "pass",
      "team.no-placeholders": "pass",
      "team.security-policy": "pass",
      "team.security-private-channel": "pass",
      "team.no-personal-agent-files": "pass",
    });
  });

  test("a stub AGENTS.md holds level 0; placeholder text informs only", async () => {
    const r = await assess({ ...READY, "AGENTS.md": "# AGENTS.md\n\nTODO\n" });
    expect(r.level).toBe(0);
    expect(r.status["team.agents"]).toBe("fail");
    expect(r.status["team.no-placeholders"]).toBe("fail");
  });

  test("a committed personal settings file and a public-issue policy hold level 1", async () => {
    const r = await assess({
      ...READY,
      ".github/SECURITY.md": "# Security\n\nOpen an issue.\n",
      ".claude/settings.local.json": "{}",
    });
    expect(r.level).toBe(1);
    expect(r.status["team.security-private-channel"]).toBe("fail");
    expect(r.status["team.no-personal-agent-files"]).toBe("fail");
  });
});
