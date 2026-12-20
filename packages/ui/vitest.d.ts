import 'vitest';

interface AxeMatchers<R = unknown> {
  toHaveNoViolations(): R;
}

// Vitest 5 declares `Assertion<R, T>`: R is what a matcher returns (void, or
// Promise<void> after `.resolves` / `.rejects`) and T is the received value.
// A merged declaration must repeat the same type parameters.
declare module 'vitest' {
  interface Assertion<R extends void | Promise<void> = void, T = unknown> extends AxeMatchers<R> {}
  interface AsymmetricMatchersContaining extends AxeMatchers {}
}
