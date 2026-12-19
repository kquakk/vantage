const crypto = require('node:crypto');
const { newId } = require('./store');

/*
 * Device tokens.
 *
 * The HTTP layer was built for one caller — a Bubble backend holding a shared
 * secret — and a shared secret is a sound credential for a server. It is not
 * one for a phone. An app binary is readable, so a key shipped inside it is a
 * key every user has, and with it any user could fund, score or dispute a
 * match as anybody else. The API has no notion of "who is calling", only "is
 * this call allowed at all", so there is nothing underneath the key to stop
 * them.
 *
 * So the native client gets its own kind of credential: a token minted per
 * device at registration, bound to exactly one player. Routes that act on a
 * player's behalf then check that the acting id matches the token's, which is
 * the check the shared key can never make.
 *
 * Only the SHA-256 of a token is stored. A leaked data file therefore yields
 * no usable credentials, which matters more here than usual because the store
 * is a single JSON document on a mounted volume.
 */

const TOKEN_PREFIX = 'vtk';
// How stale `lastSeenAt` may get before a touch is written through.
const TOUCH_PERSIST_MS = 60_000;
const TOKEN_BYTES = 32;

function mintToken() {
  return `${TOKEN_PREFIX}_${crypto.randomBytes(TOKEN_BYTES).toString('hex')}`;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/*
 * Pulls a bearer token off the request. Accepts the `Authorization: Bearer`
 * form and nothing else — an `x-player-token` header would be tempting but it
 * invites the token into query strings and proxy logs by association.
 */
function bearerFrom(req) {
  const header = req.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

class TokenStore {
  constructor(store, now = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  /*
   * Issues a token for a player. A player may hold several — one per device —
   * and revoking one leaves the others working, which is the behaviour a user
   * expects from "sign out on my old phone".
   */
  issue(playerId, { deviceName = null } = {}) {
    const token = mintToken();
    const record = {
      id: newId('dvt'),
      playerId,
      tokenHash: hashToken(token),
      deviceName,
      createdAt: this.now().toISOString(),
      lastSeenAt: this.now().toISOString(),
      revokedAt: null,
    };
    this.store.put('deviceTokens', record);
    return { token, record };
  }

  /*
   * Resolves a presented token to a player id, or null. Comparison is on the
   * hash, so it is already fixed-length; `timingSafeEqual` over the hex keeps
   * the lookup from leaking which prefix was close.
   */
  resolve(token) {
    if (typeof token !== 'string' || !token.startsWith(`${TOKEN_PREFIX}_`)) return null;
    const presented = Buffer.from(hashToken(token));

    for (const record of this.store.all('deviceTokens')) {
      if (record.revokedAt) continue;
      const stored = Buffer.from(record.tokenHash);
      if (stored.length !== presented.length) continue;
      if (!crypto.timingSafeEqual(stored, presented)) continue;
      return record;
    }
    return null;
  }

  /*
   * Records that a device was seen.
   *
   * `put` serialises and rewrites the ENTIRE store, and this runs on every
   * authenticated request, so persisting each touch made one JSON dump of
   * the whole database the cost of one GET — a ceiling of roughly ninety
   * requests a second that falls as the store grows, and that anyone can
   * push down by registering accounts.
   *
   * `lastSeenAt` is operational detail, not money, so it is kept in memory
   * and flushed at most once a minute per device. Losing up to a minute of
   * it on a crash costs nothing.
   */
  touch(record) {
    const now = this.now();
    const previous = record.lastSeenAt ? Date.parse(record.lastSeenAt) : 0;
    record.lastSeenAt = now.toISOString();
    if (!Number.isFinite(previous) || now.getTime() - previous >= TOUCH_PERSIST_MS) {
      this.store.put('deviceTokens', record);
    }
    return record;
  }

  revoke(tokenRecordId) {
    const record = this.store.get('deviceTokens', tokenRecordId);
    if (!record || record.revokedAt) return null;
    record.revokedAt = this.now().toISOString();
    this.store.put('deviceTokens', record);
    return record;
  }

  revokeAllFor(playerId) {
    const revoked = [];
    for (const record of this.store.find('deviceTokens', (t) => t.playerId === playerId && !t.revokedAt)) {
      record.revokedAt = this.now().toISOString();
      this.store.put('deviceTokens', record);
      revoked.push(record.id);
    }
    return revoked;
  }

  listFor(playerId) {
    return this.store
      .find('deviceTokens', (t) => t.playerId === playerId)
      .map(({ tokenHash, ...rest }) => rest);
  }
}

module.exports = { TokenStore, mintToken, hashToken, bearerFrom, TOKEN_PREFIX };
