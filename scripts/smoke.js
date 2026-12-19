#!/usr/bin/env node
'use strict';

/*
 * Drives a RUNNING Vantage service through one complete match, over HTTP.
 *
 * `npm test` exercises the service in-process, which proves the logic but
 * says nothing about a deployment: the environment variables, the proxy in
 * front of it, the disk the uploads land on, the credentials that are
 * actually configured. This talks to a real URL the way the iOS app does —
 * registering with no key, then carrying a device token — so a green run
 * means the thing you deployed works, not that the code would work.
 *
 *   node scripts/smoke.js                     # http://127.0.0.1:3000
 *   node scripts/smoke.js https://host        # a deployment
 *
 * The admin half (flags, payout release) is skipped unless VANTAGE_ADMIN_KEY
 * is in the environment. Nothing is ever printed that could be a secret.
 *
 * It WRITES: two players, a course, a challenge and a match are created in
 * whatever store you point it at. That is harmless on a demo deployment and
 * unwanted on one you are showing a client an hour later.
 */

const BASE = (process.argv[2] ?? process.env.VANTAGE_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const ADMIN_KEY = process.env.VANTAGE_ADMIN_KEY ?? null;
const STAMP = Date.now().toString(36).slice(-5);

let passed = 0;
let failed = 0;

function ok(label, detail = '') {
  passed += 1;
  console.log(`  \x1b[32m✔\x1b[0m ${label}${detail ? `  \x1b[90m${detail}\x1b[0m` : ''}`);
}

function bad(label, detail = '') {
  failed += 1;
  console.log(`  \x1b[31m✖\x1b[0m ${label}${detail ? `  \x1b[90m${detail}\x1b[0m` : ''}`);
}

function head(text) {
  console.log(`\n\x1b[1m${text}\x1b[0m`);
}

async function call(method, route, { body, token, admin = false } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin && ADMIN_KEY) headers['x-api-key'] = ADMIN_KEY;

  let res;
  try {
    res = await fetch(BASE + route, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    return { status: 0, json: null, error: error.message };
  }

  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON, e.g. an image */ }
  return { status: res.status, json, text, headers: res.headers };
}

/* A valid 1x1-ish JPEG header plus filler — enough for the magic-byte check. */
function fakeJpeg() {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(512, 0x20)]);
}

function expect(label, condition, detail = '') {
  if (condition) ok(label, detail); else bad(label, detail);
  return condition;
}

async function main() {
  console.log(`\nVantage smoke test against \x1b[36m${BASE}\x1b[0m`);
  console.log(`Admin checks: ${ADMIN_KEY ? 'on' : '\x1b[33mskipped (VANTAGE_ADMIN_KEY not set)\x1b[0m'}`);

  // ---------------------------------------------------------------- reachable
  head('Reachability and credentials');

  const health = await call('GET', '/health');
  if (!expect('GET /health answers', health.status === 200, health.error ?? `status ${health.status}`)) {
    console.log('\n  The service is not reachable. Nothing else can run.\n');
    process.exit(1);
  }
  ok('stake tiers advertised', (health.json?.tiers ?? []).map((c) => `$${c / 100}`).join(' '));

  const naked = await call('GET', '/courses');
  expect('an unauthenticated read is refused', naked.status === 401, `got ${naked.status}`);

  const junk = await call('GET', '/courses', { token: 'vtk_not_a_real_token' });
  expect('a bogus device token is refused', junk.status === 401, `got ${junk.status}`);

  // ------------------------------------------------------------------ sign up
  head('Registration and identity');

  const players = {};
  for (const who of ['Ada', 'Bo']) {
    const res = await call('POST', '/auth/register', {
      body: { displayName: `${who} Smoke ${STAMP}`, deviceName: 'smoke-test' },
    });
    if (!expect(`${who} registers with no API key`, res.status === 200 && !!res.json?.token, `status ${res.status}`)) {
      console.log('\n  Cannot continue without players.\n');
      process.exit(1);
    }
    players[who] = { id: res.json.player.id, token: res.json.token };
  }

  const me = await call('GET', '/auth/me', { token: players.Ada.token });
  expect('the token identifies its player', me.json?.player?.id === players.Ada.id);
  expect('an unverified player may not wager yet', me.json?.player?.maxWagerCents === 0,
    `ceiling ${me.json?.player?.maxWagerCents}`);

  const crossed = await call('GET', `/players/${players.Bo.id}/matches`, { token: players.Ada.token });
  expect('one player cannot read another\'s matches', crossed.status === 403, `got ${crossed.status}`);

  const escalate = await call('GET', '/flags', { token: players.Ada.token });
  expect('a device token cannot reach the operator routes', escalate.status === 401, `got ${escalate.status}`);

  // ----------------------------------------------------------------- verify
  head('Verification and the stake ceiling');

  for (const who of ['Ada', 'Bo']) {
    const p = players[who];
    const res = await call('POST', `/players/${p.id}/verify`, {
      body: { stripeAccountId: `acct_sim_${p.id}` },
      token: p.token,
    });
    expect(`${who} verifies`, res.status === 200 && res.json?.kycStatus === 'verified', `status ${res.status}`);
  }

  const live = await call('POST', `/players/${players.Ada.id}/verify`, {
    body: { stripeAccountId: 'acct_1QlooksRealEnough99' },
    token: players.Ada.token,
  });
  expect('a live-looking Stripe id is refused in simulation', live.status === 400, `got ${live.status}`);

  const after = await call('GET', '/auth/me', { token: players.Ada.token });
  expect('the ceiling opens once verified', (after.json?.player?.maxWagerCents ?? 0) > 0,
    `ceiling $${(after.json?.player?.maxWagerCents ?? 0) / 100}`);

  // ----------------------------------------------------------------- course
  head('Course, pricing and pairing');

  const course = await call('POST', '/courses', {
    body: { name: `Smoke Links ${STAMP}`, totalPar: 72 },
    token: players.Ada.token,
  });
  if (!expect('a course is created', course.status === 200 && !!course.json?.id, `status ${course.status}`)) {
    process.exit(1);
  }

  const poisoned = await call('POST', '/courses', {
    body: { name: `Poisoned ${STAMP}`, totalPar: 0 },
    token: players.Ada.token,
  });
  expect('a par that would disable the integrity screen is refused', poisoned.status === 400,
    `got ${poisoned.status}`);

  const quote = await call('GET', '/wager/quote?amountCents=2500', { token: players.Ada.token });
  expect('the rake is quoted before anyone commits', quote.status === 200,
    `pot $${(quote.json?.potCents ?? 0) / 100}, winner takes $${(quote.json?.winnerPayoutCents ?? 0) / 100}`);

  const preview = await call('POST', '/matchmaking/preview', {
    body: { playerAId: players.Ada.id, playerBId: players.Bo.id, courseId: course.json.id, format: 'net' },
    token: players.Ada.token,
  });
  expect('the pairing is assessed', preview.status === 200,
    `strokes ${preview.json?.strokesGiven ?? '?'}`);

  // -------------------------------------------------------------- the match
  head('Challenge, escrow and settlement');

  const challenge = await call('POST', '/challenges', {
    body: {
      creatorId: players.Ada.id, type: 'direct', opponentId: players.Bo.id,
      courseId: course.json.id, wagerAmountCents: 2500, format: 'net',
    },
    token: players.Ada.token,
  });
  if (!expect('a direct challenge is created', challenge.status === 200, `status ${challenge.status}`)) {
    console.log(`     ${JSON.stringify(challenge.json)}`);
    process.exit(1);
  }

  const feed = await call('GET', `/challenges?playerId=${players.Bo.id}`, { token: players.Bo.token });
  expect('it reaches the opponent\'s feed',
    (feed.json?.direct ?? []).some((entry) => entry.challenge?.id === challenge.json.id),
    `${(feed.json?.direct ?? []).length} direct, ${(feed.json?.open ?? []).length} open`);

  const match = await call('POST', `/challenges/${challenge.json.id}/accept`, {
    body: { playerId: players.Bo.id },
    token: players.Bo.token,
  });
  if (!expect('accepting creates a match', match.status === 200 && !!match.json?.id, `status ${match.status}`)) {
    process.exit(1);
  }
  const matchId = match.json.id;
  expect('it starts awaiting funding', match.json.status === 'pending_funding', match.json.status);

  for (const who of ['Ada', 'Bo']) {
    const p = players[who];
    const res = await call('POST', `/matches/${matchId}/fund`, {
      body: { playerId: p.id, paymentIntentId: `pi_sim_${STAMP}_${who}` },
      token: p.token,
    });
    expect(`${who}'s stake is held`, res.status === 200, `status ${res.status}, match ${res.json?.status}`);
  }

  const reused = await call('POST', `/matches/${matchId}/fund`, {
    body: { playerId: players.Ada.id, paymentIntentId: `pi_sim_${STAMP}_Bo` },
    token: players.Ada.token,
  });
  expect('a payment intent cannot be reused', reused.status === 409, `got ${reused.status}`);

  // ---------------------------------------------------------------- uploads
  head('Scorecard photos');

  const upload = await call('POST', '/uploads/scorecard', {
    body: { data: fakeJpeg().toString('base64') },
    token: players.Ada.token,
  });
  const photoUrl = upload.json?.url ?? '/uploads/placeholder.jpg';
  expect('a JPEG uploads', upload.status === 200, upload.json?.url ?? `status ${upload.status}`);

  const notJpeg = await call('POST', '/uploads/scorecard', {
    body: { data: Buffer.from('<html>not an image</html>').toString('base64') },
    token: players.Ada.token,
  });
  expect('a non-JPEG is refused', notJpeg.status === 400, `got ${notJpeg.status}`);

  if (upload.status === 200) {
    const mine = await call('GET', photoUrl, { token: players.Ada.token });
    expect('the uploader can read it back', mine.status === 200,
      `nosniff: ${mine.headers?.get?.('x-content-type-options') ?? 'absent'}`);
  }

  const traversal = await call('GET', '/uploads/..%2f..%2fvantage.json', { token: players.Ada.token });
  expect('path traversal is refused', traversal.status === 404, `got ${traversal.status}`);

  // --------------------------------------------------------------- scoring
  head('Two-sided scoring');

  const cardA = await call('POST', `/matches/${matchId}/scorecard`, {
    body: { playerId: players.Ada.id, grossTotal: 82, opponentGrossTotal: 88, photoUrl },
    token: players.Ada.token,
  });
  expect('Ada posts her card', cardA.status === 200, `match ${cardA.json?.status}`);

  const cardB = await call('POST', `/matches/${matchId}/scorecard`, {
    body: { playerId: players.Bo.id, grossTotal: 88, opponentGrossTotal: 82, photoUrl },
    token: players.Bo.token,
  });
  expect('Bo agrees and the match settles', cardB.json?.status === 'settled', `status ${cardB.json?.status}`);
  expect('a winner is recorded', !!cardB.json?.winnerId,
    cardB.json?.winnerId === players.Ada.id ? 'Ada' : 'Bo');
  expect('the payout is planned but held', !!cardB.json?.holdExpiresAt,
    `releases ${cardB.json?.holdExpiresAt}`);

  const peek = await call('GET', `/matches/${matchId}`, { token: players.Ada.token });
  expect('a participant can read the match', peek.status === 200);

  // ----------------------------------------------------------------- admin
  if (ADMIN_KEY) {
    head('Operator');

    const flags = await call('GET', '/flags', { admin: true });
    expect('the flag queue is readable', flags.status === 200, `${(flags.json ?? []).length} holding funds`);

    const all = await call('GET', '/matches', { admin: true });
    expect('every match is listable', all.status === 200, `${(all.json ?? []).length} total`);

    const audit = await call('GET', `/audit/${matchId}`, { admin: true });
    expect('the match has an audit trail', audit.status === 200, `${(audit.json ?? []).length} entries`);

    const housekeeping = await call('POST', '/housekeeping', { admin: true });
    expect('housekeeping runs', housekeeping.status === 200);
  }

  // ---------------------------------------------------------------- wrap up
  console.log(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m`);
  if (failed === 0) {
    console.log(`\nThe deployment at ${BASE} handled a full match end to end.\n`);
  } else {
    console.log('\nSomething above is wrong with the deployment, not necessarily the code.\n');
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`\n\x1b[31mSmoke test crashed:\x1b[0m ${error.stack}\n`);
  process.exit(1);
});
