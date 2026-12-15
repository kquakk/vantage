#!/usr/bin/env node
const path = require('node:path');
const fs = require('node:fs');

const { Store } = require('../src/store');
const { VantageService } = require('../src/service');

/*
 * Hourly job. Expires stale listings, unsticks abandoned matches, and releases
 * payouts whose chargeback hold has lapsed. Takes a backup first, because
 * every action it performs moves money or state and the volume is the only
 * copy of any of it.
 */
const BACKUPS_TO_KEEP = 48;

function main() {
  const dataFile = process.env.VANTAGE_DATA_FILE ?? path.join(__dirname, '..', 'data', 'vantage.json');
  const store = new Store(dataFile);
  const service = new VantageService({ store });

  const backupDir = path.join(path.dirname(dataFile), 'backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  store.snapshot(path.join(backupDir, `vantage-${stamp}.json`));
  pruneBackups(backupDir);

  const result = service.runHousekeeping();

  report('expired challenges', result.expiredChallenges);
  report('cancelled (never funded)', result.abandoned.cancelled);
  report('voided (never played)', result.abandoned.voided);
  report('disputed (opponent never submitted)', result.abandoned.disputed);
  report('paid out', result.payouts.released);
  report('held back', result.payouts.held);

  const total = Object.values(result.abandoned).flat().length + result.expiredChallenges.length;
  if (total === 0 && result.payouts.released.length === 0) {
    console.log('[housekeeping] nothing to do');
  }
}

/*
 * Entries are whole match objects, except expiredChallenges (ids) and
 * payouts.held ({ matchId, reason }). Print the id either way, and the money
 * alongside it where a plan was attached, since that is the part an operator
 * is actually checking against Stripe.
 */
function report(label, entries) {
  if (!entries || entries.length === 0) return;
  console.log(`[housekeeping] ${label}: ${entries.length}`);
  for (const entry of entries) {
    if (typeof entry === 'string') {
      console.log(`    ${entry}`);
      continue;
    }
    const id = entry.id ?? entry.matchId;
    const cents = (entry.payout?.transfers ?? []).reduce((sum, t) => sum + t.amountCents, 0);
    const money = '$' + (cents / 100).toFixed(2);
    const suffix = cents > 0 ? `  ${money}` : entry.reason ? `  ${entry.reason}` : '';
    console.log(`    ${id}${suffix}`);
  }
}

function pruneBackups(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('vantage-') && f.endsWith('.json'))
    .sort();
  for (const stale of files.slice(0, Math.max(0, files.length - BACKUPS_TO_KEEP))) {
    fs.rmSync(path.join(dir, stale));
  }
}

main();
