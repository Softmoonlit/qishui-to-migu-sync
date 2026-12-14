import crypto from 'node:crypto';
import type { SourceTrack } from '../domain/types.js';

export function computeBatchHash(dedupedTracks: readonly SourceTrack[]): string {
  const canonicalEntries = dedupedTracks
    .map((track) => {
      const title = track.title.trim();
      const artists = track.artists.map((artist) => artist.trim()).join('\u0001');
      return `${title}\u0000${artists}`;
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return crypto
    .createHash('sha256')
    .update(canonicalEntries.join('\u0002'), 'utf8')
    .digest('hex');
}
