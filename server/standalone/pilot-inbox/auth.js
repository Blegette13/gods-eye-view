async function authRequest(path, { token, method = 'GET', body } = {}) {
  const configReply = await fetch('/pilot/config', {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!configReply.ok) throw new Error('Sign-in service unavailable');
  const { authOrigin, publishableKey } = await configReply.json();
  const reply = await fetch(authOrigin + path, {
    method,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {
      apikey: publishableKey,
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!reply.ok) throw new Error('Identity verification was unsuccessful');
  return reply;
}

async function accessToken(reply) {
  const session = await reply.json();
  if (typeof session.access_token !== 'string' || !session.access_token)
    throw new Error('Sign-in was unsuccessful');
  return session.access_token;
}

export async function signIn(email, password) {
  return accessToken(
    await authRequest('/token?grant_type=password', { method: 'POST', body: { email, password } }),
  );
}

export async function signOut(token) {
  if (token) await (await authRequest('/logout?scope=local', { method: 'POST', token })).body?.cancel();
}

export async function authenticators(token) {
  const user = await (await authRequest('/user', { token })).json();
  return (user.factors ?? []).filter((f) => f.status === 'verified' && f.factor_type === 'totp');
}

export async function verifyAuthenticator(token, factorId, code) {
  if (!/^[a-f0-9-]{36}$/.test(factorId) || !/^\d{6}$/.test(code))
    throw new Error('Invalid authenticator entry');
  const path = '/factors/' + factorId;
  const challenge = await (
    await authRequest(path + '/challenge', { method: 'POST', token, body: {} })
  ).json();
  return accessToken(
    await authRequest(path + '/verify', {
      method: 'POST',
      token,
      body: { challenge_id: challenge.id, code },
    }),
  );
}
