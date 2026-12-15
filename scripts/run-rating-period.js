#!/usr/bin/env node
const path = require('node:path');
const { Store } = require('../src/store');
const { runPeriod, ratableMatches } = require('../src/rating-run');

/*
 * Intended to run on a schedule (weekly is the usual cadence). Glicko-2 needs
 * a reasonable number of results per player per period to behave, so running it
 * too often produces jumpier ratings than running it too rarely.
 */
function main() {
  const dataFile = process.env.VANTAGE_DATA_FILE ?? path.join(__dirname, '..', 'data', 'vantage.json');
  const store = new Store(dataFile);

  const pending = ratableMatches(store);
  if (pending.length === 0) {
    console.log('[rating-period] no unrated matches — nothing to do');
    return;
  }

  const periodEnd = process.argv[2] ?? new Date().toISOString();
  const record = runPeriod(store, { periodEnd });

  console.log(`[rating-period] ${record.id} rated ${record.matchesRated} match(es) as of ${record.periodEnd}`);

  const moved = record.deltas
    .filter((d) => d.matchesInPeriod > 0)
    .sort((a, b) => Math.abs(b.after.rating - b.before.rating) - Math.abs(a.after.rating - a.before.rating));

  for (const d of moved) {
    const delta = d.after.rating - d.before.rating;
    console.log(
      `  ${d.playerId}  ${d.before.rating.toFixed(0)} -> ${d.after.rating.toFixed(0)} ` +
        `(${delta >= 0 ? '+' : ''}${delta.toFixed(1)}, rd ${d.after.rd.toFixed(0)}, ${d.matchesInPeriod} match(es))`
    );
  }

  const calibrated = record.courses.filter((c) => c.isActive);
  if (calibrated.length > 0) {
    console.log('[rating-period] calibrated courses:');
    for (const c of calibrated) {
      console.log(`  ${c.id}  difficulty ${c.effectiveDifficulty >= 0 ? '+' : ''}${c.effectiveDifficulty} (${c.difficultyConfidence} rounds)`);
    }
  }

  if (record.flags.length > 0) {
    console.log(`[rating-period] ${record.flags.length} flag(s) raised:`);
    for (const f of record.flags) console.log(`  ${f.severity.toUpperCase()} ${f.reason} — ${f.detail}`);
  }
}

main();
