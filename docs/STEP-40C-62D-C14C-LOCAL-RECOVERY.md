# C14-C local recovery rehearsal

Run this on the Windows development PC under the account that owns the local recovery files. Start Docker Desktop. In **Containers**, start the existing `ldos-auth-dev-auth-postgres-1` container if it is stopped and wait for **Healthy**.

Paste the block into PowerShell Window 2.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/app-auth-recovery-drill.mjs --rehearse-local-auth
}
```

Send the final `PASS C14-C recovery` line or the first error line. Keep the archive on your PC. The command prints its path under `%USERPROFILE%\ldos-local-secrets\c14c-*`. Each run creates its own folder.

## What the command verifies

The runner identifies the existing local Docker container, data volume and loopback port. It reads the application database in read-only sessions and checks the installed gateway and empty ledger before and after the export. It captures the database creation, schema, data and database permissions with `pg_dump`, and the cluster roles and memberships with `pg_dumpall --roles-only --no-role-passwords`. It checks that the roles stayed consistent during the capture. [PostgreSQL database backups](https://www.postgresql.org/docs/17/app-pgdump.html) · [Cluster role snapshots](https://www.postgresql.org/docs/17/app-pg-dumpall.html)

The recovery file contains the two SQL exports in restore order, encrypted with Windows DPAPI for the current user. The runner decrypts the saved file and checks its bytes before restoring it. Keep access to that Windows account and to your existing credential recovery arrangements. The role snapshot omits password hashes. [Windows data protection scope](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope)

The restore uses the working container’s exact PostgreSQL image in a separate temporary container with isolated networking and memory-backed storage. PostgreSQL creates its bootstrap `postgres` role during initialization. The replay skips that one duplicate creation statement and applies the original role attributes and grants. The runner checks the restored ledger, the gateway membership and the reader’s permissions. It also compares the `ldos_app_auth` schema in the restored database with schema-only exports taken before and after capture on the working database. This covers table definitions, constraints, functions, triggers and grants. Docker removes the temporary container when it exits.

This is the recovery evidence for the C14-C review. Persistent migration SQL, credential rotation and approval to change the working database are separate items in that review.

## Windows result

On December 9, 2026, the operator's Windows checkout at `fd9e300` reported `running / healthy`, wrote the encrypted recovery copy and passed **C14-C recovery**. A separate PostgreSQL 17 instance restored the database and role definitions and verified the gateway and reader permissions. The archive stays with the Windows operator. It predates the [verified installation of the five enrollment tables](STEP-40C-62D-C14C-LOCAL-ENROLLMENT-SCHEMA.md).

On disposable PostgreSQL 17.12 instances, the updated rehearsal passed for both the original ledger and the installation with five enrollment tables. When checked against the newer source, the older archive failed the schema comparison even though its gateway and reader permissions were valid. The recorded Windows result above applies to the earlier rehearsal.
