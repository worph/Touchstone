import { describe, expect, it } from 'vitest';

import { wishBucket, wishStatus, type TaskMemory, type TaskOutcome } from './workshop.js';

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

describe('wishBucket', () => {
  const base = { offered: false, delisted: false, sha256: 'x' };
  const now = new Date('2026-12-17T00:00:00.000Z');

  it('never tried is waiting; a live proposal is in progress', () => {
    expect(wishBucket(base, false, now)).toBe('waiting');
    expect(wishBucket({ ...base, memory: mem('cannot') }, true, now)).toBe('in_progress');
  });

  it('delivered is done once offered, a PR not yet in the store is in progress', () => {
    expect(wishBucket({ ...base, offered: true, memory: mem('pushed') }, false, now)).toBe('done');
    expect(wishBucket({ ...base, offered: true, memory: mem('pr_opened') }, false, now)).toBe('done');
    expect(wishBucket({ ...base, memory: mem('pushed') }, false, now)).toBe('done');
    expect(wishBucket({ ...base, memory: mem('pr_opened') }, false, now)).toBe('in_progress');
  });

  it('in a store without the workshop, or delisted, is skipped', () => {
    expect(wishBucket({ ...base, offered: true }, false, now)).toBe('skipped');
    expect(wishBucket({ ...base, delisted: true, memory: mem('pushed') }, false, now)).toBe('skipped');
  });

  it('an attempt that waits for its input is blocked, until retry_after passes', () => {
    expect(wishBucket({ ...base, memory: mem('cannot') }, false, now)).toBe('blocked');
    expect(wishBucket({ ...base, memory: { ...mem('no_submission'), retry_after: '2026-12-20T00:00:00.000Z' } }, false, now)).toBe('blocked');
    expect(wishBucket({ ...base, memory: { ...mem('no_submission'), retry_after: '2026-12-10T00:00:00.000Z' } }, false, now)).toBe('waiting');
  });

  it('a wish edited since its attempt is waiting again', () => {
    expect(wishBucket({ ...base, sha256: 'y', memory: mem('cannot') }, false, now)).toBe('waiting');
  });

  it('an unusable file is blocked whatever else is true', () => {
    expect(wishBucket({ ...base, problem: 'no image', offered: true }, true, now)).toBe('blocked');
  });
});
