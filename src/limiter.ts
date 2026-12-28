/** Fixed-window limiter in memory, for a single Node process. On Workers the platform's limiter is used instead. */
export function memoryLimiter(max: number, windowMs: number) {
  let windowStart = 0;
  let counts = new Map<string, number>();
  return async (caller: string) => {
    const now = Date.now();
    if (now - windowStart >= windowMs) { windowStart = now; counts = new Map(); }
    const n = (counts.get(caller) ?? 0) + 1;
    counts.set(caller, n);
    return n <= max;
  };
}
