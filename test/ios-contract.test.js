const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../api/server');
const { Store } = require('../src/store');
const { VantageService } = require('../src/service');
const { parseSwiftModels, checkPayload, unreadKeys } = require('./support/swift-models');

/*
 * The iOS app's wire contract.
 *
 * There is no Swift toolchain on the machine this was built on, so the app's
 * Codable structs cannot be type-checked against anything by a compiler. This
 * file is what stands in for one: it drives the real service through a whole
 * match — registration, escrow, two cards, a dispute, adjudication, a payout
 * run, a rating period — captures every response, and checks each one against
 * the structs the app will actually decode it with.
 *
 * A failure here is a blank screen on a device, so the assertions are strict:
 * a property the app declares non-optional must never arrive null, and an Int
 * must never arrive as a fraction.
 */

const MODELS = path.join(__dirname, '..', 'ios', 'Vantage', 'Models', 'Models.swift');

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, 9)]);

/*
 * One controllable clock for the whole run. The payout hold is 48 hours and
 * the review window is defined against it, so several of the states below
 * are unreachable without moving time forward deliberately.
 */
function makeClock(start = new Date('2026-04-01T09:00:00.000Z')) {
  let current = start;
  return {
    now: () => current,
    advanceHours(hours) {
      current = new Date(current.getTime() + hours * 3600 * 1000);
      return current;
    },
  };
}

async function withApp(run) {
  const clock = makeClock();
  const service = new VantageService({ store: new Store(), now: clock.now });
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantage-contract-'));
  const server = createApp({ service, apiKey: null, adminKey: 'admin', uploadDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, p, { body, token, admin } = {}) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(admin ? { 'x-api-key': 'admin' } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    if (res.status >= 400) {
      throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(json)}`);
    }
    return json;
  };

  try {
    await run({ call, service, clock });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
}

/*
 * Walks a whole match from registration to payout and returns every response
 * along the way, labelled with the Swift struct the app decodes it into.
 */
async function captureLifecycle({ call, service, clock }) {
  const captured = [];
  const record = (typeName, payload, label) => {
    captured.push({ typeName, payload, label: label ?? typeName });
    return payload;
  };

  const health = record('HealthResponse', await call('GET', '/health'));

  const ada = record('RegistrationResponse', await call('POST', '/auth/register', {
    body: { displayName: 'Ada Whitfield', email: 'ada@example.com', deviceName: 'iPhone 16' },
  }), 'RegistrationResponse (ada)');
  const bo = await call('POST', '/auth/register', { body: { displayName: 'Bo Ferreira' } });
  const cass = await call('POST', '/auth/register', { body: { displayName: 'Cass Dunn' } });

  record('MeResponse', await call('GET', '/auth/me', { token: ada.token }));

  for (const device of await call('GET', '/auth/devices', { token: ada.token })) {
    record('Device', device);
  }

  // Verification is a webhook in production; here it is the same endpoint
  // called directly, which is exactly what the app's simulator does.
  for (const who of [ada, bo, cass]) {
    record('Player', await call('POST', `/players/${who.player.id}/verify`, {
      token: who.token,
      body: { stripeAccountId: 'acct_sim_contract' },
    }), 'Player (verified)');
  }

  for (const entry of await call('GET', '/players', { token: ada.token })) {
    record('Player', entry, 'Player (directory shape)');
  }

  const course = record('Course', await call('POST', '/courses', {
    token: ada.token,
    body: { name: 'Ridgeline National', totalPar: 72, placeId: 'place_ridgeline' },
  }));

  record('Assessment', await call('POST', '/matchmaking/preview', {
    token: ada.token,
    body: { playerAId: ada.player.id, playerBId: bo.player.id, format: 'net' },
  }), 'Assessment (preview)');

  record('Pricing', await call('GET', '/wager/quote?amountCents=2500', { token: ada.token }));

  const challenge = record('Challenge', await call('POST', '/challenges', {
    token: ada.token,
    body: {
      creatorId: ada.player.id,
      type: 'direct',
      opponentId: bo.player.id,
      courseId: course.id,
      wagerAmountCents: 2500,
      format: 'net',
      playByDate: '2026-04-10T12:00:00.000Z',
    },
  }));

  // An open listing as well, so the feed's `open` lane is exercised and so
  // there is something for the cancel path to use.
  const open = await call('POST', '/challenges', {
    token: cass.token,
    body: {
      creatorId: cass.player.id,
      type: 'open',
      courseId: course.id,
      wagerAmountCents: 1000,
      format: 'net',
      bandWidth: 300,
    },
  });

  const feed = record('ChallengeFeed', await call('GET', `/challenges?playerId=${bo.player.id}`, { token: bo.token }));
  for (const entry of [...feed.direct, ...feed.open]) record('FeedEntry', entry);
  assert.ok(feed.direct.length >= 1, 'the direct lane must have the challenge we just made');
  assert.ok(feed.open.length >= 1, 'the open lane must have the open listing');

  for (const entry of await call('GET', `/players/${ada.player.id}/challenges`, { token: ada.token })) {
    record('Challenge', entry, 'Challenge (outbox)');
  }

  const accepted = record('Match', await call('POST', `/challenges/${challenge.id}/accept`, {
    token: bo.token,
    body: { playerId: bo.player.id },
  }), 'Match (pending_funding)');
  assert.equal(accepted.status, 'pending_funding');
  assert.equal(accepted.fundedA, false);

  const half = record('Match', await call('POST', `/matches/${accepted.id}/fund`, {
    token: ada.token,
    body: { playerId: ada.player.id, paymentIntentId: 'pi_sim_a' },
  }), 'Match (one leg funded)');
  assert.equal(half.fundedA, true);
  assert.ok(half.escrowLegA, 'the funded leg must be mirrored flat');

  const live = record('Match', await call('POST', `/matches/${accepted.id}/fund`, {
    token: bo.token,
    body: { playerId: bo.player.id, paymentIntentId: 'pi_sim_b' },
  }), 'Match (live)');
  assert.equal(live.status, 'live');

  const upload = record('UploadResponse', await call('POST', '/uploads/scorecard', {
    token: ada.token,
    body: { data: JPEG.toString('base64') },
  }));

  const awaiting = record('Match', await call('POST', `/matches/${accepted.id}/scorecard`, {
    token: ada.token,
    body: {
      playerId: ada.player.id,
      grossTotal: 82,
      opponentGrossTotal: 85,
      holes: [4, 5, 4, 5, 4, 5, 4, 5, 4, 5, 4, 5, 4, 5, 4, 5, 4, 6],
      photoUrl: upload.url,
    },
  }), 'Match (awaiting_review)');
  assert.equal(awaiting.status, 'awaiting_review');
  assert.ok(awaiting.scorecardA, 'the submitted card must be mirrored flat');
  assert.equal(awaiting.scorecardB, null, 'the missing card must be an explicit null, not absent');

  const settled = record('Match', await call('POST', `/matches/${accepted.id}/scorecard`, {
    token: bo.token,
    body: { playerId: bo.player.id, grossTotal: 85, opponentGrossTotal: 82, photoUrl: upload.url },
  }), 'Match (settled)');
  assert.equal(settled.status, 'settled');
  assert.equal(settled.outcome, 'win');
  assert.equal(settled.reviewWindowOpen, true, 'the hold is still running');

  record('Match', await call('GET', `/matches/${accepted.id}`, { token: ada.token }), 'Match (GET settled)');

  for (const entry of await call('GET', `/players/${ada.player.id}/matches`, { token: ada.token })) {
    record('Match', entry, 'Match (list)');
  }

  // Contest it while the hold runs, then have an operator put a corrected
  // card back. Both states are only reachable in this order.
  const disputed = record('Match', await call('POST', `/matches/${accepted.id}/dispute`, {
    token: bo.token,
    body: { playerId: bo.player.id, note: '[The score is wrong] I had 83, not 85.' },
  }), 'Match (disputed by player)');
  assert.equal(disputed.status, 'disputed');
  assert.equal(disputed.disputeReason, 'player_contested');

  const readjudicated = record('Match', await call('POST', `/matches/${accepted.id}/resolve`, {
    admin: true,
    body: { grossScores: { [ada.player.id]: 82, [bo.player.id]: 83 }, note: 'Card photo agrees with Bo.' },
  }), 'Match (adjudicated)');
  assert.equal(readjudicated.status, 'settled');
  assert.equal(readjudicated.disputeResolution, 'adjudicated');

  // A second match that ends in a scorecard contradiction, so the
  // system-opened dispute and its discrepancy list are captured too.
  const mismatch = await runMismatch({ call, ada, bo, course });
  record('Match', mismatch, 'Match (system dispute)');
  assert.ok(mismatch.disputeDiscrepancies.length > 0);

  // A third that gets voided, so the refund plan shape is captured.
  const voided = await runVoid({ call, ada, cass, course });
  record('Match', voided, 'Match (voided with refund plan)');
  assert.ok(voided.payout, 'a voided match that was funded carries a refund plan');

  record('Challenge', await call('POST', `/challenges/${open.id}/cancel`, {
    token: cass.token,
    body: { playerId: cass.player.id },
  }), 'Challenge (cancelled)');

  for (const flag of await call('GET', '/flags?includeInfo=true', { admin: true })) {
    record('Flag', flag);
  }

  for (const entry of await call('GET', `/audit/${accepted.id}`, { admin: true })) {
    record('AuditEntry', entry);
  }

  // Past the hold, so the sweep has something to release.
  clock.advanceHours(72);

  record('PayoutRun', await call('POST', '/payouts/release', {
    admin: true,
    body: { includeFlagged: true },
  }));

  record('HousekeepingRun', await call('POST', '/housekeeping', { admin: true, body: {} }));

  record('RatingPeriod', await call('POST', '/rating-periods', { admin: true, body: {} }));
  for (const period of await call('GET', '/rating-periods', { admin: true })) {
    record('RatingPeriod', period, 'RatingPeriod (list)');
  }

  record('Course', await call('GET', '/courses', { token: ada.token }).then((all) => all[0]), 'Course (after rating period)');

  assert.ok(health.tiers.length > 0);
  return captured;
}

async function runMismatch({ call, ada, bo, course }) {
  const challenge = await call('POST', '/challenges', {
    token: ada.token,
    body: {
      creatorId: ada.player.id,
      type: 'direct',
      opponentId: bo.player.id,
      courseId: course.id,
      wagerAmountCents: 1000,
      format: 'net',
    },
  });
  const match = await call('POST', `/challenges/${challenge.id}/accept`, {
    token: bo.token,
    body: { playerId: bo.player.id },
  });
  await call('POST', `/matches/${match.id}/fund`, {
    token: ada.token,
    body: { playerId: ada.player.id, paymentIntentId: 'pi_sim_c' },
  });
  await call('POST', `/matches/${match.id}/fund`, {
    token: bo.token,
    body: { playerId: bo.player.id, paymentIntentId: 'pi_sim_d' },
  });
  await call('POST', `/matches/${match.id}/scorecard`, {
    token: ada.token,
    body: { playerId: ada.player.id, grossTotal: 79, opponentGrossTotal: 88, photoUrl: '/uploads/x.jpg' },
  });
  return call('POST', `/matches/${match.id}/scorecard`, {
    token: bo.token,
    body: { playerId: bo.player.id, grossTotal: 80, opponentGrossTotal: 95, photoUrl: '/uploads/y.jpg' },
  });
}

async function runVoid({ call, ada, cass, course }) {
  const challenge = await call('POST', '/challenges', {
    token: ada.token,
    body: {
      creatorId: ada.player.id,
      type: 'direct',
      opponentId: cass.player.id,
      courseId: course.id,
      wagerAmountCents: 1000,
      format: 'gross',
    },
  });
  const match = await call('POST', `/challenges/${challenge.id}/accept`, {
    token: cass.token,
    body: { playerId: cass.player.id },
  });
  await call('POST', `/matches/${match.id}/fund`, {
    token: ada.token,
    body: { playerId: ada.player.id, paymentIntentId: 'pi_sim_e' },
  });
  await call('POST', `/matches/${match.id}/fund`, {
    token: cass.token,
    body: { playerId: cass.player.id, paymentIntentId: 'pi_sim_f' },
  });
  return call('POST', `/matches/${match.id}/void`, { admin: true, body: { reason: 'course_closed' } });
}

// ---------------------------------------------------------------- the tests

test('every response the app decodes matches the struct it decodes into', async () => {
  const types = parseSwiftModels(MODELS);

  await withApp(async (context) => {
    const captured = await captureLifecycle(context);
    assert.ok(captured.length > 30, `expected a full lifecycle, captured ${captured.length} responses`);

    const problems = [];
    for (const { typeName, payload, label } of captured) {
      if (Array.isArray(payload)) {
        payload.forEach((element, index) => {
          problems.push(...checkPayload({ types, typeName, payload: element, path: `${label}[${index}]` }));
        });
      } else {
        problems.push(...checkPayload({ types, typeName, payload, path: label }));
      }
    }

    assert.deepEqual(problems, [], `\n${problems.join('\n')}\n`);
  });
});

test('the app reads every state a match can reach', async () => {
  await withApp(async (context) => {
    const captured = await captureLifecycle(context);
    const seen = new Set(
      captured.filter((c) => c.typeName === 'Match').map((c) => c.payload.status)
    );

    for (const status of ['pending_funding', 'live', 'awaiting_review', 'disputed', 'settled', 'voided']) {
      assert.ok(seen.has(status), `the contract run never produced a ${status} match`);
    }
  });
});

test('nothing the service sends is silently dropped without a reason', async () => {
  const types = parseSwiftModels(MODELS);

  await withApp(async (context) => {
    const captured = await captureLifecycle(context);

    /*
     * Keys the app deliberately does not read, each for a stated reason:
     * the player-keyed originals are read through their flat mirrors, and
     * `result`, `escrow` and `scorecards` are the keyed forms of fields the
     * mirrors already expose. Anything NOT on this list that the app ignores
     * is a field somebody forgot, which is what this test is for.
     */
    const deliberate = new Set([
      // Internal bookkeeping: records that this match has already been
      // counted into both players' stake ladders, so a re-settlement after
      // a dispute does not count it again. Nothing on screen depends on it.
      'countedForLadder',
      'openingWinProbability',
      'ratingsAtAcceptance',
      'escrow',
      'scorecards',
      'result',
      'dispute',
      'winProbability',
      'limits',
      'detail',
      'tokenHash',
      'effectiveDifficulty',
      'isCalibrated',
      'periodEnd',
      'tau',
      'courses',
      'flags',
      'deltas',
      'matchIds',
      'matchesRated',
      'ranAt',
    ]);

    const surprises = new Map();
    for (const { typeName, payload } of captured) {
      const subjects = Array.isArray(payload) ? payload : [payload];
      for (const subject of subjects) {
        for (const key of unreadKeys({ types, typeName, payload: subject })) {
          if (deliberate.has(key)) continue;
          surprises.set(`${typeName}.${key}`, true);
        }
      }
    }

    assert.deepEqual(
      [...surprises.keys()],
      [],
      `the service sends these and the app reads none of them: ${[...surprises.keys()].join(', ')}`
    );
  });
});
