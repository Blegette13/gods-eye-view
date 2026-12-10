import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { C14B_IMAGE } from './app-auth-enrollment-schema-disposable-smoke.mjs';

const sqlDirectory = fileURLToPath(new URL('../../server/standalone/sql/', import.meta.url));

export function firstReviewerFixtureCommand(args) {
  if (args[0] !== '--disposable-only' || args.length > 2 ||
      (args.length === 2 && args[1] !== '--native')) {
    throw new Error('Usage: --disposable-only [--native]');
  }
  if (args[1] === '--native') {
    return ['bash', ['-s', '--', resolve(sqlDirectory)]];
  }
  return ['docker', [
    'run', '--rm', '--interactive', '--pull=never', '--network=none',
    '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777', '--user', 'postgres',
    '--volume', resolve(sqlDirectory) + ':/fixture-sql:ro',
    '--entrypoint', 'bash', C14B_IMAGE, '-s', '--', '/fixture-sql',
  ]];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, args] = firstReviewerFixtureCommand(process.argv.slice(2));
    const input = readFileSync(new URL('./first-reviewer-bootstrap-disposable.sh', import.meta.url));
    const run = spawnSync(command, args, { input, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
