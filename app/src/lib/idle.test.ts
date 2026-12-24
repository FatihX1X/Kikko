import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchIdle } from "./idle";

/** Just enough of a window: events, a document and timers. */
function fakeWindow() {
  const win = new EventTarget() as unknown as Window & EventTarget;
  Object.assign(win, { document: new EventTarget(), setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval });
  return win;
}

describe("watchIdle", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("fires only after the page was left alone", () => {
    const win = fakeWindow();
    const onIdle = vi.fn();
    const stop = watchIdle(onIdle, 60_000, win);
    vi.advanceTimersByTime(50_000);
    win.dispatchEvent(new Event("keydown"));
    vi.advanceTimersByTime(50_000);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_000);
    expect(onIdle).toHaveBeenCalled();
    stop();
    onIdle.mockClear();
    vi.advanceTimersByTime(600_000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("does not let the first click after sleep keep the vault open", () => {
    const win = fakeWindow();
    const onIdle = vi.fn();
    const stop = watchIdle(onIdle, 60_000, win);
    vi.setSystemTime(Date.now() + 3_600_000); // asleep: no timer ran
    win.dispatchEvent(new Event("pointerdown"));
    expect(onIdle).toHaveBeenCalledOnce();
    stop();
  });
});
