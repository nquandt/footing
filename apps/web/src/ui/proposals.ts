// PROTOTYPE: pull requests proposed through Footing, kept in this browser until the server tracks them
// (docs/specs/improve-flow.md#propose-and-apply). Shared by Home, the repo page and the draft view.

export interface ProposalRecord {
  repoId: string;
  repoName: string;
  topic: string;
  title: string;
  state: "pr_open" | "draft_saved";
  prNumber: number;
  at: string;
}

const KEY = "footing.prototype.proposals";

export function loadProposals(): ProposalRecord[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as ProposalRecord[];
  } catch {
    return [];
  }
}

export function saveProposal(p: ProposalRecord): void {
  const rest = loadProposals().filter((x) => !(x.repoId === p.repoId && x.topic === p.topic));
  localStorage.setItem(KEY, JSON.stringify([p, ...rest].slice(0, 20)));
}

export function clearProposal(repoId: string, topic: string): void {
  localStorage.setItem(KEY, JSON.stringify(loadProposals().filter((x) => !(x.repoId === repoId && x.topic === topic))));
}
