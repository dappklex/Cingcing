// Fixture input and wake epochs are distinct, including at Worker replacement.
export const fixtureWakeIndex = 7;
export function createFixtureIngressCursor(gate, allocatedAt) {
  let last = allocatedAt;
  return () => {
    const next = Atomics.load(gate, 0);
    if (next === last) return null;
    last = next;
    return next;
  };
}

export function wakeFixtureWorker(gate) {
  Atomics.add(gate, fixtureWakeIndex, 1);
  Atomics.notify(gate, fixtureWakeIndex);
}
