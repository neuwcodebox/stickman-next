import { randomInt } from "node:crypto";

export function presenceDelayMs(draw: (ceiling: number) => number = randomInt) {
  return (60 + draw(3600)) * 1000;
}

// BotStatus picked from twice the number of stored entries; the second half clears it.
export function selectPresence(
  entries: readonly string[],
  draw: (ceiling: number) => number = randomInt,
) {
  return entries.length ? entries[draw(entries.length * 2)] : undefined;
}
