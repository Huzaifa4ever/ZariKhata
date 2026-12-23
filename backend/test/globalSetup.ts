import path from 'node:path';
import { execSync } from 'node:child_process';
import { config } from 'dotenv';

// Runs once before the whole test run (not per test file), in the main
// process, before worker threads/processes are spawned - so the env it sets
// here is inherited by every test file. Points the suite at a dedicated
// zarikhata_test database (never the dev or production one) and makes sure
// its schema is current.
export default async function globalSetup() {
  config({ path: path.resolve(__dirname, '../.env.test'), override: true });

  if (!process.env.DATABASE_URL?.includes('zarikhata_test')) {
    throw new Error('Refusing to run tests: DATABASE_URL does not point at the zarikhata_test database.');
  }

  // Start from an empty schema every run, not just a current one.
  //
  // `migrate deploy` alone left every fixture from every previous run in
  // place. Each run of the suite creates a handful of suppliers, farmers and
  // invoices and deletes none of them, so the database grew without bound -
  // it had reached 781 suppliers, and the company list endpoint, which does a
  // few queries per company, took over twenty seconds and timed the suite out.
  //
  // The failure that produced was perfectly misleading: a date-formatting test
  // went red, having nothing to do with dates and everything to do with the
  // sixtieth run of its own fixtures. Tests that get slower every time they
  // run are tests that will eventually be ignored.
  //
  // Safe because the guard above has already refused anything that is not
  // zarikhata_test, and --skip-seed keeps demo data out of the fixtures.
  execSync('npx prisma migrate reset --force --skip-seed', {
    stdio: 'inherit',
    cwd: path.resolve(__dirname, '..'),
    env: process.env,
  });
}
