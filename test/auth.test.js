const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../api/server');
const { Store } = require('../src/store');
const { VantageService } = require('../src/service');
const { TokenStore, hashToken } = require('../src/auth');

const API_KEY = 'player-key';
const ADMIN_KEY = 'operator-key';

/*
 * The device-token tests need a client that can present either credential, so
 * this harness takes `key` (the shared secret) and `token` (a bearer) rather
 * than assuming one of them the way api.test.js does.
 */
async function withServer(run, { uploads = false } = {}) {
  const service = new VantageService({ store: new Store() });
  const uploadDir = uploads ? fs.mkdtempSync(path.join(os.tmpdir(), 'vantage-up-')) : null;
  const server = createApp({ service, apiKey: API_KEY, adminKey: ADMIN_KEY, uploadDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, p, { body, key = null, token = null, raw = false } = {}) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        ...(key ? { 'x-api-key': key } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      headers: res.headers,
      json: raw ? null : await res.json().catch(() => null),
      buffer: raw ? Buffer.from(await res.arrayBuffer()) : null,
    };
  };

  const register = async (displayName) => {
    const res = await call('POST', '/auth/register', { body: { displayName } });
    assert.equal(res.status, 200, `register ${displayName}: ${JSON.stringify(res.json)}`);
    return res.json;
  };

  try {
    await run({ call, service, register, base, uploadDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (uploadDir) fs.rmSync(uploadDir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ minting

test('registration returns a player and a usable token', async () => {
  await withServer(async ({ call, register }) => {
    const { player, token, device } = await register('Ada Whitfield');

    assert.match(token, /^vtk_[a-f0-9]{64}$/);
    assert.equal(player.displayName, 'Ada Whitfield');
    assert.equal(player.kycStatus, 'unverified');
    // The ceiling travels with the player so the client never computes it.
    assert.equal(player.maxWagerCents, 0);
    assert.ok(device.id.startsWith('dvt_'));
    assert.equal(device.tokenHash, undefined, 'the hash must never leave the server');

    const me = await call('GET', '/auth/me', { token });
    assert.equal(me.status, 200);
    assert.equal(me.json.player.id, player.id);
  });
});

test('only the hash of a token is ever stored', async () => {
  await withServer(async ({ register, service }) => {
    const { token } = await register('Coral Fox');
    const stored = service.store.all('deviceTokens');

    assert.equal(stored.length, 1);
    assert.equal(stored[0].tokenHash, hashToken(token));
    assert.equal(
      JSON.stringify(service.store.data).includes(token),
      false,
      'the clear token must not appear anywhere in the store'
    );
  });
});

test('a token that was never issued is refused', async () => {
  await withServer(async ({ call }) => {
    assert.equal((await call('GET', '/auth/me', { token: 'vtk_' + 'a'.repeat(64) })).status, 401);
    assert.equal((await call('GET', '/auth/me', { token: 'not-even-close' })).status, 401);
    assert.equal((await call('GET', '/auth/me')).status, 401);
  });
});

test('logging out revokes that device and leaves the others alone', async () => {
  await withServer(async ({ call, service, register }) => {
    const { player, token } = await register('Ada');
    const tokens = new TokenStore(service.store, service.now);
    const second = tokens.issue(player.id, { deviceName: 'iPad' }).token;

    assert.equal((await call('POST', '/auth/logout', { token })).status, 200);
    assert.equal((await call('GET', '/auth/me', { token })).status, 401);
    assert.equal((await call('GET', '/auth/me', { token: second })).status, 200);
  });
});

// ------------------------------------------------------------- actor binding

test('a token cannot act as a different player', async () => {
  await withServer(async ({ call, register }) => {
    const ada = await register('Ada');
    const bo = await register('Bo');

    // Ada's token, Bo's id in the body.
    const res = await call('POST', '/matchmaking/preview', {
      token: ada.token,
      body: { playerAId: bo.player.id, playerBId: ada.player.id },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'FORBIDDEN');
    assert.match(res.json.error, new RegExp(ada.player.id));
  });
});

test('a token cannot read another player\'s feed, matches or outbox', async () => {
  await withServer(async ({ call, register }) => {
    const ada = await register('Ada');
    const bo = await register('Bo');

    for (const path of [
      `/challenges?playerId=${bo.player.id}`,
      `/players/${bo.player.id}/matches`,
      `/players/${bo.player.id}/challenges`,
    ]) {
      const res = await call('GET', path, { token: ada.token });
      assert.equal(res.status, 403, `${path} should be forbidden, got ${res.status}`);
    }
  });
});

test('a token cannot verify or suspend somebody else', async () => {
  await withServer(async ({ call, register }) => {
    const ada = await register('Ada');
    const bo = await register('Bo');

    const verify = await call('POST', `/players/${bo.player.id}/verify`, {
      token: ada.token,
      body: { stripeAccountId: 'acct_fake' },
    });
    assert.equal(verify.status, 403);

    // Admin routes are closed to device tokens entirely, however valid.
    const suspend = await call('POST', `/players/${bo.player.id}/suspend`, {
      token: ada.token,
      body: { reason: 'because' },
    });
    assert.equal(suspend.status, 401);
  });
});

test('reading another player returns the directory shape, not the record', async () => {
  await withServer(async ({ call, register, service }) => {
    const ada = await register('Ada');
    const bo = service.createPlayer({ displayName: 'Bo', email: 'bo@example.com' });

    const theirs = await call('GET', `/players/${bo.id}`, { token: ada.token });
    assert.equal(theirs.status, 200);
    assert.equal(theirs.json.displayName, 'Bo');
    assert.equal(theirs.json.email, undefined, 'email must not leak to another player');
    assert.equal(theirs.json.stripeAccountId, undefined, 'the Connect account id must not leak');
    assert.equal(typeof theirs.json.rating, 'number');

    const mine = await call('GET', `/players/${ada.player.id}`, { token: ada.token });
    assert.equal(mine.json.email, null, 'self still sees the whole record');
    assert.equal('stripeAccountId' in mine.json, true);
  });
});

test('the shared server key keeps its unrestricted view', async () => {
  await withServer(async ({ call, service }) => {
    const bo = service.createPlayer({ displayName: 'Bo', email: 'bo@example.com' });
    const res = await call('GET', `/players/${bo.id}`, { key: API_KEY });
    assert.equal(res.status, 200);
    assert.equal(res.json.email, 'bo@example.com');
  });
});

test('a suspended account keeps reading but stops acting', async () => {
  await withServer(async ({ call, register, service }) => {
    const ada = await register('Ada');
    service.suspendPlayer(ada.player.id, 'under review');

    const read = await call('GET', '/auth/me', { token: ada.token });
    assert.equal(read.status, 200, 'a suspended player can still see their own account');

    const act = await call('POST', '/courses', {
      token: ada.token,
      body: { name: 'Anywhere', totalPar: 72 },
    });
    assert.equal(act.status, 403);
    assert.equal(act.json.code, 'FORBIDDEN');
  });
});

test('a match is readable only by the two people in it', async () => {
  await withServer(async ({ call, register, service }) => {
    const ada = await register('Ada');
    const bo = await register('Bo');
    const cass = await register('Cass');

    for (const who of [ada, bo]) service.markVerified(who.player.id, { stripeAccountId: 'acct_x' });
    const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });
    const challenge = service.createChallenge({
      creatorId: ada.player.id,
      type: 'direct',
      opponentId: bo.player.id,
      courseId: course.id,
      wagerAmountCents: 2500,
    });
    const match = service.acceptChallenge(challenge.id, bo.player.id);

    assert.equal((await call('GET', `/matches/${match.id}`, { token: ada.token })).status, 200);
    assert.equal((await call('GET', `/matches/${match.id}`, { token: bo.token })).status, 200);

    const outsider = await call('GET', `/matches/${match.id}`, { token: cass.token });
    assert.equal(outsider.status, 403);
    assert.equal(outsider.json.code, 'FORBIDDEN');
  });
});

// --------------------------------------------------------------- new reads

test('a player can list their own matches and outbox', async () => {
  await withServer(async ({ call, register, service }) => {
    const ada = await register('Ada');
    const bo = await register('Bo');
    for (const who of [ada, bo]) service.markVerified(who.player.id, { stripeAccountId: 'acct_x' });

    const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });
    const challenge = service.createChallenge({
      creatorId: ada.player.id,
      type: 'direct',
      opponentId: bo.player.id,
      courseId: course.id,
      wagerAmountCents: 2500,
    });
    const match = service.acceptChallenge(challenge.id, bo.player.id);

    const matches = await call('GET', `/players/${ada.player.id}/matches`, { token: ada.token });
    assert.equal(matches.status, 200);
    assert.equal(matches.json.length, 1);
    assert.equal(matches.json[0].id, match.id);
    // Flat mirrors have to survive the list route, not only the detail one.
    assert.equal(matches.json[0].fundedA, false);
    assert.equal(matches.json[0].reviewWindowOpen, false);

    const outbox = await call('GET', `/players/${ada.player.id}/challenges`, { token: ada.token });
    assert.equal(outbox.json.length, 1);
    assert.equal(outbox.json[0].status, 'accepted');
  });
});

test('the directory names opponents without exposing them', async () => {
  await withServer(async ({ call, register, service }) => {
    const ada = await register('Ada Whitfield');
    service.createPlayer({ displayName: 'Bo Ferreira', email: 'bo@example.com' });
    const suspended = service.createPlayer({ displayName: 'Dex Sharp' });
    service.suspendPlayer(suspended.id, 'cheating');

    const all = await call('GET', '/players', { token: ada.token });
    assert.equal(all.status, 200);
    const names = all.json.map((p) => p.displayName);
    assert.deepEqual(names, ['Bo Ferreira'], 'self and suspended accounts are both left out');
    assert.equal(all.json[0].email, undefined);

    const search = await call('GET', '/players?q=ferr', { token: ada.token });
    assert.equal(search.json.length, 1);
    assert.equal((await call('GET', '/players?q=zzzz', { token: ada.token })).json.length, 0);
  });
});

// ---------------------------------------------------------------- uploads

test('a scorecard photo round-trips and keeps its credential gate', async () => {
  await withServer(async ({ call, register }) => {
    const ada = await register('Ada');
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);

    const up = await call('POST', '/uploads/scorecard', {
      token: ada.token,
      body: { data: jpeg.toString('base64') },
    });
    assert.equal(up.status, 200);
    assert.match(up.json.url, /^\/uploads\/[a-f0-9]{32}\.jpg$/);

    const fetched = await call('GET', up.json.url, { token: ada.token, raw: true });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(fetched.buffer, jpeg);

    assert.equal((await call('GET', up.json.url)).status, 401, 'photos are not public');
  }, { uploads: true });
});

test('anything that is not a JPEG is refused', async () => {
  await withServer(async ({ call, register }) => {
    const ada = await register('Ada');

    // An HTML payload with a .jpg name is the classic stored-XSS vector.
    const html = Buffer.from('<script>alert(1)</script>').toString('base64');
    const res = await call('POST', '/uploads/scorecard', { token: ada.token, body: { data: html } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /JPEG/);

    const oversize = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(720_000)]);
    const big = await call('POST', '/uploads/scorecard', {
      token: ada.token,
      body: { data: oversize.toString('base64') },
    });
    assert.equal(big.status, 400);
  }, { uploads: true });
});

test('an upload path cannot be talked into reading another file', async () => {
  await withServer(async ({ call, register }) => {
    const ada = await register('Ada');
    for (const attempt of [
      '/uploads/..%2f..%2fdata%2fvantage.json.jpg',
      '/uploads/abc.jpg',
      '/uploads/' + 'f'.repeat(31) + '.jpg',
    ]) {
      const res = await call('GET', attempt, { token: ada.token });
      assert.equal(res.status, 404, `${attempt} should 404, got ${res.status}`);
    }
  }, { uploads: true });
});

// ------------------------------------------------------------- rate limiting

test('registration is rate limited far harder than the rest of the API', async () => {
  const service = new VantageService({ store: new Store() });
  const server = createApp({
    service,
    apiKey: API_KEY,
    adminKey: ADMIN_KEY,
    registerLimit: require('../api/server').createRateLimiter({ windowMs: 60_000, max: 2 }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const register = () =>
    fetch(`${base}/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Spam' }),
    });

  try {
    assert.equal((await register()).status, 200);
    assert.equal((await register()).status, 200);
    const third = await register();
    assert.equal(third.status, 429);
    assert.equal((await third.json()).code, 'RATE_LIMITED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
