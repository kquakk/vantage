const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const COLLECTIONS = [
  'players',
  'courses',
  'challenges',
  'matches',
  'ratingPeriods',
  'auditLog',
  'deviceTokens',
  'uploads',
];

const LABELS = {
  players: 'player',
  courses: 'course',
  challenges: 'challenge',
  matches: 'match',
  ratingPeriods: 'rating period',
  auditLog: 'audit entry',
  deviceTokens: 'device token',
  uploads: 'upload',
};

function emptyData() {
  const data = {};
  for (const name of COLLECTIONS) data[name] = {};
  return data;
}

/*
 * Keyed JSON document store. The whole file is rewritten on save, which is fine
 * at MVP volume and keeps the swap to Postgres a single-module change.
 */
class Store {
  constructor(filePath = null) {
    this.filePath = filePath;
    this.data = emptyData();
    if (filePath && fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      for (const name of COLLECTIONS) {
        if (parsed[name]) this.data[name] = parsed[name];
      }
    }
  }

  get(collection, id) {
    return this.data[collection][id] ?? null;
  }

  require(collection, id) {
    const found = this.get(collection, id);
    if (!found) {
      const err = new Error(`${LABELS[collection] ?? collection} not found: ${id}`);
      err.code = 'NOT_FOUND';
      err.status = 404;
      throw err;
    }
    return found;
  }

  all(collection) {
    return Object.values(this.data[collection]);
  }

  find(collection, predicate) {
    return this.all(collection).filter(predicate);
  }

  put(collection, record) {
    this.data[collection][record.id] = record;
    this.save();
    return record;
  }

  /*
   * Written to a sibling temp file and renamed, because rename is atomic on
   * both NTFS and ext4. A crash mid-write would otherwise leave a truncated
   * JSON file and take every player, match and escrow record with it.
   */
  save() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data, null, 2));
    fs.renameSync(temp, this.filePath);
  }

  /*
   * Point-in-time copy for backups. The volume is the only place this data
   * exists, so a snapshot before each rating period is cheap insurance.
   */
  snapshot(destination) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, JSON.stringify(this.data, null, 2));
    return destination;
  }
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

module.exports = { Store, newId, COLLECTIONS };
