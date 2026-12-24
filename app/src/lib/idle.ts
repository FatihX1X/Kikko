/** An unlocked vault locks itself after this long without a click, key press or scroll. */
export const IDLE_LOCK_MS = 15 * 60_000;

const ACTIVITY = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

/**
 * Calls `onIdle` once nobody has used the page for `after` ms, and keeps
 * asking every few seconds until the returned stop function is called.
 * It compares clock times, so a laptop that slept locks as it wakes.
 */
export function watchIdle(onIdle: () => void, after = IDLE_LOCK_MS, target: Window = window): () => void {
  let last = Date.now();
  const check = () => {
    if (Date.now() - last >= after) onIdle();
  };
  const active = () => {
    // The first click after a long absence must not count as activity.
    check();
    last = Date.now();
  };
  const opts = { capture: true, passive: true } as const;
  for (const e of ACTIVITY) target.addEventListener(e, active, opts);
  target.document.addEventListener("visibilitychange", check);
  const timer = target.setInterval(check, 10_000);
  return () => {
    for (const e of ACTIVITY) target.removeEventListener(e, active, opts);
    target.document.removeEventListener("visibilitychange", check);
    target.clearInterval(timer);
  };
}
