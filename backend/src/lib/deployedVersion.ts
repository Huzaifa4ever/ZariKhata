/**
 * Which build is actually running.
 *
 * This exists because of a real incident: a deploy left new source on the
 * server next to an old compiled `dist`, and `/api/health` cheerfully returned
 * ok the whole time. "The server is up" and "the server is running the code
 * you pushed" are different questions, and only the second one was in doubt.
 *
 * Read once at first use and cached - the commit cannot change without the
 * process restarting, because the deploy script restarts it.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';

export interface DeployedVersion {
  /** Short commit SHA, or null if this is not a git checkout. */
  commit: string | null;
  /** Commit subject line, so the page can say what shipped, not just its hash. */
  subject: string | null;
  /** When that commit was authored. */
  committedAt: string | null;
}

let cached: DeployedVersion | null = null;

function git(args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 2000 }, (err, stdout) => {
      resolve(err ? null : stdout.trim() || null);
    });
  });
}

export async function getDeployedVersion(): Promise<DeployedVersion> {
  if (cached) return cached;

  // `dist/lib` in production, `src/lib` in development - either way the repo
  // root is three levels up.
  const repoRoot = path.resolve(__dirname, '../../..');
  const [commit, subject, committedAt] = await Promise.all([
    git(['rev-parse', '--short', 'HEAD'], repoRoot),
    git(['log', '-1', '--pretty=%s'], repoRoot),
    git(['log', '-1', '--pretty=%cI'], repoRoot),
  ]);

  cached = { commit, subject, committedAt };
  return cached;
}
