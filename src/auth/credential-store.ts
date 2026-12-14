import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { SavedCredentialResult, StoredCredentials } from '../domain/types.js';
import type { Logger } from '../logger.js';

const storedCredentialsSchema = z.object({
  migu: z.object({
    pacmtoken: z.string().trim().min(1),
    updatedAt: z.string().trim().min(1),
  }),
});

export type PrimaryCredentialReadResult =
  | { status: 'ok'; data: StoredCredentials }
  | { status: 'missing' }
  | { status: 'corrupted'; reason: string };

type ReadResult =
  | { status: 'ok'; data: StoredCredentials; raw: string }
  | { status: 'missing' }
  | { status: 'corrupted'; reason: string };

async function writeFileAtomicallyWithSync(targetPath: string, content: string): Promise<void> {
  const randomSuffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomSuffix}`;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'w', 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tmpPath, targetPath);
    await fs.chmod(targetPath, 0o600);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export class CredentialStore {
  private readonly filePath: string;
  private readonly backupPath: string;
  private readonly logger: Logger;
  private lastWrittenMtimeMs: number | null = null;
  private writingCount = 0;

  constructor(filePath: string, logger: Logger) {
    this.filePath = filePath;
    this.backupPath = `${filePath}.bak`;
    this.logger = logger;
  }

  getFilePath(): string {
    return this.filePath;
  }

  isWriting(): boolean {
    return this.writingCount > 0;
  }

  getLastWrittenMtimeMs(): number | null {
    return this.lastWrittenMtimeMs;
  }

  async readPrimary(): Promise<PrimaryCredentialReadResult> {
    const primary = await this.readAndValidate(this.filePath);
    if (primary.status === 'ok') {
      return { status: 'ok', data: primary.data };
    }
    return primary;
  }

  async load(): Promise<StoredCredentials | null> {
    const primary = await this.readAndValidate(this.filePath);
    if (primary.status === 'ok') {
      return primary.data;
    }

    if (primary.status === 'corrupted') {
      this.logger.warn('credentials_primary_corrupted', {
        path: this.filePath,
        reason: primary.reason,
      });
    }

    const backup = await this.readAndValidate(this.backupPath);
    if (backup.status === 'ok') {
      this.logger.warn('credentials_loaded_from_backup', {
        path: this.backupPath,
      });
      return backup.data;
    }

    if (backup.status === 'corrupted') {
      this.logger.warn('credentials_backup_corrupted', {
        path: this.backupPath,
        reason: backup.reason,
      });
    }

    return null;
  }

  async saveAtomically(pacmtoken: string): Promise<SavedCredentialResult> {
    const trimmed = pacmtoken.trim();
    if (trimmed.length === 0) {
      throw new Error('Cannot save empty pacmtoken');
    }

    this.writingCount += 1;
    try {
      const parentDir = path.dirname(this.filePath);
      await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
      await fs.chmod(parentDir, 0o700);

      const existingPrimary = await this.readAndValidate(this.filePath);
      if (existingPrimary.status === 'ok') {
        await writeFileAtomicallyWithSync(this.backupPath, existingPrimary.raw);
      }

      const updatedAt = new Date().toISOString();
      const payload: StoredCredentials = {
        migu: {
          pacmtoken: trimmed,
          updatedAt,
        },
      };
      const serialized = `${JSON.stringify(payload, null, 2)}\n`;
      await writeFileAtomicallyWithSync(this.filePath, serialized);

      const stat = await fs.stat(this.filePath);
      this.lastWrittenMtimeMs = stat.mtimeMs;

      return {
        pacmtoken: trimmed,
        updatedAt,
        mtimeMs: stat.mtimeMs,
      };
    } finally {
      this.writingCount -= 1;
    }
  }

  private async readAndValidate(targetPath: string): Promise<ReadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(targetPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { status: 'missing' };
      }
      return {
        status: 'corrupted',
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      return {
        status: 'corrupted',
        reason: error instanceof Error ? error.message : 'Invalid JSON',
      };
    }

    const validated = storedCredentialsSchema.safeParse(parsedJson);
    if (!validated.success) {
      return {
        status: 'corrupted',
        reason: validated.error.issues.map((issue) => issue.message).join('; '),
      };
    }

    return {
      status: 'ok',
      data: validated.data,
      raw,
    };
  }
}
