import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCustodianAssuranceCheck } from '../../server/providers/bdp-custodian-assurance.js';

async function readToken(stream) {
  if (!stream || stream.isTTY) return null;
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(bytes);
      length += bytes.length;
      if (length > 8194) return null; // The token limit plus a PowerShell CRLF.
    }
    const buffer = Buffer.concat(chunks);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/\r?\n$/, '');
    } finally {
      buffer.fill(0);
    }
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

export async function runCustodianAssuranceCheck({
  args = process.argv.slice(2), env = process.env, stream = process.stdin, fetchImpl = globalThis.fetch,
} = {}) {
  if (args.length !== 2 || args[0] !== '--dev-only' || args[1] !== '--stdin-token') {
    throw new Error('Usage: --dev-only --stdin-token');
  }
  const check = createCustodianAssuranceCheck({
    projectUrl: env.LDOS_SUPABASE_DEV_URL,
    publishableKey: env.LDOS_SUPABASE_DEV_PUBLISHABLE_KEY,
    fetchImpl,
  }, {
    securitySubject: env.LDOS_BOOTSTRAP_SECURITY_SUBJECT,
    operationsSubject: env.LDOS_BOOTSTRAP_OPERATIONS_SUBJECT,
    candidateSubject: env.LDOS_BOOTSTRAP_CANDIDATE_SUBJECT,
  });
  const evidence = await check(await readToken(stream));
  if (!evidence) throw new Error('Development custodian assurance check did not pass');
  return 'PASS C14B2C3C: ' + evidence.duty + ' custodian identity and recent MFA verified. Read-only check.';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCustodianAssuranceCheck().then(
    result => process.stdout.write(result + '\n'),
    () => {
      process.stderr.write('Development custodian check failed. Check the roster, sign-in and MFA locally.\n');
      process.exitCode = 1;
    },
  );
}
