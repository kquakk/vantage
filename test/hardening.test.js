const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp, createRateLimiter } = require('../api/server');
const { Store } = require('../src/store');
const { VantageService } = require('../src/service');

/*
 * Regressions for the hardening pass.
 *
 * Each test here corresponds to something that was exploitable: a credential
 * that failed open, a limiter that could be switched off with a header, an
 * identifier the caller controlled, a counter that moved when it should not.
 * They are deliberately blunt and end-to-end — the point is that the hole is
 * shut from outside, not that a particular function was called.
 */

const API_KEY = 'player-key';
const ADMIN_KEY = 'operator-key';

async function withApp(run, { apiKey = API_KEY, adminKey = ADMIN_KEY, ...options } = {}) {
  const service = new VantageService({ store: new Store(), ...options.service });
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantage-hardening-'));
  const server = createApp({ service, apiKey, adminKey, uploadDir, ...options.app });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, route, { body, key, token } = {}) => {
    const headers = {};
    if (body) headers['content-type'] = 'application/json';
    if (key) headers['x-api-key'] = key;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(base + route, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* raw body */ }
    return { status: res.status, json, headers: res.headers };
  };

  try {
    await run({ call, service, base });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
}

const register = async (call, displayName) => {
  const res = await call('POST', '/auth/register', { body: { displayName } });
  assert.ok(res.json?.token, `registration failed: ${JSON.stringify(res.json)}`);
  return res.json;
};

// --------------------------------------------------------------- fail closed

test('an unset admin key denies the operator routes instead of opening them', async () => {
  await withApp(async ({ call }) => {
    assert.equal((await call('GET', '/matches')).status, 401);
    assert.equal((await call('GET', '/flags')).status, 401);
    // A shared-key route is closed too, rather than falling through.
    assert.equal((await call('GET', '/courses')).status, 401);
    // Open and anonymous routes still work, or there is no way back in.
    assert.equal((await call('GET', '/health')).status, 200);
    assert.equal((await call('POST', '/auth/register', { body: { displayName: 'Ada' } })).status, 200);
  }, { apiKey: null, adminKey: null });
});

// -------------------------------------------------------------- rate limiter

test('rotating a junk api key does not mint a fresh rate-limit bucket', async () => {
  await withApp(async ({ call }) => {
    const seen = [];
    for (let i = 0; i < 6; i += 1) {
      seen.push((await call('GET', '/courses', { key: `junk-${i}` })).status);
    }
    assert.ok(seen.includes(429), `expected a 429 among ${seen.join(',')}`);
    assert.ok(!seen.includes(200), `a junk key must never succeed: ${seen.join(',')}`);
  }, { app: { rateLimit: createRateLimiter({ windowMs: 60_000, max: 3 }) } });
});

// ------------------------------------------------------------------- payments

test('a payment intent can only fund one stake, ever', async () => {
  await withApp(async ({ call, service }) => {
    const a = await register(call, 'Ada');
    const b = await register(call, 'Bo');
    for (const p of [a, b]) {
      await call('POST', `/players/${p.player.id}/verify`, {
        body: { stripeAccountId: `acct_sim_${p.player.id}` },
        token: p.token,
      });
    }
    const course = await call('POST', '/courses', {
      body: { name: 'Test Links', totalPar: 72 }, key: API_KEY,
    });

    const makeMatch = async () => {
      const ch = await call('POST', '/challenges', {
        body: {
          creatorId: a.player.id, type: 'direct', opponentId: b.player.id,
          courseId: course.json.id, wagerAmountCents: 1000, format: 'net',
        },
        token: a.token,
      });
      const accepted = await call('POST', `/challenges/${ch.json.id}/accept`, {
        body: { playerId: b.player.id }, token: b.token,
      });
      return accepted.json.id;
    };

    const first = await makeMatch();
    const second = await makeMatch();

    const funded = await call('POST', `/matches/${first}/fund`, {
      body: { playerId: a.player.id, paymentIntentId: 'pi_reused' }, token: a.token,
    });
    assert.equal(funded.status, 200);

    const replayed = await call('POST', `/matches/${second}/fund`, {
      body: { playerId: a.player.id, paymentIntentId: 'pi_reused' }, token: a.token,
    });
    assert.equal(replayed.status, 409, 'the same intent must not fund a second match');
    assert.match(replayed.json.error, /already funded/);
  });
});

test('a simulated deployment refuses a live-looking Stripe id', async () => {
  await withApp(async ({ call }) => {
    const a = await register(call, 'Ada');
    const verified = await call('POST', `/players/${a.player.id}/verify`, {
      body: { stripeAccountId: 'acct_1QsimulatedLooking99' },
      token: a.token,
    });
    assert.equal(verified.status, 400);
    assert.match(verified.json.error, /simulated payments/i);
  });
});

test('with payments real, funding and verification leave the device-token tier', async () => {
  await withApp(async ({ call }) => {
    const a = await register(call, 'Ada');
    const refused = await call('POST', `/players/${a.player.id}/verify`, {
      body: { stripeAccountId: 'acct_1QrealLookingAccount' },
      token: a.token,
    });
    assert.equal(refused.status, 401, 'a player must not self-verify against live money');
  }, { service: { simulatedPayments: false } });
});

// ------------------------------------------------------------- stake ladder

test('re-settling a disputed match does not advance the stake ladder again', async () => {
  const service = new VantageService({ store: new Store(), simulatedPayments: true });
  const a = service.createPlayer({ displayName: 'Ada' });
  const b = service.createPlayer({ displayName: 'Bo' });
  for (const p of [a, b]) service.markVerified(p.id, { stripeAccountId: `acct_sim_${p.id}` });
  const course = service.createCourse({ name: 'Test Links', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id, type: 'direct', opponentId: b.id,
    courseId: course.id, wagerAmountCents: 1000, format: 'net',
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  const card = (playerId, mine, theirs) => service.submitScorecard(match.id, {
    playerId, grossTotal: mine, opponentGrossTotal: theirs, photoUrl: '/uploads/x.jpg',
  });
  card(a.id, 80, 85);
  card(b.id, 85, 80);

  assert.equal(service.store.get('players', a.id).matchesPlayed, 1);

  for (let cycle = 0; cycle < 3; cycle += 1) {
    service.disputeMatch(match.id, { playerId: b.id, reason: 'wrong_score', note: 'Recount please' });
    service.resolveDispute(match.id, { grossScores: { [a.id]: 80, [b.id]: 85 }, actorId: 'operator' });
  }

  assert.equal(
    service.store.get('players', a.id).matchesPlayed,
    1,
    'adjudicating a dispute is not a round played'
  );
});

// ------------------------------------------------------------------- inputs

test('a course cannot be created with a par that disables the integrity screen', async () => {
  const service = new VantageService({ store: new Store() });
  for (const totalPar of [0, -500, 1_000_000]) {
    assert.throws(
      () => service.createCourse({ name: 'Poisoned', totalPar }),
      /outside the plausible range/,
      `totalPar ${totalPar} must be refused`
    );
  }
  assert.ok(service.createCourse({ name: 'Real', totalPar: 72 }));
});

test('bandWidth cannot be widened to cover the whole roster, or inverted', async () => {
  const service = new VantageService({ store: new Store() });
  const a = service.createPlayer({ displayName: 'Ada' });
  service.markVerified(a.id, { stripeAccountId: `acct_sim_${a.id}` });
  const course = service.createCourse({ name: 'Real', totalPar: 72 });
  const open = (bandWidth) => service.createChallenge({
    creatorId: a.id, type: 'open', courseId: course.id,
    wagerAmountCents: 1000, format: 'net', bandWidth,
  });

  for (const bad of [100_000, -50, 0, 'abc', 12.5]) {
    assert.throws(() => open(bad), /bandWidth must be/, `bandWidth ${bad} must be refused`);
  }
  assert.ok(open(150));
});

// ------------------------------------------------------------------ uploads

test('an unrelated player cannot read somebody else\'s scorecard photo', async () => {
  await withApp(async ({ call }) => {
    const owner = await register(call, 'Ada');
    const stranger = await register(call, 'Cass');

    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(64, 7)]);
    const up = await call('POST', '/uploads/scorecard', {
      body: { data: jpeg.toString('base64') }, token: owner.token,
    });
    assert.equal(up.status, 200);

    const mine = await call('GET', up.json.url, { token: owner.token });
    assert.equal(mine.status, 200, 'the uploader must still be able to read it');
    assert.equal(mine.headers.get('x-content-type-options'), 'nosniff');

    const theirs = await call('GET', up.json.url, { token: stranger.token });
    assert.equal(theirs.status, 404, 'a stranger must not read it');
  });
});

// ---------------------------------------------------------------- revocation

test('a compromised device token can be revoked, by its owner and by an operator', async () => {
  await withApp(async ({ call }) => {
    const player = await register(call, 'Ada');
    const second = await call('POST', '/auth/register', {
      body: { displayName: 'Ada', deviceName: 'iPad' },
    });

    // The owner revokes one of their own devices by id.
    const devices = await call('GET', '/auth/devices', { token: player.token });
    assert.equal(devices.status, 200);
    const mine = devices.json[0];
    const revoked = await call('POST', `/auth/devices/${mine.id}/revoke`, { token: player.token });
    assert.equal(revoked.status, 200);
    assert.equal((await call('GET', '/auth/me', { token: player.token })).status, 401);

    // An operator revokes every token a player holds.
    const victim = second.json;
    assert.equal((await call('GET', '/auth/me', { token: victim.token })).status, 200);
    const swept = await call('POST', `/players/${victim.player.id}/revoke-tokens`, { key: ADMIN_KEY });
    assert.equal(swept.status, 200);
    assert.equal((await call('GET', '/auth/me', { token: victim.token })).status, 401);
  });
});

test('suspending a player also cuts off their devices', async () => {
  await withApp(async ({ call }) => {
    const player = await register(call, 'Ada');
    assert.equal((await call('GET', '/auth/me', { token: player.token })).status, 200);

    const suspended = await call('POST', `/players/${player.player.id}/suspend`, {
      body: { reason: 'collusion' }, key: ADMIN_KEY,
    });
    assert.equal(suspended.status, 200);
    assert.equal((await call('GET', '/auth/me', { token: player.token })).status, 401);
  });
});

// ------------------------------------------------------- one device, one write

test('reading repeatedly does not rewrite the store on every request', async () => {
  await withApp(async ({ call, service }) => {
    const player = await register(call, 'Ada');
    let writes = 0;
    const realPut = service.store.put.bind(service.store);
    service.store.put = (collection, record) => {
      if (collection === 'deviceTokens') writes += 1;
      return realPut(collection, record);
    };

    for (let i = 0; i < 25; i += 1) {
      assert.equal((await call('GET', '/auth/me', { token: player.token })).status, 200);
    }

    assert.ok(
      writes <= 1,
      `25 reads should not persist 25 device-token writes, saw ${writes}`
    );
  });
});
