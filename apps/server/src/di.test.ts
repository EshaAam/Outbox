import { readFileSync } from 'node:fs';

import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

@Injectable()
class Dependency {
  readonly value = 42;
}

// No @Inject(): Nest must read the constructor's parameter types from the
// design:paramtypes metadata that the compiler emits.
@Injectable()
class Consumer {
  constructor(readonly dependency: Dependency) {}
}

@Module({ providers: [Dependency, Consumer] })
class DiProbeModule {}

describe('dependency injection by class type', () => {
  it('works under the test toolchain', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [DiProbeModule] }).compile();

    expect(moduleRef.get(Consumer).dependency.value).toBe(42);
  });

  // Vitest's compiler (Vite 8) emits decorator metadata even when
  // emitDecoratorMetadata is off, so the test above can't notice if the flag is
  // removed. The production build is tsc, which obeys the flag: without it, every
  // class-typed dependency would be injected as undefined at runtime while all
  // tests stayed green. This check closes that gap (found and verified in M0.5).
  it('keeps the decorator flags that the tsc production build needs', () => {
    const raw = readFileSync(new URL('../tsconfig.json', import.meta.url), 'utf8');
    const tsconfig = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as {
      compilerOptions?: Record<string, unknown>;
    };

    expect(tsconfig.compilerOptions).toMatchObject({
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    });
  });
});
