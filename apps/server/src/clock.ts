import { Global, Module } from '@nestjs/common';

/**
 * Wall-clock time for in-process decisions (throttles, timers). Injected so
 * tests control it; business logic never calls Date.now() directly. Lease,
 * schedule and expiry decisions don't use this at all: they use Postgres now()
 * (invariant 6).
 */
export interface Clock {
  now(): Date;
}

export const CLOCK = Symbol('CLOCK');

export const systemClock: Clock = { now: () => new Date() };

@Global()
@Module({
  providers: [{ provide: CLOCK, useValue: systemClock }],
  exports: [CLOCK],
})
export class ClockModule {}
