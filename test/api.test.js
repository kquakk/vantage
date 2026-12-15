const test = require('node:test');
const assert = require('node:assert/strict');

const { createApp } = require('../api/server');
const { Store } = require('../src/store');
const { VantageService } = require('../src/service');

const API_KEY = 'player-key';
const ADMIN_KEY = 'operator-key';

async function withServer(run) {
  const service = new VantageService({ store: new Store() });
  const server = createApp({ service, apiKey: API_KEY, adminKey: ADMIN_KEY });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, { body, key = API_KEY } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(key ? { 'x-api-key': key } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    await run({ call, service });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the health check needs no key', async () => {
  await withServer(async ({ call }) => {
    const res = await call('GET', '/health', { key: null });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.ok(Array.isArray(res.json.tiers));
  });
});

test('player routes reject a missing or wrong key', async () => {
  await withServer(async ({ call }) => {
    assert.equal((await call('POST', '/players', { body: { displayName: 'Ada' }, key: null })).status, 401);
    assert.equal((await call('POST', '/players', { body: { displayName: 'Ada' }, key: 'nope' })).status, 401);
    // A key of the right length but the wrong value must still fail.
    assert.equal(
      (await call('POST', '/players', { body: { displayName: 'Ada' }, key: 'player-kez' })).status,
      401
    );
  });
});

test('admin routes will not accept the player key', async () => {
  await withServer(async ({ call }) => {
    assert.equal((await call('GET', '/flags')).status, 401);
    assert.equal((await call('GET', '/flags', { key: ADMIN_KEY })).status, 200);
  });
});

test('an unknown route is a 404', async () => {
  await withServer(async ({ call }) => {
    const res = await call('GET', '/nope');
    assert.equal(res.status, 404);
    assert.equal(res.json.code, 'NOT_FOUND');
  });
});

test('a full match runs over HTTP', async () => {
  await withServer(async ({ call }) => {
    const a = (await call('POST', '/players', { body: { displayName: 'Ada' } })).json;
    const b = (await call('POST', '/players', { body: { displayName: 'Ben' } })).json;

    await call('POST', `/players/${a.id}/verify`, { body: { stripeAccountId: 'acct_a' } });
    await call('POST', `/players/${b.id}/verify`, { body: { stripeAccountId: 'acct_b' } });

    const course = (await call('POST', '/courses', { body: { name: 'Ridgeline', totalPar: 72 } })).json;

    const quote = (await call('GET', '/wager/quote?amountCents=2500')).json;
    assert.equal(quote.winnerPayoutCents, 4750);

    const preview = (await call('POST', '/matchmaking/preview', {
      body: { playerAId: a.id, playerBId: b.id },
    })).json;
    assert.equal(preview.strokesGiven, 0);
    assert.equal(preview.limits[a.id], 2500);

    const challenge = (await call('POST', '/challenges', {
      body: {
        creatorId: a.id,
        type: 'direct',
        opponentId: b.id,
        courseId: course.id,
        wagerAmountCents: 2500,
      },
    })).json;

    const feed = (await call('GET', `/challenges?playerId=${b.id}`)).json;
    assert.equal(feed.direct.length, 1);
    assert.equal(feed.direct[0].challenge.id, challenge.id);

    const accepted = await call('POST', `/challenges/${challenge.id}/accept`, { body: { playerId: b.id } });
    assert.equal(accepted.status, 200);
    const matchId = accepted.json.id;

    await call('POST', `/matches/${matchId}/fund`, { body: { playerId: a.id, paymentIntentId: 'pi_a' } });
    await call('POST', `/matches/${matchId}/fund`, { body: { playerId: b.id, paymentIntentId: 'pi_b' } });
    assert.equal((await call('GET', `/matches/${matchId}`)).json.status, 'live');

    await call('POST', `/matches/${matchId}/scorecard`, {
      body: { playerId: a.id, grossTotal: 80, opponentGrossTotal: 86, photoUrl: 'https://cdn.example/a.jpg' },
    });
    const settled = await call('POST', `/matches/${matchId}/scorecard`, {
      body: { playerId: b.id, grossTotal: 86, opponentGrossTotal: 80, photoUrl: 'https://cdn.example/b.jpg' },
    });

    assert.equal(settled.json.status, 'settled');
    assert.equal(settled.json.result.winnerId, a.id);

    const period = await call('POST', '/rating-periods', { body: {}, key: ADMIN_KEY });
    assert.equal(period.status, 200);
    assert.equal(period.json.matchesRated, 1);
    assert.ok((await call('GET', `/players/${a.id}`)).json.rating > 1500);

    const trail = await call('GET', `/audit/${matchId}`, { key: ADMIN_KEY });
    assert.ok(trail.json.some((e) => e.action === 'match.settled'));
  });
});

test('domain errors map onto meaningful status codes', async () => {
  await withServer(async ({ call }) => {
    const a = (await call('POST', '/players', { body: { displayName: 'Ada' } })).json;
    await call('POST', `/players/${a.id}/verify`, { body: { stripeAccountId: 'acct_a' } });
    const course = (await call('POST', '/courses', { body: { name: 'Ridgeline', totalPar: 72 } })).json;

    const missing = await call('GET', '/players/plr_nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'NOT_FOUND');

    const overLimit = await call('POST', '/challenges', {
      body: { creatorId: a.id, type: 'open', courseId: course.id, wagerAmountCents: 50000 },
    });
    assert.equal(overLimit.status, 422);
    assert.equal(overLimit.json.code, 'LIMIT_EXCEEDED');

    const offTier = await call('GET', '/wager/quote?amountCents=1337');
    assert.equal(offTier.status, 422);
    assert.equal(offTier.json.code, 'INVALID_TIER');

    const unverified = (await call('POST', '/players', { body: { displayName: 'Nope' } })).json;
    const gated = await call('POST', '/challenges', {
      body: { creatorId: unverified.id, type: 'open', courseId: course.id, wagerAmountCents: 1000 },
    });
    assert.equal(gated.status, 403);
    assert.equal(gated.json.code, 'NOT_ELIGIBLE');

    const noPlayer = await call('GET', '/challenges');
    assert.equal(noPlayer.status, 400);

    const badJson = await call('POST', '/players', { body: '{ not json' });
    assert.equal(badJson.status, 400);
    assert.match(badJson.json.error, /not valid JSON/);
  });
});

test('funding a match twice is a conflict, not a silent success', async () => {
  await withServer(async ({ call }) => {
    const a = (await call('POST', '/players', { body: { displayName: 'Ada' } })).json;
    const b = (await call('POST', '/players', { body: { displayName: 'Ben' } })).json;
    await call('POST', `/players/${a.id}/verify`, { body: { stripeAccountId: 'acct_a' } });
    await call('POST', `/players/${b.id}/verify`, { body: { stripeAccountId: 'acct_b' } });
    const course = (await call('POST', '/courses', { body: { name: 'Ridgeline', totalPar: 72 } })).json;

    const challenge = (await call('POST', '/challenges', {
      body: { creatorId: a.id, type: 'direct', opponentId: b.id, courseId: course.id, wagerAmountCents: 1000 },
    })).json;
    const matchId = (await call('POST', `/challenges/${challenge.id}/accept`, { body: { playerId: b.id } })).json.id;

    await call('POST', `/matches/${matchId}/fund`, { body: { playerId: a.id, paymentIntentId: 'pi_a' } });
    const again = await call('POST', `/matches/${matchId}/fund`, {
      body: { playerId: a.id, paymentIntentId: 'pi_a2' },
    });

    assert.equal(again.status, 409);
  });
});
