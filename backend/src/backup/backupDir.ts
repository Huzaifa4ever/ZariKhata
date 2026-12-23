/**
 * Where the backup files live, and how long they are kept.
 *
 * Shared so the job that writes them and the Settings card that reports them
 * cannot drift apart. They did: the card was summing every BackupRecord ever
 * written, which counts files retention deleted months ago, and told the owner
 * it was holding twice what the server actually has.
 */
import path from 'node:path';
import fs from 'node:fs';

/** In production this resolves to /opt/zarikhata/backups. */
export const BACKUP_DIR = process.env.BACKUP_DIR ?? path.resolve(__dirname, '../../../backups');

/** Every backup from this many days back is kept; beyond it, one per month. */
export const RETENTION_DAILY_DAYS = 14;

export interface BackupDirUsage {
  /** Files actually present now. */
  fileCount: number;
  bytes: number;
}

/**
 * What is really on disk. Returns null rather than a zero when the directory
 * cannot be read - on a machine where backups run under a different user that
 * is a permissions answer, not an empty one, and the two must not look alike.
 */
export async function measureBackupDir(dir = BACKUP_DIR): Promise<BackupDirUsage | null> {
  try {
    const names = await fs.promises.readdir(dir);
    const archives = names.filter((n) => n.endsWith('.sql.gz'));
    const sizes = await Promise.all(
      archives.map(async (n) => {
        try {
          return (await fs.promises.stat(path.join(dir, n))).size;
        } catch {
          return 0; // deleted between the listing and the stat
        }
      }),
    );
    return { fileCount: archives.length, bytes: sizes.reduce((a, b) => a + b, 0) };
  } catch {
    return null;
  }
}
