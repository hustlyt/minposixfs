/* random: random numbers that can be repeated. */

let state = 1;

/* Marsaglia's 32-bit xorshift.  The multiplication keeps consecutive seeds from
   giving similar numbers to start with. */
export function seedRandom(seed: number): void {
  state = Math.imul(seed, 0x9e3779b1) || 1;
}

/* Get a random integer less than n. */
export function random(n: number): number {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) % n;
}

export function pick<T>(items: T[]): T {
  return items[random(items.length)];
}
