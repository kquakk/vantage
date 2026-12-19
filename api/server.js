const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { Store } = require('../src/store');
const { VantageService, publicPlayer } = require('../src/service');
const { TokenStore, bearerFrom } = require('../src/auth');
const { runPeriod } = require('../src/rating-run');
const { assessPairing } = require('../src/matchmaking');
const { quote, TIERS_CENTS, maxWagerFor } = require('../src/wager');
const { presentMatch, presentAssessment, presentFeedEntry, presentPayouts } = require('../src/present');

const MAX_BODY_BYTES = 1_000_000;

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 120;

// Registration is the one route an unauthenticated stranger can reach, so it
// gets a far tighter budget than the authenticated API.
const REGISTER_LIMIT_WINDOW_MS = 3_600_000;
const REGISTER_LIMIT_MAX = 10;

const UPLOAD_ID_PATTERN = /^[a-f0-9]{32}$/;
const MAX_UPLOAD_BYTES = 700_000;

/*
 * Fixed-window counter, in memory. Single-process only — which matches the
 * store, so it is not the thing that breaks first when this scales out. It
 * exists to blunt runaway retries and casual scraping, not to stop a
 * determined attacker.
 */
function createRateLimiter({ windowMs = RATE_LIMIT_WINDOW_MS, max = RATE_LIMIT_MAX_REQUESTS } = {}) {
  const windows = new Map();

  return function check(key, now = Date.now()) {
    const existing = windows.get(key);

    if (!existing || now >= existing.resetAt) {
      windows.set(key, { count: 1, resetAt: now + windowMs });
      // Drop windows that have aged out so the map cannot grow without bound.
      if (windows.size > 10_000) {
        for (const [k, v] of windows) if (now >= v.resetAt) windows.delete(k);
      }
      return { allowed: true, remaining: max - 1, resetAt: now + windowMs };
    }

    existing.count += 1;
    return {
      allowed: existing.count <= max,
      remaining: Math.max(0, max - existing.count),
      resetAt: existing.resetAt,
      retryAfterSeconds: Math.ceil((existing.resetAt - now) / 1000),
    };
  };
}

function createApp({
  service,
  apiKey,
  adminKey,
  rateLimit = createRateLimiter(),
  registerLimit = createRateLimiter({ windowMs: REGISTER_LIMIT_WINDOW_MS, max: REGISTER_LIMIT_MAX }),
  tokens = new TokenStore(service.store, service.now),
  uploadDir = null,
} = {}) {
  const routes = [];

  /*
   * `opts.actor` names the player a call claims to be acting as, read off the
   * request. When the caller authenticated with a device token, that name is
   * checked against the token's owner — which is the whole point of having
   * tokens. When the caller authenticated with the shared server key there is
   * no owner to check against and the field is ignored, so Bubble's backend
   * workflows behave exactly as they did before.
   */
  const route = (method, pattern, handler, opts = {}) =>
    routes.push({
      method,
      ...compile(pattern),
      handler,
      admin: opts.admin === true,
      open: opts.open === true,
      anon: opts.anon === true,
      actor: opts.actor ?? null,
      raw: opts.raw === true,
    });

  /*
   * Read the clock off the service rather than the wall. `reviewWindowOpen` is
   * a prediction about what `disputeMatch` will allow, and the two have to be
   * looking at the same time for that prediction to hold — otherwise a test or
   * a backfill running on an injected clock reports a window that the service
   * disagrees about.
   */
  const view = (match) => presentMatch(match, { now: service.now().getTime() });

  const byParamId = (ctx) => ctx.params.id;
  const byBodyPlayer = (ctx) => ctx.body?.playerId ?? null;

  // ------------------------------------------------------------------ public

  // Unauthenticated so load balancers and uptime checks can reach it.
  route('GET', '/health', () => ({ ok: true, tiers: TIERS_CENTS }), { open: true });

  // -------------------------------------------------------------------- auth

  /*
   * Registration mints the account and its first device token in one call.
   * The token IS the account from the client's point of view: there is no
   * password to recover with, so losing every device means losing access and
   * needing an operator. That is a deliberate MVP trade — a password store
   * and a mail flow are more risk than they are worth before launch — and it
   * is why the token is written to the Keychain and never to disk in clear.
   */
  route('POST', '/auth/register', (ctx) => {
    const player = service.createPlayer(ctx.body ?? {});
    const { token, record } = tokens.issue(player.id, { deviceName: ctx.body?.deviceName ?? null });
    service.audit({ actorId: player.id, action: 'auth.registered', subject: player.id, detail: { deviceId: record.id } });
    return { player: service.getPlayer(player.id), token, device: stripHash(record) };
  }, { anon: true });

  route('GET', '/auth/me', (ctx) => {
    if (!ctx.actorId) throw unauthorised('This route requires a device token');
    return { player: service.getPlayer(ctx.actorId), device: stripHash(ctx.device) };
  });

  route('GET', '/auth/devices', (ctx) => {
    if (!ctx.actorId) throw unauthorised('This route requires a device token');
    return tokens.listFor(ctx.actorId);
  });

  route('POST', '/auth/logout', (ctx) => {
    if (!ctx.device) throw unauthorised('This route requires a device token');
    tokens.revoke(ctx.device.id);
    service.audit({ actorId: ctx.actorId, action: 'auth.logout', subject: ctx.actorId });
    return { ok: true };
  });

  /*
   * Revoking one device other than the one calling — the path that exists
   * for "I lost my phone". Actor-scoped: the token resolves to a player,
   * and only that player's own device records are revocable.
   */
  route('POST', '/auth/devices/:id/revoke', (ctx) => {
    if (!ctx.actorId) throw unauthorised('This route requires a device token');
    const record = service.store.get('deviceTokens', ctx.params.id);
    if (!record || record.playerId !== ctx.actorId) throw notFound('Device not found');
    tokens.revoke(record.id);
    service.audit({ actorId: ctx.actorId, action: 'auth.device_revoked', subject: ctx.actorId });
    return { ok: true, revoked: record.id };
  });

  /*
   * The operator's equivalent, for a token known to be compromised when the
   * holder cannot reach it themselves.
   */
  route('POST', '/players/:id/revoke-tokens', (ctx) => {
    const player = service.store.require('players', ctx.params.id);
    const revoked = tokens.revokeAllFor(player.id);
    service.audit({ action: 'auth.tokens_revoked', subject: player.id, detail: { revoked } });
    return { ok: true, revoked };
  }, { admin: true });

  // ----------------------------------------------------------------- players

  route('POST', '/players', (ctx) => service.createPlayer(ctx.body));

  /*
   * Self reads the whole record; everyone else reads the directory shape. A
   * shared-key caller is the Bubble backend acting for the platform, so it
   * keeps the full view it has always had.
   */
  route('GET', '/players/:id', (ctx) => {
    const player = service.getPlayer(ctx.params.id);
    if (ctx.actorId && ctx.actorId !== ctx.params.id) return publicPlayer(player);
    return player;
  });

  route('GET', '/players', (ctx) =>
    service.directory({
      query: ctx.query.get('q'),
      excludeId: ctx.query.get('excludeId') ?? ctx.actorId,
      limit: Number(ctx.query.get('limit') ?? 50),
    })
  );

  /*
   * Verification and funding are the two routes that decide whether money
   * is owed and where it goes. While payments are simulated a player may
   * drive them for their own account, which is what makes the MVP usable
   * without Stripe. The moment VANTAGE_SIMULATED_PAYMENTS=0 says the ids are
   * real, both move to the operator/webhook tier — a device token must never
   * be able to assert "I am verified, pay me here" against live money.
   */
  const moneyIsReal = !service.simulatedPayments;

  route('POST', '/players/:id/verify', (ctx) => service.markVerified(ctx.params.id, ctx.body), {
    actor: byParamId,
    admin: moneyIsReal,
  });

  route('GET', '/players/:id/matches', (ctx) => service.listPlayerMatches(ctx.params.id).map(view), {
    actor: byParamId,
  });

  route('GET', '/players/:id/challenges', (ctx) => service.listPlayerChallenges(ctx.params.id), {
    actor: byParamId,
  });

  // ----------------------------------------------------------------- courses

  route('GET', '/courses', () => service.store.all('courses'));
  route('POST', '/courses', (ctx) => service.createCourse(ctx.body));

  // -------------------------------------------------------------- challenges

  route('POST', '/challenges', (ctx) => service.createChallenge(ctx.body), {
    actor: (ctx) => ctx.body?.creatorId ?? null,
  });

  route('GET', '/challenges', (ctx) => {
    const playerId = ctx.query.get('playerId');
    if (!playerId) throw badRequest('playerId query parameter is required');
    const feed = service.listOpenChallenges(playerId);
    return {
      direct: feed.direct.map((entry) => presentFeedEntry(entry, playerId)),
      open: feed.open.map((entry) => presentFeedEntry(entry, playerId)),
    };
  }, { actor: (ctx) => ctx.query.get('playerId') });

  route('POST', '/challenges/:id/accept', (ctx) =>
    view(service.acceptChallenge(ctx.params.id, ctx.body.playerId)), { actor: byBodyPlayer });

  route('POST', '/challenges/:id/cancel', (ctx) =>
    service.cancelChallenge(ctx.params.id, ctx.body.playerId), { actor: byBodyPlayer });

  // ----------------------------------------------------------------- matches

  route('GET', '/matches/:id', (ctx) => {
    const match = service.store.require('matches', ctx.params.id);
    /*
     * A match is between two people and nobody else. The id is unguessable,
     * but "unguessable" is not an access rule, and a token tells us exactly
     * who is asking — so use it.
     */
    if (ctx.actorId && ctx.actorId !== match.playerAId && ctx.actorId !== match.playerBId) {
      throw forbidden(`Player ${ctx.actorId} is not in match ${match.id}`);
    }
    return view(match);
  });

  route('POST', '/matches/:id/fund', (ctx) =>
    view(service.fundMatch(ctx.params.id, ctx.body.playerId, ctx.body)),
    { actor: byBodyPlayer, admin: moneyIsReal });

  route('POST', '/matches/:id/scorecard', (ctx) =>
    view(service.submitScorecard(ctx.params.id, ctx.body)), { actor: byBodyPlayer });

  route('POST', '/matches/:id/dispute', (ctx) =>
    view(service.disputeMatch(ctx.params.id, ctx.body.playerId, ctx.body.note)), { actor: byBodyPlayer });

  // ------------------------------------------------------------- matchmaking

  route('POST', '/matchmaking/preview', (ctx) => {
    const playerA = service.store.require('players', ctx.body.playerAId);
    const playerB = service.store.require('players', ctx.body.playerBId);
    const limits = { [playerA.id]: maxWagerFor(playerA), [playerB.id]: maxWagerFor(playerB) };
    return presentAssessment(
      { ...assessPairing({ playerA, playerB, format: ctx.body.format ?? 'net' }), limits },
      { playerAId: playerA.id, playerBId: playerB.id, limits }
    );
  }, { actor: (ctx) => ctx.body?.playerAId ?? null });

  route('GET', '/wager/quote', (ctx) => quote(Number(ctx.query.get('amountCents'))));

  // ----------------------------------------------------------------- uploads

  /*
   * Scorecard photos. A submission is not accepted without one, so there has
   * to be somewhere to put it; this is the smallest thing that works, not a
   * media pipeline. Bytes arrive base64 in the JSON body, are checked for a
   * JPEG magic number rather than trusted by extension, and land under a
   * random name. Reads require a credential, because a scorecard photograph
   * shows a person's handwriting, their playing partner and often the club.
   */
  route('POST', '/uploads/scorecard', (ctx) => {
    if (!uploadDir) throw badRequest('Uploads are not configured on this server');
    const bytes = decodeJpeg(ctx.body?.data);
    const id = crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(path.join(uploadDir, `${id}.jpg`), bytes);
    /*
     * Record who uploaded it. Without an owner the only thing protecting a
     * photo was the id being unguessable — and that id travels in
     * `photoUrl`, which the opponent, the shared-key holder and anyone
     * reading the match can see.
     */
    service.store.put('uploads', {
      id,
      ownerId: ctx.actorId ?? null,
      bytes: bytes.length,
      createdAt: service.nowIso(),
    });
    return { id, url: `/uploads/${id}.jpg`, bytes: bytes.length };
  });

  route('GET', '/uploads/:id.jpg', (ctx) => {
    if (!uploadDir) throw notFound('Not found');
    const id = ctx.params.id;
    // Validate the shape rather than sanitising the string: anything that is
    // not 32 hex characters cannot name a file we wrote, traversal included.
    if (!UPLOAD_ID_PATTERN.test(id)) throw notFound('Not found');
    const file = path.join(uploadDir, `${id}.jpg`);
    if (!fs.existsSync(file)) throw notFound('Not found');

    /*
     * A device token may read its own uploads and those of anyone it has
     * shared a match with — which is exactly the set of photos it has a
     * reason to see. A shared or admin key has no actor and keeps the
     * unrestricted view Bubble's workflows rely on. 404 rather than 403 so
     * the endpoint does not confirm which ids exist.
     */
    if (ctx.actorId) {
      const record = service.store.get('uploads', id);
      // Uploads predating this record have no owner; fall back to the old
      // behaviour for them rather than hiding history from its owner.
      if (record && record.ownerId && record.ownerId !== ctx.actorId) {
        const shared = service.store
          .find('matches', (m) => m.playerAId === ctx.actorId || m.playerBId === ctx.actorId)
          .some((m) => m.playerAId === record.ownerId || m.playerBId === record.ownerId);
        if (!shared) throw notFound('Not found');
      }
    }
    return {
      __raw: {
        status: 200,
        headers: {
          'content-type': 'image/jpeg',
          'cache-control': 'private, max-age=86400',
          // The magic-byte check on upload only inspects the first three
          // bytes, so a file can be a valid JPEG header followed by markup.
          // Refusing to let a browser re-interpret the type closes that off.
          'x-content-type-options': 'nosniff',
          'content-disposition': `inline; filename="${id}.jpg"`,
        },
        body: fs.readFileSync(file),
      },
    };
  }, { raw: true });

  // ------------------------------------------------------------------- admin

  route('POST', '/players/:id/suspend', (ctx) => {
    const player = service.suspendPlayer(ctx.params.id, ctx.body.reason);
    /*
     * Suspension previously left every device token live, relying on the
     * per-request status gate alone. That gate only covers non-GET, so a
     * suspended account kept full read access — and, more to the point, a
     * suspension is usually a response to the credential being abused.
     * Revoking forces a re-authentication that the operator controls.
     */
    const revoked = tokens.revokeAllFor(player.id);
    return { ...player, tokensRevoked: revoked };
  }, { admin: true });
  route('POST', '/matches/:id/resolve', (ctx) => view(service.resolveDispute(ctx.params.id, ctx.body)), {
    admin: true,
  });
  route('POST', '/matches/:id/void', (ctx) => view(service.voidMatch(ctx.params.id, ctx.body.reason)), {
    admin: true,
  });
  route('POST', '/payouts/release', (ctx) => presentPayouts(service.releasePayouts(ctx.body ?? {}), view), {
    admin: true,
  });
  route('POST', '/housekeeping', () => {
    const result = service.runHousekeeping();
    return {
      ...result,
      abandoned: {
        cancelled: result.abandoned.cancelled.map(view),
        voided: result.abandoned.voided.map(view),
        disputed: result.abandoned.disputed.map(view),
      },
      payouts: presentPayouts(result.payouts, view),
    };
  }, { admin: true });
  route('POST', '/rating-periods', (ctx) => runPeriod(service.store, ctx.body ?? {}), { admin: true });
  route('GET', '/rating-periods', () => service.store.all('ratingPeriods'), { admin: true });
  route('GET', '/flags', (ctx) =>
    service.openFlags({ includeInfo: ctx.query.get('includeInfo') === 'true' }), { admin: true });
  route('GET', '/matches', () => service.store.all('matches').map(view), { admin: true });
  route('GET', '/audit/:subject', (ctx) => service.auditTrail(ctx.params.subject), { admin: true });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const match = routes.find((r) => r.method === req.method && r.regex.test(url.pathname));

      if (!match) return send(res, 404, { error: 'Not found', code: 'NOT_FOUND' });

      if (!match.open) {
        const verdict = rateLimit(clientKey(req, apiKey, adminKey));
        if (!verdict.allowed) {
          res.setHeader('retry-after', String(verdict.retryAfterSeconds));
          return send(res, 429, {
            error: `Rate limit exceeded; retry in ${verdict.retryAfterSeconds}s`,
            code: 'RATE_LIMITED',
          });
        }
      }

      if (match.anon) {
        const verdict = registerLimit(`anon:${clientIp(req)}`);
        if (!verdict.allowed) {
          res.setHeader('retry-after', String(verdict.retryAfterSeconds));
          return send(res, 429, {
            error: `Too many accounts from this address; retry in ${verdict.retryAfterSeconds}s`,
            code: 'RATE_LIMITED',
          });
        }
      }

      /*
       * Three credentials, in descending privilege: the admin key, the shared
       * server key, and a device token. A device token never satisfies an
       * admin route — an operator console is not something a phone should be
       * able to reach by holding a player's credential.
       */
      let actorId = null;
      let device = null;

      /*
       * Fail closed. An earlier version only enforced a key when one was
       * configured, so an unset VANTAGE_ADMIN_KEY turned the operator
       * routes — and, because no credential resolved, every per-route
       * ownership check with them — into open endpoints. A missing
       * environment variable is an ordinary deploy accident, so it must
       * deny rather than permit. `createServer` below refuses to start
       * without both keys; this is the second line of that defence.
       */
      if (match.admin) {
        if (!adminKey || !authorised(req, adminKey)) {
          return send(res, 401, { error: 'Unauthorised', code: 'UNAUTHORISED' });
        }
      } else if (!match.open) {
        const presentedKey = apiKey && authorised(req, apiKey);
        const presentedAdmin = adminKey && authorised(req, adminKey);
        if (!presentedKey && !presentedAdmin) {
          const resolved = tokens.resolve(bearerFrom(req));
          if (resolved) {
            device = tokens.touch(resolved);
            actorId = resolved.playerId;
          } else if (!match.anon) {
            return send(res, 401, { error: 'Unauthorised', code: 'UNAUTHORISED' });
          }
        }
      }

      /*
       * A suspended account keeps its token — revoking it would lock the
       * player out of the match history they may be disputing — but it stops
       * being able to act. The wager ceiling already refuses new money; this
       * closes the rest.
       */
      if (actorId) {
        const actor = service.store.get('players', actorId);
        if (actor && actor.status !== 'active' && req.method !== 'GET') {
          return send(res, 403, {
            error: `Account ${actorId} is ${actor.status} and cannot act`,
            code: 'FORBIDDEN',
          });
        }
      }

      const groups = url.pathname.match(match.regex).slice(1);
      const params = Object.fromEntries(match.keys.map((k, i) => [k, decodeURIComponent(groups[i])]));
      const body = req.method === 'GET' ? {} : await readJson(req);

      const ctx = { params, body, query: url.searchParams, req, actorId, device };

      if (actorId && match.actor) {
        const claimed = match.actor(ctx);
        if (claimed && claimed !== actorId) {
          return send(res, 403, {
            error: `This credential acts for ${actorId}, not ${claimed}`,
            code: 'FORBIDDEN',
          });
        }
      }

      const result = await match.handler(ctx);

      if (result && result.__raw) {
        const { status, headers, body: raw } = result.__raw;
        res.writeHead(status, headers);
        return res.end(raw);
      }

      send(res, 200, result ?? { ok: true });
    } catch (e) {
      const status = e.status ?? (e.code === 'NOT_FOUND' ? 404 : STATUS_BY_CODE[e.code] ?? 400);
      send(res, status, { error: e.message, code: e.code ?? 'ERROR' });
    }
  });

  return server;
}

const STATUS_BY_CODE = {
  NOT_ELIGIBLE: 403,
  LIMIT_EXCEEDED: 422,
  INVALID_TIER: 422,
  ILLEGAL_TRANSITION: 409,
  CONFLICT: 409,
  PAIRING_REJECTED: 409,
  INTEGRITY_BLOCK: 409,
  CHALLENGE_EXPIRED: 409,
  REVIEW_WINDOW_CLOSED: 409,
  OUTSIDE_BAND: 409,
  ALREADY_SUBMITTED: 409,
  RATE_LIMITED: 429,
  UNAUTHORISED: 401,
  FORBIDDEN: 403,
};

const stripHash = (record) => {
  if (!record) return null;
  const { tokenHash, ...rest } = record;
  return rest;
};

/*
 * Base64 in, JPEG bytes out. The magic number is checked because the only
 * thing an extension or a declared content type proves is what the uploader
 * wanted us to believe.
 */
function decodeJpeg(data) {
  if (typeof data !== 'string' || data.length === 0) throw badRequest('data must be a base64 string');
  const cleaned = data.replace(/^data:image\/jpeg;base64,/, '');
  let bytes;
  try {
    bytes = Buffer.from(cleaned, 'base64');
  } catch {
    throw badRequest('data is not valid base64');
  }
  if (bytes.length === 0) throw badRequest('data decoded to zero bytes');
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw badRequest(`Image is ${bytes.length} bytes; the limit is ${MAX_UPLOAD_BYTES}`);
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw badRequest('Only JPEG images are accepted');
  }
  return bytes;
}

/*
 * Turns "/matches/:id/fund" into a regex plus the ordered param names.
 */
function compile(pattern) {
  const keys = [];
  const regex = new RegExp(
    `^${pattern
      .replace(/\./g, '\\.')
      .replace(/:([A-Za-z]+)/g, (_, key) => {
        keys.push(key);
        return '([^/]+?)';
      })}/?$`
  );
  return { regex, keys };
}

/*
 * Bubble calls from a handful of server IPs with one shared key, so the key is
 * the useful bucket. A device token buckets per device for the same reason,
 * and the socket address is the fallback for unkeyed traffic.
 */
function clientKey(req, apiKey, adminKey) {
  /*
   * Only a *valid* key earns its own bucket. Bucketing on whatever the
   * caller presented meant a fresh `x-api-key` per request landed in a
   * fresh bucket while the real credential rode along in the bearer
   * header — which switched the limiter off entirely for anyone who
   * noticed.
   */
  if (apiKey && authorised(req, apiKey)) return 'key:shared';
  if (adminKey && authorised(req, adminKey)) return 'key:admin';
  const bearer = bearerFrom(req);
  if (bearer) {
    return `tok:${crypto.createHash('sha256').update(bearer).digest('hex').slice(0, 16)}`;
  }
  return `ip:${clientIp(req)}`;
}

/*
 * The socket address behind a platform proxy is the proxy, so every
 * unauthenticated caller shares one bucket — which caps registration
 * globally while protecting nobody individually. VANTAGE_PROXY_HOPS says how
 * many proxies sit in front of this process; the entry that many from the
 * right is the furthest one the chain can vouch for. Anything to the left of
 * it is caller-supplied and must not be trusted.
 */
const PROXY_HOPS = Math.max(0, Number.parseInt(process.env.VANTAGE_PROXY_HOPS ?? '0', 10) || 0);

function clientIp(req) {
  const direct = req.socket.remoteAddress ?? 'unknown';
  if (PROXY_HOPS === 0) return direct;
  const header = req.headers['x-forwarded-for'];
  if (typeof header !== 'string') return direct;
  const hops = header.split(',').map((part) => part.trim()).filter(Boolean);
  if (hops.length === 0) return direct;
  const index = hops.length - PROXY_HOPS;
  return hops[Math.max(0, index)] ?? direct;
}

function authorised(req, expected) {
  const presented = req.headers['x-api-key'];
  if (typeof presented !== 'string') return false;
  // Hash first so both sides are 32 bytes: comparing raw buffers has to
  // short-circuit on a length mismatch, which leaks the key's length.
  const a = crypto.createHash('sha256').update(presented).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        /*
         * Stop buffering, but do NOT tear the socket down here: destroying it
         * mid-request means the client sees a reset rather than the 413 that
         * tells it what went wrong. Nothing more is kept, so memory stays
         * bounded while the rest of the body drains, and Node closes the
         * connection itself once the response ends over an unread request.
         */
        reject(err('Request body too large', 'PAYLOAD_TOO_LARGE', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(badRequest('Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function err(message, code, status) {
  const e = new Error(message);
  e.code = code;
  e.status = status;
  return e;
}
const badRequest = (m) => err(m, 'BAD_REQUEST', 400);
const unauthorised = (m) => err(m, 'UNAUTHORISED', 401);
const forbidden = (m) => err(m, 'FORBIDDEN', 403);
const notFound = (m) => err(m, 'NOT_FOUND', 404);

module.exports = { createApp, createRateLimiter, RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS };

if (require.main === module) {
  const port = Number(process.env.PORT ?? 3000);
  const dataFile = process.env.VANTAGE_DATA_FILE ?? path.join(__dirname, '..', 'data', 'vantage.json');
  const uploadDir = process.env.VANTAGE_UPLOAD_DIR ?? path.join(path.dirname(dataFile), 'uploads');
  const service = new VantageService({ store: new Store(dataFile) });

  const apiKey = process.env.VANTAGE_API_KEY ?? null;
  const adminKey = process.env.VANTAGE_ADMIN_KEY ?? null;

  /*
   * Refuse to start without both keys rather than warning and serving.
   * The routes themselves now fail closed, so a keyless process would
   * answer 401 to everything and look like an outage with no explanation;
   * saying so at boot turns a mystifying deploy into a one-line fix.
   */
  if (!apiKey || !adminKey) {
    console.error(
      '[vantage] refusing to start: VANTAGE_API_KEY and VANTAGE_ADMIN_KEY must both be set.\n' +
      '          Generate one with:  node -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'hex\'))"'
    );
    process.exit(1);
  }

  if (service.simulatedPayments) {
    console.warn(
      '[vantage] SIMULATED PAYMENTS ARE ON. Stakes and payout destinations are\n' +
      '          recorded from unverified client input and no money moves. Do not\n' +
      '          point real users at this. Set VANTAGE_SIMULATED_PAYMENTS=0 once\n' +
      '          Stripe is wired; funding and verification then become operator-only.'
    );
  }

  createApp({ service, apiKey, adminKey, uploadDir }).listen(port, () => {
    console.log(`[vantage] listening on :${port} (data: ${dataFile}, uploads: ${uploadDir})`);
  });
}
