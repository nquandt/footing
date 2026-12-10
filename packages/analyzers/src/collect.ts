import type { Fact } from "@footing/domain";
import type {
  Analyzer,
  Clock,
  ContentReader,
  FactInput,
  FactReader,
  FileSource,
  RepoRef,
  TreeEntry,
} from "@footing/ports";
import { isBudgetExhausted } from "@footing/ports";
import { validateFactValue } from "./catalog.ts";

/** Wraps a FileSource so the tree is fetched once and file reads are cached per snapshot. */
export function cachedFileSource(inner: FileSource): FileSource {
  let tree: Promise<TreeEntry[]> | undefined;
  const reads = new Map<string, Promise<Uint8Array | null>>();
  return {
    tree: () => {
      tree ??= inner.tree();
      return tree;
    },
    read: (path) => {
      let r = reads.get(path);
      if (!r) {
        r = inner.read(path);
        reads.set(path, r);
      }
      return r;
    },
  };
}

export function stampFacts(inputs: FactInput[], source: string, observedAt: string): Fact[] {
  return inputs.map((f) => {
    const fact: Fact = { key: f.key, value: f.value, source, observedAt: f.observedAt ?? observedAt };
    if (f.confidence) fact.confidence = f.confidence;
    return fact;
  });
}

/** Orders analyzers so producers of a fact run before analyzers that `need` it. */
export function orderAnalyzers(analyzers: Analyzer[]): Analyzer[] {
  const producers = new Map<string, Analyzer>();
  for (const a of analyzers) for (const k of a.produces) producers.set(k, a);
  const out: Analyzer[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (a: Analyzer) => {
    const s = state.get(a.id);
    if (s === "done") return;
    if (s === "visiting") throw new Error(`analyzer cycle at ${a.id}`);
    state.set(a.id, "visiting");
    for (const k of a.needs ?? []) {
      const p = producers.get(k);
      if (p && p !== a) visit(p);
    }
    state.set(a.id, "done");
    out.push(a);
  };
  for (const a of analyzers) visit(a);
  return out;
}

export interface CollectInput {
  /** null when the connection lacks `content.read`: analyzer facts are then `unavailable`. */
  files: FileSource | null;
  analyzers: Analyzer[];
  /** Facts already collected (e.g. connector platform facts), stamped. */
  baseFacts: Fact[];
  clock: Clock;
}

export interface CollectOutput {
  facts: Fact[];
  collectorVersions: Record<string, string>;
  problems: string[];
}

/** Runs analyzers in dependency order over one FileSource and validates every fact against the catalog. */
export async function runAnalyzers(input: CollectInput): Promise<CollectOutput> {
  const observedAt = input.clock.now().toISOString();
  const facts = new Map<string, Fact>(input.baseFacts.map((f) => [f.key, f]));
  const collectorVersions: Record<string, string> = {};
  const problems: string[] = [];
  const reader: FactReader = { get: (k) => facts.get(k), has: (k) => facts.has(k) };
  const files = input.files ? cachedFileSource(input.files) : null;

  for (const a of orderAnalyzers(input.analyzers)) {
    const source = `analyzer:${a.id}@${a.version}`;
    collectorVersions[`analyzer:${a.id}`] = a.version;
    let produced: FactInput[];
    if (!files) {
      produced = a.produces.map((key) => ({ key, value: null, confidence: "unavailable" as const }));
    } else {
      try {
        produced = await a.run({ files, facts: reader });
      } catch (err) {
        // A spent request budget defers the whole job (ADR-0019 decision 4); it is not a fact problem.
        if (isBudgetExhausted(err)) throw err;
        // No silent partial results: the analyzer's keys become `unavailable` and the problem is reported.
        problems.push(`${source}: ${err instanceof Error ? err.message : String(err)}`);
        produced = a.produces.map((key) => ({ key, value: null, confidence: "unavailable" as const }));
      }
    }
    for (const f of stampFacts(produced, source, observedAt)) {
      const problem = validateFactValue(f.key, f.value, f.confidence);
      if (problem) {
        problems.push(`${source}: ${problem}`);
        continue;
      }
      facts.set(f.key, f);
    }
  }
  return { facts: [...facts.values()], collectorVersions, problems };
}

/** FileSource over a connector's `content.read` for one repo at one ref. */
export function contentFileSource(reader: ContentReader, repo: RepoRef, ref: string): FileSource {
  return {
    tree: () => reader.tree(repo, ref),
    read: (path) => reader.read(repo, ref, path),
  };
}
