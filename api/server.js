const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');

const { Store } = require('../src/store');
const { VantageService } = require('../src/service');
const { runPeriod } = require('../src/rating-run');
const { assessPairing } = require('../src/matchmaking');
const { quote, TIERS_CENTS, maxWagerFor } = require('../src/wager');
const { presentMatch, presentAssessment, presentFeedEntry, presentPayouts } = require('../src/present');

const MAX_BODY_BYTES = 1_000_000;

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 120;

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

function createApp({ service, apiKey, adminKey, rateLimit = createRateLimiter() }) {
  const routes = [];
  const route = (method, pattern, handler, opts = {}) =>
    routes.push({
      method,
      ...compile(pattern),
      handler,
      admin: opts.admin === true,
      open: opts.open === true,
    });

  /*
   * Read the clock off the service rather than the wall. `reviewWindowOpen` is
   * a prediction about what `disputeMatch` will allow, and the two have to be
   * looking at the same time for that prediction to hold — otherwise a test or
   * a backfill running on an injected clock reports a window that the service
   * disagrees about.
   */
  const view = (match) => presentMatch(match, { now: service.now().getTime() });

  // ------------------------------------------------------------------ public

  // Unauthenticated so load balancers and uptime checks can reach it.
  route('GET', '/health', () => ({ ok: true, tiers: TIERS_CENTS }), { open: true });

  route('POST', '/players', (ctx) => service.createPlayer(ctx.body));
  route('GET', '/players/:id', (ctx) => service.getPlayer(ctx.params.id));
  route('POST', '/players/:id/verify', (ctx) => service.markVerified(ctx.params.id, ctx.body));

  route('GET', '/courses', () => service.store.all('courses'));
  route('POST', '/courses', (ctx) => service.createCourse(ctx.body));

  route('POST', '/challenges', (ctx) => service.createChallenge(ctx.body));
  route('GET', '/challenges', (ctx) => {
    const playerId = ctx.query.get('playerId');
    if (!playerId) throw badRequest('playerId query parameter is required');
    const feed = service.listOpenChallenges(playerId);
    return {
      direct: feed.direct.map((entry) => presentFeedEntry(entry, playerId)),
      open: feed.open.map((entry) => presentFeedEntry(entry, playerId)),
    };
  });
  route('POST', '/challenges/:id/accept', (ctx) =>
    view(service.acceptChallenge(ctx.params.id, ctx.body.playerId))
  );
  route('POST', '/challenges/:id/cancel', (ctx) => service.cancelChallenge(ctx.params.id, ctx.body.playerId));

  route('GET', '/matches/:id', (ctx) => view(service.store.require('matches', ctx.params.id)));
  route('POST', '/matches/:id/fund', (ctx) =>
    view(service.fundMatch(ctx.params.id, ctx.body.playerId, ctx.body))
  );
  route('POST', '/matches/:id/scorecard', (ctx) =>
    view(service.submitScorecard(ctx.params.id, ctx.body))
  );
  route('POST', '/matches/:id/dispute', (ctx) =>
    view(service.disputeMatch(ctx.params.id, ctx.body.playerId, ctx.body.note))
  );

  route('POST', '/matchmaking/preview', (ctx) => {
    const playerA = service.store.require('players', ctx.body.playerAId);
    const playerB = service.store.require('players', ctx.body.playerBId);
    const limits = { [playerA.id]: maxWagerFor(playerA), [playerB.id]: maxWagerFor(playerB) };
    return presentAssessment(
      { ...assessPairing({ playerA, playerB, format: ctx.body.format ?? 'net' }), limits },
      { playerAId: playerA.id, playerBId: playerB.id, limits }
    );
  });

  route('GET', '/wager/quote', (ctx) => quote(Number(ctx.query.get('amountCents'))));

  // ------------------------------------------------------------------- admin

  route('POST', '/players/:id/suspend', (ctx) => service.suspendPlayer(ctx.params.id, ctx.body.reason), { admin: true });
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
  route('GET', '/flags', () => service.openFlags(), { admin: true });
  route('GET', '/audit/:subject', (ctx) => service.auditTrail(ctx.params.subject), { admin: true });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const match = routes.find((r) => r.method === req.method && r.regex.test(url.pathname));

      if (!match) return send(res, 404, { error: 'Not found', code: 'NOT_FOUND' });

      if (!match.open) {
        const verdict = rateLimit(clientKey(req));
        if (!verdict.allowed) {
          res.setHeader('retry-after', String(verdict.retryAfterSeconds));
          return send(res, 429, {
            error: `Rate limit exceeded; retry in ${verdict.retryAfterSeconds}s`,
            code: 'RATE_LIMITED',
          });
        }
      }

      const required = match.open ? null : match.admin ? adminKey : apiKey;
      if (required && !authorised(req, required)) {
        return send(res, 401, { error: 'Unauthorised', code: 'UNAUTHORISED' });
      }

      const groups = url.pathname.match(match.regex).slice(1);
      const params = Object.fromEntries(match.keys.map((k, i) => [k, decodeURIComponent(groups[i])]));
      const body = req.method === 'GET' ? {} : await readJson(req);

      const result = await match.handler({ params, body, query: url.searchParams, req });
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
  OUTSIDE_BAND: 409,
  ALREADY_SUBMITTED: 409,
  RATE_LIMITED: 429,
};

/*
 * Turns "/matches/:id/fund" into a regex plus the ordered param names.
 */
function compile(pattern) {
  const keys = [];
  const regex = new RegExp(
    `^${pattern.replace(/:([A-Za-z]+)/g, (_, key) => {
      keys.push(key);
      return '([^/]+)';
    })}/?$`
  );
  return { regex, keys };
}

/*
 * Bubble calls from a handful of server IPs with one shared key, so the key is
 * the useful bucket. The socket address is only a fallback for unkeyed traffic.
 */
function clientKey(req) {
  const presented = req.headers['x-api-key'];
  if (typeof presented === 'string' && presented.length > 0) {
    return `key:${crypto.createHash('sha256').update(presented).digest('hex').slice(0, 16)}`;
  }
  return `ip:${req.socket.remoteAddress ?? 'unknown'}`;
}

function authorised(req, expected) {
  const presented = req.headers['x-api-key'];
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(badRequest('Request body too large'));
        req.destroy();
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

function badRequest(message) {
  const e = new Error(message);
  e.code = 'BAD_REQUEST';
  e.status = 400;
  return e;
}

module.exports = { createApp, createRateLimiter, RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS };

if (require.main === module) {
  const port = Number(process.env.PORT ?? 3000);
  const dataFile = process.env.VANTAGE_DATA_FILE ?? path.join(__dirname, '..', 'data', 'vantage.json');
  const service = new VantageService({ store: new Store(dataFile) });

  const apiKey = process.env.VANTAGE_API_KEY ?? null;
  const adminKey = process.env.VANTAGE_ADMIN_KEY ?? null;
  if (!apiKey || !adminKey) {
    console.warn('[vantage] VANTAGE_API_KEY / VANTAGE_ADMIN_KEY unset — auth is disabled for those routes');
  }

  createApp({ service, apiKey, adminKey }).listen(port, () => {
    console.log(`[vantage] listening on :${port} (data: ${dataFile})`);
  });
}
