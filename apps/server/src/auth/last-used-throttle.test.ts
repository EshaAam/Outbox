import { describe, expect, it } from 'vitest';

import type { Clock } from '../clock.js';
import { LastUsedThrottle } from './last-used-throttle.js';

function fakeClock(start = 0): Clock & { advance(ms: number): void } {
  let now = start;
  return {
    now: () => new Date(now),
    advance: (ms) => {
      now += ms;
    },
  };
}

describe('LastUsedThrottle', () => {
  it('allows the first use of a key, then nothing until the interval has passed', () => {
    const clock = fakeClock();
    const throttle = new LastUsedThrottle(clock, 60_000);

    expect(throttle.shouldTouch('key-1')).toBe(true);
    clock.advance(59_999);
    expect(throttle.shouldTouch('key-1')).toBe(false);
    clock.advance(1);
    expect(throttle.shouldTouch('key-1')).toBe(true);
  });

  it('tracks each key separately', () => {
    const throttle = new LastUsedThrottle(fakeClock(), 60_000);

    expect(throttle.shouldTouch('key-1')).toBe(true);
    expect(throttle.shouldTouch('key-2')).toBe(true);
    expect(throttle.shouldTouch('key-1')).toBe(false);
  });
});
