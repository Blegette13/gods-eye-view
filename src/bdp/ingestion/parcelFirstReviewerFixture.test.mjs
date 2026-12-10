import assert from 'node:assert/strict';
import test from 'node:test';
import { firstReviewerFixtureCommand } from '../../../scripts/bdp/first-reviewer-bootstrap-disposable-smoke.mjs';

test('the first-reviewer proof defaults to an unprivileged, disposable PostgreSQL 17 container', () => {
  const [command, args] = firstReviewerFixtureCommand(['--disposable-only']);
  assert.equal(command, 'docker');
  assert.ok(args.includes('--rm') && args.includes('--network=none') && args.includes('--read-only'));
  assert.equal(args[args.indexOf('--user') + 1], 'postgres');
  assert.equal(args.filter(arg => arg.endsWith(':/fixture-sql:ro')).length, 1);
  assert.deepEqual(args.slice(-5), ['bash', 'postgres:17', '-s', '--', '/fixture-sql']);
});

test('native verification uses the same shell proof and checked-in SQL directory', () => {
  const [command, args] = firstReviewerFixtureCommand(['--disposable-only', '--native']);
  assert.equal(command, 'bash');
  assert.deepEqual(args.slice(0, 2), ['-s', '--']);
  assert.match(args[2], /server[\\/]standalone[\\/]sql$/);
});

test('the proof entry point rejects absent opt-in, connection arguments and extra flags', () => {
  for (const args of [[], ['--native'], ['--disposable-only', '--database'], ['--disposable-only', '--native', 'extra']]) {
    assert.throws(() => firstReviewerFixtureCommand(args), /disposable-only/);
  }
});
