export type SleepFn = (ms: number) => Promise<void>;

export type MiguAuthStatus = 'ok' | 'expired';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFormat = 'json' | 'pretty';

export interface StoredCredentials {
  migu: {
    pacmtoken: string;
    updatedAt: string;
  };
}

export interface SavedCredentialResult {
  pacmtoken: string;
  updatedAt: string;
  mtimeMs: number;
}

export interface HealthSnapshot {
  status: 'ok' | 'degraded';
  miguAuth: MiguAuthStatus;
  tokenUpdatedAt: string | null;
  lastSyncAt: string | null;
}

export interface SourceTrack {
  title: string;
  artists: string[];
}

export interface MiguSearchSinger {
  name: string;
}

export interface MiguSearchSong {
  contentId: string;
  songName: string;
  singerList: MiguSearchSinger[];
  playNumDesc?: string;
  showTags?: string[];
}

export interface CanListenItem {
  contentId: string;
  canListen: boolean;
  limitLength: boolean;
}

export type UnmatchedReason = 'empty_search' | 'filtered_accompaniment' | 'no_copyright';

export type CatalogMatchResult =
  | {
      matched: true;
      coreTitle: string;
      contentId: string;
      songName: string;
      singers: string[];
      playNumDesc?: string;
    }
  | {
      matched: false;
      coreTitle: string;
      reason: UnmatchedReason;
    };

export interface SyncBatch {
  batchId: string;
  tracks: SourceTrack[];
}

export interface BatchCompletionSummary {
  batchId: string;
  totalTracks: number;
  matchedCount: number;
  unmatchedCount: number;
  uniqueContentIds: number;
  addedCount: number;
  repeatSkippedCount: number;
  durationMs: number;
}

export type BatchProcessResult =
  | {
      status: 'completed';
      summary: BatchCompletionSummary;
    }
  | {
      status: 'aborted_auth_expired';
    }
  | {
      status: 'aborted_shutdown';
    };
