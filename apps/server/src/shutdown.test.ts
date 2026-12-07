import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createShutdownHandler } from './shutdown.js';

const TIMEOUT_MS = 10_000;

function setup(close: () => Promise<void>) {
  const exit = vi.fn<(code: number) => void>();
  const logger = { log: vi.fn(), error: vi.fn() };
  const closeSpy = vi.fn(close);
  const shutdown = createShutdownHandler({ timeoutMs: TIMEOUT_MS, close: closeSpy, exit, logger });
  return { shutdown, exit, close: closeSpy, logger };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createShutdownHandler', () => {
  it('closes the app and exits 0 when close succeeds', async () => {
    const { shutdown, exit, close } = setup(() => Promise.resolve());

    await shutdown('SIGTERM');

    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('clears the deadline after a clean close, so it never fires later', async () => {
    const { shutdown, exit } = setup(() => Promise.resolve());

    await shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 2);

    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('exits 1 when close fails', async () => {
    const { shutdown, exit } = setup(() => Promise.reject(new Error('pool end failed')));

    await shutdown('SIGTERM');

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('forces exit 1 when close hangs past the timeout', async () => {
    const { shutdown, exit } = setup(() => new Promise<void>(() => undefined));

    void shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('ignores a second signal while shutting down', async () => {
    let finish: () => void = () => undefined;
    const { shutdown, exit, close } = setup(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );

    const first = shutdown('SIGTERM');
    await shutdown('SIGINT');
    finish();
    await first;

    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});
