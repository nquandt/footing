import { useNavigate } from "@tanstack/react-router";
import { useId, useMemo, useState } from "react";
import { usePackInfo, useRepos, useTeams } from "../api/client.ts";
import { type SearchHit, searchHits } from "./siteSearch.ts";

const KIND_LABEL: Record<SearchHit["kind"], string> = { repo: "Repo", team: "Team", practice: "Practice" };

/** The header search box (a combobox): type, then pick a repository, a team or a practice. */
export function SiteSearch() {
  const repos = useRepos();
  const teams = useTeams();
  const { topics } = usePackInfo();
  const navigate = useNavigate();
  const listId = useId();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const hits = useMemo(
    () =>
      searchHits(q, {
        repos: repos.data ?? [],
        teams: teams.data?.items ?? [],
        topics: [...topics.values()],
      }),
    [q, repos.data, teams.data, topics],
  );
  const shown = open && q.trim() !== "";

  function go(hit: SearchHit | undefined) {
    if (!hit) return;
    setQ("");
    setOpen(false);
    if (hit.kind === "repo") navigate({ to: "/repos/$repoId", params: { repoId: hit.id } });
    else if (hit.kind === "team") navigate({ to: "/teams/$teamId", params: { teamId: hit.id } });
    else navigate({ to: "/improve", search: { topic: hit.id } });
  }

  return (
    <div className="site-search">
      <label>
        <span className="sr-only">Search</span>
        <input
          type="search"
          role="combobox"
          aria-expanded={shown}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown && hits[active] ? `${listId}-${active}` : undefined}
          placeholder="Search repo, team or practice"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setOpen(true);
              setActive((a) => Math.min(a + 1, Math.max(hits.length - 1, 0)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              go(hits[active]);
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          }}
        />
      </label>
      {shown && (
        <div id={listId} role="listbox" aria-label="Search results" className="site-search-results">
          {hits.length === 0 ? (
            <div className="muted small site-search-empty">Nothing matches “{q.trim()}”.</div>
          ) : (
            hits.map((h, i) => (
              <div
                key={`${h.kind}:${h.id}`}
                id={`${listId}-${i}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === active}
                // Keep the focus in the box, so the blur does not close the list before the click.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => go(h)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") go(h);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="site-search-kind">{KIND_LABEL[h.kind]}</span>
                <span className="site-search-label">{h.label}</span>
                <span className="small muted">{h.detail}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
