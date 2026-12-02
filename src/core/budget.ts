/**
 * Client-side budget for the FlowUs V2 API.
 *
 * Official conventions (reference/conventions, reference/error-codes) state a
 * steady quota of 120 requests per minute. The OpenAPI description of HTTP 429
 * also mentions a shared admission limit of 180 requests per rolling 60 seconds
 * and 4 concurrent requests. This limiter stays inside the stricter published
 * steady quota and the concurrency cap: at most 120 starts per 60 seconds, at
 * least 500ms between starts, and at most 4 in flight.
 *
 * Callers must not retry a 429 immediately. Honor Retry-After, and if it is
 * missing or below one second, use exponential backoff.
 */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const FLOWUS_RATE = {
  perMinute: 120,
  windowMs: 60_000,
  maxConcurrent: 4,
  minGapMs: 500,
  maxAttempts: 4,
} as const;

export interface BudgetOptions {
  limit?: number;
  windowMs?: number;
  maxConcurrent?: number;
  minGapMs?: number;
  clock?: Clock;
}

export class RequestBudget {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxConcurrent: number;
  private readonly minGapMs: number;
  private readonly clock: Clock;
  private stamps: number[] = [];
  private inFlight = 0;
  private lastStart: number | null = null;
  private queue: Array<() => void> = [];

  constructor(options: BudgetOptions = {}) {
    this.limit = options.limit ?? FLOWUS_RATE.perMinute;
    this.windowMs = options.windowMs ?? FLOWUS_RATE.windowMs;
    this.maxConcurrent = options.maxConcurrent ?? FLOWUS_RATE.maxConcurrent;
    this.minGapMs = options.minGapMs ?? FLOWUS_RATE.minGapMs;
    this.clock = options.clock ?? systemClock;
  }

  async acquire(): Promise<void> {
    for (;;) {
      const delay = this.delayMs();
      if (delay === 0 && this.inFlight < this.maxConcurrent) {
        this.inFlight += 1;
        const now = this.clock.now();
        this.stamps.push(now);
        this.lastStart = now;
        return;
      }
      if (this.inFlight >= this.maxConcurrent && delay === 0) {
        await new Promise<void>((resolve) => {
          this.queue.push(resolve);
        });
        continue;
      }
      await this.clock.sleep(delay);
    }
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const next = this.queue.shift();
    if (next) next();
  }

  private delayMs(): number {
    const now = this.clock.now();
    this.stamps = this.stamps.filter((stamp) => now - stamp < this.windowMs);
    let delay = 0;
    if (this.stamps.length >= this.limit && this.stamps.length > 0) {
      delay = Math.max(delay, this.windowMs - (now - this.stamps[0]) + 1);
    }
    if (this.lastStart !== null) {
      delay = Math.max(delay, this.minGapMs - (now - this.lastStart));
    }
    return Math.max(0, delay);
  }
}

/** Seconds from Retry-After, or exponential backoff. Never returns below 1000ms. */
export function retryDelayMs(headers: Record<string, string>, attempt: number, now: number): number {
  const raw = header(headers, "retry-after");
  let ms = Number.NaN;
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) {
      ms = seconds * 1000;
    } else {
      const when = Date.parse(raw);
      if (Number.isFinite(when)) ms = when - now;
    }
  }
  if (!Number.isFinite(ms) || ms < 1000) {
    ms = Math.min(30_000, 2000 * 2 ** Math.max(0, attempt - 1));
  }
  return ms;
}

function header(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}
