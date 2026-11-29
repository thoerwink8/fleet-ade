import { minuteTick, secondTick, type ClockStore } from "@t3tools/client-runtime/clock";

/**
 * Ref callback that writes `format(Date.now())` into a node and, while `live`,
 * rewrites it on the shared clock tick (per second unless a slower clock is given).
 * Running timers update through the DOM so a ticking label never re-renders the
 * timeline or composer around it.
 */
export function tickTextContent(
  format: (nowMs: number) => string,
  live: boolean,
  clock: ClockStore<unknown> = secondTick,
) {
  return (node: HTMLElement | null) => {
    if (!node) return;
    const write = () => {
      const text = format(Date.now());
      if (node.textContent !== text) node.textContent = text;
    };
    write();
    return live ? clock.subscribe(write) : undefined;
  };
}

/** Same as `tickTextContent`, repainting once a minute: for labels that must not tick per second. */
export function tickMinuteTextContent(format: (nowMs: number) => string, live: boolean) {
  return tickTextContent(format, live, minuteTick);
}
