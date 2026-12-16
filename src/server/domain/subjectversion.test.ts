import { describe, expect, it } from 'vitest';

import { appVersion, composeHalf, isLegacyVersion, sameVersion } from './subjectversion.js';

describe('the app version marker', () => {
  it('is the compose sha plus a seed digest, whatever order the tree listed the seed in', () => {
    const a = appVersion('c1', [{ path: 'seed/a', sha: '1' }, { path: 'seed/b', sha: '2' }]);
    const b = appVersion('c1', [{ path: 'seed/b', sha: '2' }, { path: 'seed/a', sha: '1' }]);
    expect(a).toBe(b);
    expect(composeHalf(a)).toBe('c1');
    expect(isLegacyVersion(a)).toBe(false);
  });

  it('tells no seed apart from some seed', () => {
    expect(appVersion('c1', [])).not.toBe(appVersion('c1', [{ path: 'seed/a', sha: '1' }]));
  });

  it('compares a bare compose sha against the compose half only', () => {
    const now = appVersion('c1', [{ path: 'seed/a', sha: '1' }]);
    expect(sameVersion('c1', now)).toBe(true);
    expect(sameVersion('c0', now)).toBe(false);
  });

  it('compares two full markers exactly', () => {
    const then = appVersion('c1', [{ path: 'seed/a', sha: '1' }]);
    expect(sameVersion(then, then)).toBe(true);
    expect(sameVersion(then, appVersion('c1', [{ path: 'seed/a', sha: '2' }]))).toBe(false);
  });
});
