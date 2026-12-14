/**
 * The order in which the cards leave a pack in each two-player draft, as `SequenceDraft` in forge-agent-bridge has
 * it. `A` is the seat the pack starts with and `B` the other. A lower-case letter is a card that seat burns.
 */
const STEPS: Record<string, string> = {
  Glimpse: "AaaBbbAaaBbbA",
  "1-2-1": "ABBA",
  Pancake: "ABBbbAA",
};

/** The steps of the two-player draft a lobby's event is, from how the host describes its product, or undefined for any other event. */
export function stepsOf(product: unknown): string | undefined {
  const name = /^Two-player draft, ([^:]+):/.exec(String(product ?? ""))?.[1];
  return name !== undefined && Object.hasOwn(STEPS, name) ? STEPS[name] : undefined;
}

/** Whether the card picked at `pickNumber` of a pack, counted from 1, goes to nobody. */
export function burns(steps: string | undefined, pickNumber: unknown): boolean {
  return /[a-z]/.test(steps?.[Number(pickNumber) - 1] ?? "");
}

/** How many cards the same seat burns straight after the pick at `pickNumber`, from the same pack. */
export function burnsAfter(steps: string | undefined, pickNumber: unknown): number {
  const at = Number(pickNumber) - 1;
  const step = steps?.[at];
  if (steps === undefined || step === undefined) return 0;
  let count = 0;
  while (steps[at + 1 + count] === step.toLowerCase()) count++;
  return count;
}

/** What becomes of the card picked at `pickNumber`, and whose the next one is. Undefined outside a two-player draft. */
export function thisPick(steps: string | undefined, pickNumber: unknown): string | undefined {
  const at = Number(pickNumber) - 1;
  const step = steps?.[at];
  if (steps === undefined || step === undefined) return undefined;
  const burn = burns(steps, pickNumber);
  const what = burn ? "BURN: the card you pick goes to nobody and is not in your pool." : "KEEP: the card you pick goes to your pool.";
  const next = steps[at + 1];
  if (next === undefined) return `${what} It is the last pick from this pack.`;
  if (next.toUpperCase() !== step.toUpperCase()) return `${what} Then the pack goes to the other seat.`;
  const more = burnsAfter(steps, pickNumber);
  if (more === 0) return `${what} Your next pick, from the same pack, is a keep.`;
  return `${what} ${more === 1 ? "Your next pick, from the same pack, is a burn" : `Your next ${more} picks, from the same pack, are burns`}: name ${more === 1 ? "it" : "them"} in \`burn\` with this pick.`;
}
