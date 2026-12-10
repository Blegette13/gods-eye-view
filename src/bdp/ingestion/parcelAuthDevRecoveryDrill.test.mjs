import assert from 'node:assert/strict';
import test from 'node:test';
import {
  captureRecoverySnapshot,
  captureRecoverySql,
  restoreInSeparateCluster,
} from '../../../scripts/bdp/app-auth-recovery-drill.mjs';

const owner = 't\nldos_auth_dev|f|t|t|t|t|t|t|t|t\n';
const reader = Array(19).fill('t').join('|');
const roles =
  'CREATE ROLE postgres;\nCREATE ROLE ldos_auth_gateway_login;\nCREATE ROLE ldos_auth_account_reader;\n';
const db = Buffer.from(
  'CREATE DATABASE ldos_auth_dev;\nCREATE TABLE ldos_app_auth.accounts (subject uuid);\n',
);

function source(roleCopies = [roles, roles], attestation = owner, schemas = []) {
  let reads = 0;
  return (stage, args) => {
    assert.ok(args.includes('-w') && args.includes('ldos_auth_dev'));
    if (args[0] === 'psql') return Buffer.from(attestation);
    if (args[0] === 'pg_dumpall') {
      assert.ok(args.includes('--roles-only') && args.includes('--no-role-passwords'));
      return Buffer.from(roleCopies[reads++]);
    }
    assert.equal(args[0], 'pg_dump');
    if (args.includes('--schema-only')) {
      assert.ok(args.includes('--schema=ldos_app_auth'));
      return Buffer.from(schemas.shift());
    }
    assert.ok(args.includes('--create'));
    return db;
  };
}

const capture = (roleCopies, attestation) => captureRecoverySql(source(roleCopies, attestation));

test('capture and restore compare the application DDL, including objects added after the first backup', () => {
  const original = 'CREATE SCHEMA ldos_app_auth;\nCREATE TABLE ldos_app_auth.accounts (subject uuid);\n';
  const enrolled = original + 'CREATE TABLE ldos_app_auth.enrollment_requests (id uuid);\n';
  const wrap = (key, ddl) => '\\restrict ' + key + '\n' + ddl + '\\unrestrict ' + key + '\n';
  const snapshot = (first, second = first) => captureRecoverySnapshot(source(
    undefined, owner, [wrap('one', first), wrap('two', second)],
  ));
  const current = snapshot(enrolled);
  assert.notEqual(snapshot(original).expectedSchema, current.expectedSchema);
  assert.throws(() => snapshot(original, enrolled), /schema changed during capture/);
  const body = enrolled + "CREATE FUNCTION note() RETURNS text LANGUAGE sql AS $$SELECT '\n\\restrict keep\n'$$;\n";
  assert.throws(() => snapshot(body, body.replace('keep', 'changed')), /schema changed during capture/);

  const restore = (ddl) => restoreInSeparateCluster((_stage, args) => {
    assert.ok(args.includes('--schema-only') && args.includes('--schema=ldos_app_auth'));
    return Buffer.from(owner + reader + '\nLDOS_SCHEMA_DUMP\n' + wrap('three', ddl));
  }, 'image', current.sql, current.expectedSchema);
  restore(enrolled);
  assert.throws(() => restore(original), /restored application schema differs/);
  assert.throws(() => restore(enrolled + 'REVOKE ALL ON SCHEMA ldos_app_auth FROM PUBLIC;\n'), /differs/);
});

test('the saved SQL preserves both exports when only generated psql keys change', () => {
  const footer = '\n\n--\n-- PostgreSQL database cluster dump complete\n--\n\n';
  const a = '\\restrict one\n' + roles + '\\unrestrict one' + footer;
  const b = '\\restrict two\n' + roles + '\\unrestrict two' + footer;
  assert.deepEqual(capture([a, b]), Buffer.concat([Buffer.from(a + '\n'), db]));
});

test('a stale, incomplete, or credential-bearing role snapshot cannot pass', () => {
  assert.throws(() => capture([roles.replace('CREATE ROLE ldos_auth_gateway_login;', ''), roles]));
  assert.throws(() => capture([roles + 'CREATE ROLE postgres;\n', roles]));
  assert.throws(() => capture([roles + "ALTER ROLE postgres PASSWORD 'fixture';\n", roles]));
  assert.throws(() => capture([roles, roles + 'CREATE ROLE changed;\n']), /roles changed/);
  assert.throws(() => capture([roles, roles], owner.replace('ldos_auth_dev', 'another_db')));
});

test('the restore receives the archive on stdin and requires the recovered role checks', () => {
  const archive = capture(),
    image = 'sha256:' + '1'.repeat(64);
  function exercise(output) {
    return restoreInSeparateCluster(
      (stage, args, input) => {
        assert.equal(input, archive);
        assert.equal(args[0], 'run');
        assert.ok(args.includes(image) && args.includes('--pull=never'));
        assert.ok(args.includes('--rm') && args.includes('--network=none') && args.includes('--read-only'));
        assert.ok(!args.some((arg) => ['-v', '--mount', '--privileged', '-p'].includes(arg)));
        return Buffer.from(output);
      },
      image,
      archive,
    );
  }
  exercise(owner + reader + '\n');
  assert.throws(() => exercise(owner + reader.replace('t', 'f') + '\n'), /reader privileges/);
  assert.throws(() => exercise(owner.replace('|f|t', '|t|t') + reader + '\n'));
});
