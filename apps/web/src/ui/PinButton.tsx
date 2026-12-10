import { useMe, usePinToggle } from "../api/client.ts";

// A star that pins a repo to the person's home page. A toggle button, so screen readers hear its state.

export function PinButton({ repoId, name }: { repoId: string; name: string }) {
  const me = useMe();
  const toggle = usePinToggle();
  const pinned = me.data?.pins.includes(repoId) ?? false;
  return (
    <button
      type="button"
      className={`pin${pinned ? " pinned" : ""}`}
      aria-pressed={pinned}
      aria-label={pinned ? `Unpin ${name}` : `Pin ${name}`}
      title={pinned ? "Pinned to your home page" : "Pin to your home page"}
      disabled={!me.data}
      onClick={() => toggle.mutate({ repoId, pinned: !pinned })}
    >
      {pinned ? "★" : "☆"}
    </button>
  );
}
