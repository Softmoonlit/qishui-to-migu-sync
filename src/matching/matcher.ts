import type {
  CanListenItem,
  CatalogMatchResult,
  MiguSearchSong,
  SourceTrack,
} from '../domain/types.js';
import { extractCoreTitle, normalizeArtists, parsePlayNumDesc } from './normalize.js';

export interface CatalogSearchClient {
  searchSong(text: string, page?: number): Promise<MiguSearchSong[]>;
  checkCanListen(contentIds: string): Promise<CanListenItem[]>;
}

const VALID_CONTENT_ID_RE = /^\S{18}$/;
const HARD_FILTER_SONG_NAME_RE = /伴奏|消音|铃声|彩铃|纯音乐版/i;
const DERIVATIVE_ENGLISH_RE = /(?<![a-z])(?:dj|live|remix)(?![a-z])/i;
const DERIVATIVE_CHINESE_RE = /翻唱|版/;

interface IndexedCandidate {
  searchIndex: number;
  song: MiguSearchSong;
  parsedPlayNum: number | null;
}

function buildCoreTitleKey(title: string): string {
  return extractCoreTitle(title).toLowerCase().replace(/\s+/g, '');
}

function isValidContentId(contentId: string): boolean {
  return VALID_CONTENT_ID_RE.test(contentId);
}

function isAccompanimentOrRingtone(songName: string): boolean {
  return HARD_FILTER_SONG_NAME_RE.test(songName);
}

function isDerivativeVersion(songName: string): boolean {
  return DERIVATIVE_ENGLISH_RE.test(songName) || DERIVATIVE_CHINESE_RE.test(songName);
}

function toMatchedResult(coreTitle: string, candidate: IndexedCandidate): CatalogMatchResult {
  return {
    matched: true,
    coreTitle,
    contentId: candidate.song.contentId,
    songName: candidate.song.songName,
    singers: candidate.song.singerList.map((s) => s.name),
    playNumDesc: candidate.song.playNumDesc,
  };
}

function compareByPlayNumThenSearchIndex(a: IndexedCandidate, b: IndexedCandidate): number {
  if (a.parsedPlayNum !== null && b.parsedPlayNum === null) {
    return -1;
  }
  if (a.parsedPlayNum === null && b.parsedPlayNum !== null) {
    return 1;
  }
  if (a.parsedPlayNum !== null && b.parsedPlayNum !== null && a.parsedPlayNum !== b.parsedPlayNum) {
    return b.parsedPlayNum - a.parsedPlayNum;
  }
  return a.searchIndex - b.searchIndex;
}

export class CatalogMatcher {
  private readonly client: CatalogSearchClient;

  constructor(client: CatalogSearchClient) {
    this.client = client;
  }

  async matchTrack(track: SourceTrack): Promise<CatalogMatchResult> {
    const coreTitle = extractCoreTitle(track.title);
    if (coreTitle.length === 0) {
      return { matched: false, coreTitle, reason: 'empty_search' };
    }

    const sourceArtists = normalizeArtists(track.artists);

    // Step 1: single-step search (page = 1, no fallback search)
    const rawCandidates = await this.client.searchSong(coreTitle, 1);
    if (rawCandidates.length === 0) {
      return { matched: false, coreTitle, reason: 'empty_search' };
    }

    // Step 2: Hard filter stage A (invalid contentId & accompaniment/ringtone)
    const stageA: IndexedCandidate[] = [];
    for (let i = 0; i < rawCandidates.length; i += 1) {
      const candidate = rawCandidates[i];
      if (!candidate) {
        continue;
      }
      if (!isValidContentId(candidate.contentId)) {
        continue;
      }
      if (isAccompanimentOrRingtone(candidate.songName)) {
        continue;
      }
      stageA.push({
        searchIndex: i,
        song: candidate,
        parsedPlayNum: parsePlayNumDesc(candidate.playNumDesc),
      });
    }

    if (stageA.length === 0) {
      return { matched: false, coreTitle, reason: 'filtered_accompaniment' };
    }

    // Step 3: Hard filter stage B (batch checkCanListen)
    const uniqueIds: string[] = [];
    const seenIds = new Set<string>();
    for (const item of stageA) {
      if (!seenIds.has(item.song.contentId)) {
        seenIds.add(item.song.contentId);
        uniqueIds.push(item.song.contentId);
      }
    }

    const canListenList = await this.client.checkCanListen(uniqueIds.join(','));
    const canListenMap = new Map<string, CanListenItem>();
    for (const entry of canListenList) {
      canListenMap.set(entry.contentId, entry);
    }

    const stageB = stageA.filter((candidate) => {
      const status = canListenMap.get(candidate.song.contentId);
      if (!status) {
        return false;
      }
      return status.canListen || status.limitLength;
    });

    if (stageB.length === 0) {
      return { matched: false, coreTitle, reason: 'no_copyright' };
    }

    // Step 4: Exact-title candidate pool partition
    const targetKey = buildCoreTitleKey(coreTitle);
    const exactPool = stageB.filter(
      (candidate) => buildCoreTitleKey(candidate.song.songName) === targetKey,
    );

    const [firstStageBSurvivor] = stageB;
    if (exactPool.length === 0 && firstStageBSurvivor) {
      return toMatchedResult(coreTitle, firstStageBSurvivor);
    }

    // Step 5: Three-tier selection inside exactPool
    let pool = exactPool;

    // Tier 1: Artist intersection
    if (sourceArtists.length > 0) {
      const sourceArtistSet = new Set(sourceArtists);
      const artistMatched = pool.filter((candidate) => {
        const candidateArtists = normalizeArtists(candidate.song.singerList.map((s) => s.name));
        return candidateArtists.some((artist) => sourceArtistSet.has(artist));
      });
      if (artistMatched.length > 0) {
        pool = artistMatched;
      }
    }

    // Tier 2: Original version over derivative version
    const originals = pool.filter((candidate) => !isDerivativeVersion(candidate.song.songName));
    if (originals.length > 0 && originals.length < pool.length) {
      pool = originals;
    }

    // Tier 3: Play count descending (non-null > null), tie-break by original searchIndex
    const [best] = [...pool].sort(compareByPlayNumThenSearchIndex);
    if (!best) {
      return { matched: false, coreTitle, reason: 'no_copyright' };
    }
    return toMatchedResult(coreTitle, best);
  }
}
