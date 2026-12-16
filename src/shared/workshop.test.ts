import { describe, expect, it } from 'vitest';

import { wishStatus, type TaskMemory, type TaskOutcome } from './workshop.js';

const mem = (outcome: TaskOutcome): TaskMemory =>
  ({ input_sha: 'x', attempts: 1, last_attempt_at: '2026-12-16T00:00:00.000Z', outcome }) as TaskMemory;

describe('wishStatus', () => {
  it('calls a wish the workshop delivered "added by the workshop", not a duplicate', () => {
    expect(wishStatus({ offered: true, delisted: false, memory: mem('pushed') })).toBe('added by the workshop');
    expect(wishStatus({ offered: true, delisted: false, memory: mem('pr_opened') })).toBe('added by the workshop');
  });

  it('keeps "already in a store" for an app the workshop never delivered', () => {
    expect(wishStatus({ offered: true, delisted: false })).toBe('already in a store');
    expect(wishStatus({ offered: true, delisted: false, memory: mem('cannot') })).toBe('already in a store');
  });

  it('a delivered wish that is no longer offered falls back to the other states', () => {
    expect(wishStatus({ offered: false, delisted: true, memory: mem('pushed') })).toBe('delisted from a store');
    expect(wishStatus({ offered: false, delisted: false, memory: mem('pr_opened') })).toBe('pr opened');
    expect(wishStatus({ offered: false, delisted: false })).toBe('not tried');
  });

  it('an unusable file says so first', () => {
    expect(wishStatus({ problem: 'no image', offered: true, delisted: false, memory: mem('pushed') })).toBe('unusable');
  });
});
