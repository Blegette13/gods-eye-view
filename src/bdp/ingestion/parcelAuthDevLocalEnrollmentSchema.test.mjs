import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { enrollmentSchemaSql, installEnrollmentSchema } from '../../../scripts/bdp/app-auth-local-enrollment-schema.mjs';

const id = 'a'.repeat(64);
const labels = { 'com.docker.compose.project': 'ldos-auth-dev', 'com.docker.compose.service': 'auth-postgres' };
const ports = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '54338' }] };
const mounts = [{ Type: 'volume', Name: 'ldos-auth-dev_ldos_auth_dev_pgdata', Destination: '/var/lib/postgresql/data' }];
const reader = Array(19).fill('t').join('|');

function fixture(replies, health = 'healthy') {
  const calls = [];
  return {
    calls,
    docker(stage, args, input) {
      if (args[0] === 'inspect') {
        return Buffer.from([id, 'sha256:' + 'b'.repeat(64), 'postgres:17', health,
          ...[labels, ports, mounts].map(v => JSON.stringify(v))].join('\n'));
      }
      assert.deepEqual(args.slice(0, 4), ['exec', '-i', id, 'psql']);
      calls.push(input.toString());
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return Buffer.from(reply);
    },
  };
}

test('the local plan has its own installed-gateway check and shares only the pinned enrollment objects', () => {
  const original = readFileSync(new URL('../../../server/standalone/sql/landOsEnrollmentReviewDisposable.sql', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const sql = enrollmentSchemaSql(original);
  assert.match(sql, /db = 'ldos_auth_dev'/);
  assert.match(sql, /g\.rolname='ldos_auth_gateway_login'/);
  assert.match(sql, /BEGIN;[\s\S]*Unexpected enrollment object privileges[\s\S]*COMMIT;\s*$/);
  assert.equal(sql.match(/^CREATE TABLE /gm).length, 5);
  assert.equal(sql.match(/^CREATE TRIGGER /gm).length, 10);
  assert.equal(sql.match(/^CREATE FUNCTION /gm).length, 2);
  assert.doesNotMatch(sql, /ldos_c14b_disposable|^GRANT |^CREATE ROLE |REVOKE ALL ON ALL |^@[A-Z_]+@/m);
  assert.throws(() => enrollmentSchemaSql(original.replace('clock_timestamp()', 'now()')), /definitions changed/);
});

test('the installer verifies the reader before and after the exact transaction on the same container', () => {
  const run = fixture([reader, '', reader]);
  installEnrollmentSchema(run.docker);
  assert.equal(run.calls.length, 3);
  assert.equal(run.calls[0], run.calls[2]);
  assert.match(run.calls[0], /BEGIN READ ONLY/);
  assert.equal(run.calls[1], enrollmentSchemaSql());
});

test('invalid target or reader blocks the migration, and an uncertain commit is never retried automatically', () => {
  const badTarget = fixture([], 'starting');
  assert.throws(() => installEnrollmentSchema(badTarget.docker), /wait for Healthy/);
  assert.equal(badTarget.calls.length, 0);
  const before = fixture(['f']);
  assert.throws(() => installEnrollmentSchema(before.docker), /account-reader privileges/);
  assert.equal(before.calls.length, 1);
  const uncertain = fixture([reader, new Error('lost connection')]);
  assert.throws(() => installEnrollmentSchema(uncertain.docker), /before retrying/);
  assert.equal(uncertain.calls.length, 2);
  const after = fixture([reader, '', 'f']);
  assert.throws(() => installEnrollmentSchema(after.docker), /schema committed/);
  assert.equal(after.calls.length, 3);
});
