import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SourceTrack } from '../../src/domain/types.js';
import { computeBatchHash } from '../../src/sync/hash.js';

describe('computeBatchHash', () => {
  it('computes deterministic SHA-256 hex digest matching the spec canonical format', () => {
    const tracks: SourceTrack[] = [
      { title: '稻香', artists: ['周杰伦'] },
      { title: '春庭雪', artists: ['等什么君', '伴唱'] },
    ];

    const expectedEntries = [
      `春庭雪\u0000等什么君\u0001伴唱`,
      `稻香\u0000周杰伦`,
    ];
    const expectedHash = crypto
      .createHash('sha256')
      .update(expectedEntries.join('\u0002'), 'utf8')
      .digest('hex');

    const actual = computeBatchHash(tracks);
    expect(actual).toMatch(/^[0-9a-f]{64}$/);
    expect(actual).toBe(expectedHash);
  });

  it('produces identical hash for snapshots with identical tracks in different order', () => {
    const snapshotA: SourceTrack[] = [
      { title: '稻香', artists: ['周杰伦'] },
      { title: '春庭雪', artists: ['等什么君'] },
      { title: 'Anaconda', artists: ['Nicki Minaj'] },
    ];
    const snapshotB: SourceTrack[] = [
      { title: 'Anaconda', artists: ['Nicki Minaj'] },
      { title: '稻香', artists: ['周杰伦'] },
      { title: '春庭雪', artists: ['等什么君'] },
    ];

    expect(computeBatchHash(snapshotA)).toBe(computeBatchHash(snapshotB));
  });

  it('trims title and artist whitespace when computing canonical hash', () => {
    const clean: SourceTrack[] = [{ title: '晴天', artists: ['周杰伦', '合唱'] }];
    const padded: SourceTrack[] = [{ title: '  晴天  ', artists: [' 周杰伦 ', '  合唱'] }];

    expect(computeBatchHash(padded)).toBe(computeBatchHash(clean));
  });

  it('produces distinct hashes when track content differs or separator boundaries differ', () => {
    const a = computeBatchHash([{ title: 'AB', artists: ['C'] }]);
    const b = computeBatchHash([{ title: 'A', artists: ['BC'] }]);
    const c = computeBatchHash([{ title: 'AB', artists: ['C', 'D'] }]);

    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(b).not.toBe(c);
  });
});
