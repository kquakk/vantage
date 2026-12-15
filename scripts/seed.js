#!/usr/bin/env node
const path = require('node:path');
const fs = require('node:fs');

const { Store } = require('../src/store');
const { VantageService } = require('../src/service');
const { runPeriod } = require('../src/rating-run');

/*
 * Drives the whole lifecycle end to end against a simulated field, which is the
 * quickest way to see ratings converge and course difficulty calibrate. Every
 * player starts at the default 1500 with no history, so any separation in the
 * final table was learned purely from results.
 */

const FIELD = [
  { name: 'Ada',    strokesOverPar: -1 },
  { name: 'Ben',    strokesOverPar: 2 },
  { name: 'Cora',   strokesOverPar: 4 },
  { name: 'Dev',    strokesOverPar: 5 },
  { name: 'Elena',  strokesOverPar: 7 },
  { name: 'Femi',   strokesOverPar: 9 },
  { name: 'Gus',    strokesOverPar: 11 },
  { name: 'Hana',   strokesOverPar: 14 },
];

const COURSES = [
  { name: 'Ridgeline National', totalPar: 72, trueDifficulty: 3 },
  { name: 'Marsh Creek Muni', totalPar: 71, trueDifficulty: -1 },
];

const WEEKS = 5;
const WAGER_CENTS = 1000;

function main() {
  const dataFile = path.join(__dirname, '..', 'data', 'seed.json');
  fs.rmSync(dataFile, { force: true });

  let clock = new Date('2026-04-06T12:00:00Z');
  const store = new Store(dataFile);
  const service = new VantageService({ store, now: () => clock });
  const rand = mulberry32(20260406);

  const players = FIELD.map((entry) => {
    const player = service.createPlayer({ displayName: entry.name });
    service.markVerified(player.id, { stripeAccountId: `acct_seed_${entry.name.toLowerCase()}` });
    return { ...entry, id: player.id };
  });

  const courses = COURSES.map((c) => ({ ...c, id: service.createCourse({ name: c.name, totalPar: c.totalPar }).id }));

  for (let week = 0; week < WEEKS; week += 1) {
    const pairs = shuffle(players.slice(), rand);
    const course = courses[week % courses.length];

    for (let i = 0; i + 1 < pairs.length; i += 2) {
      const [home, away] = [pairs[i], pairs[i + 1]];

      const challenge = service.createChallenge({
        creatorId: home.id,
        type: 'direct',
        opponentId: away.id,
        courseId: course.id,
        wagerAmountCents: WAGER_CENTS,
        format: 'net',
      });

      let match;
      try {
        match = service.acceptChallenge(challenge.id, away.id);
      } catch (e) {
        // Fairness gates legitimately reject some pairings once ratings spread.
        service.cancelChallenge(challenge.id, home.id);
        continue;
      }

      service.fundMatch(match.id, home.id, { paymentIntentId: `pi_${match.id}_a` });
      service.fundMatch(match.id, away.id, { paymentIntentId: `pi_${match.id}_b` });

      const grossHome = simulateRound(home, course, rand);
      const grossAway = simulateRound(away, course, rand);

      service.submitScorecard(match.id, {
        playerId: home.id,
        grossTotal: grossHome,
        opponentGrossTotal: grossAway,
        photoUrl: `https://cdn.example/card/${match.id}/a.jpg`,
      });
      service.submitScorecard(match.id, {
        playerId: away.id,
        grossTotal: grossAway,
        opponentGrossTotal: grossHome,
        photoUrl: `https://cdn.example/card/${match.id}/b.jpg`,
      });
    }

    // Past the 48-hour chargeback hold, then close the rating period.
    clock = new Date(clock.getTime() + 3 * 86400 * 1000);
    const { released, held } = service.releasePayouts({ includeFlagged: true });
    const period = runPeriod(store, { periodEnd: clock.toISOString() });

    console.log(
      `week ${week + 1} @ ${course.name}: ${period.matchesRated} rated, ` +
        `${released.length} paid out, ${held.length} held, ${period.flags.length} flag(s)`
    );

    clock = new Date(clock.getTime() + 4 * 86400 * 1000);
  }

  console.log('\nfinal ratings (true skill in parentheses — lower is better)');
  const table = players
    .map((p) => ({ ...p, ...service.getPlayer(p.id) }))
    .sort((a, b) => b.rating - a.rating);

  for (const p of table) {
    console.log(
      `  ${p.displayName.padEnd(6)} ${p.rating.toFixed(0).padStart(5)}  ` +
        `rd ${p.rd.toFixed(0).padStart(3)}  vol ${p.volatility.toFixed(4)}  ` +
        `${String(p.matchesPlayed).padStart(2)} matches   (${fmt(p.strokesOverPar)})`
    );
  }

  console.log('\ncourse calibration (true difficulty in parentheses)');
  for (const c of courses) {
    const stored = store.require('courses', c.id);
    console.log(
      `  ${stored.name.padEnd(20)} learned ${fmt(stored.difficultyParam)}  ` +
        `confidence ${String(stored.difficultyConfidence).padStart(2)} rounds  ` +
        `applied ${stored.isCalibrated ? 'yes' : 'no'}   (${fmt(c.trueDifficulty)})`
    );
  }

  const flags = service.openFlags();
  if (flags.length > 0) {
    console.log(`\n${flags.length} open integrity flag(s)`);
    for (const f of flags.slice(0, 10)) console.log(`  ${f.reason} — ${f.detail}`);
  }

  console.log(`\nwrote ${dataFile}`);
}

/*
 * Gross score for one round: the player's true ability against the course's
 * true difficulty, plus shot-to-shot noise. Nothing here consults the rating,
 * so the engine has to discover ability from results alone.
 */
function simulateRound(player, course, rand) {
  const noise = (rand() + rand() + rand() - 1.5) * 4;
  return Math.round(course.totalPar + player.strokesOverPar + course.trueDifficulty + noise);
}

function shuffle(items, rand) {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function mulberry32(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fmt = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;

main();
