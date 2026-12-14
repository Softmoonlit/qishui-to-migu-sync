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
