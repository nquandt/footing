import type { FactConfidence } from "@footing/domain";

export interface TreeEntry {
  /** Repo-relative, forward slashes, no leading slash. */
  path: string;
  type: "blob" | "tree";
  size?: number;
  sha?: string;
  /** Git's mode (`100644`, `100755`, `120000` symlink, `040000` tree) when the source gives it. */
  mode?: string;
}

/** docs/specs/facts.md#producers */
export interface FileSource {
  tree(): Promise<TreeEntry[]>;
  read(path: string): Promise<Uint8Array | null>;
}

/** What a producer returns; the collector stamps `source` and `observedAt`. */
export interface FactInput {
  key: string;
  value: unknown;
  confidence?: FactConfidence;
  observedAt?: string;
}

export interface FactReader {
  get(key: string): FactInput | undefined;
  has(key: string): boolean;
}

export interface Analyzer {
  id: string;
  version: string;
  produces: string[];
  /** Ordering between analyzers. */
  needs?: string[];
  /** Which files to fetch (keeps API reads small). */
  wantsPaths?(tree: TreeEntry[]): string[];
  run(input: { files: FileSource; facts: FactReader }): Promise<FactInput[]>;
}
