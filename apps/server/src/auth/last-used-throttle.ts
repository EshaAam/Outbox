import type { Clock } from '../clock.js';

/**
 * Decides whether this process should record a key's use now: at most once per
 * interval per key, so authentication adds no database write to most requests.
 * Memory grows with the number of distinct keys seen, which is small.
 */
export class LastUsedThrottle {
  private readonly lastTouched = new Map<string, number>();

  constructor(
    private readonly clock: Clock,
    private readonly intervalMs = 60_000,
  ) {}

  shouldTouch(apiKeyId: string): boolean {
    const now = this.clock.now().getTime();
    const previous = this.lastTouched.get(apiKeyId);
    if (previous !== undefined && now - previous < this.intervalMs) return false;
    this.lastTouched.set(apiKeyId, now);
    return true;
  }
}
