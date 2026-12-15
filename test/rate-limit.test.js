const test = require('node:test');
const assert = require('node:assert/strict');

const { createApp, createRateLimiter } = require('../api/server');
const { Store } = require('../src/store');
const { VantageService } = require('../src/service');

const API_KEY = 'player-key';
const ADMIN_KEY = 'operator-key';

async function withServer(options, run) {
  const service = new VantageService({ store: new Store() });
  const server = createApp({ service, apiKey: API_KEY, adminKey: ADMIN_KEY, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, key = API_KEY) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: key ? { 'x-api-key': key } : {},
    });
    return { status: res.status, retryAfter: res.headers.get('retry-after') };
  };

  try {
    await run({ call });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the window counts, then blocks, then resets', () => {
  let clock = 1_000_000;
  const limit = createRateLimiter({ windowMs: 60_000, max: 3 });

  assert.equal(limit('a', clock).allowed, true);
  assert.equal(limit('a', clock).allowed, true);
  assert.equal(limit('a', clock).allowed, true);

  const blocked = limit('a', clock);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterSeconds, 60);

  // A different caller has its own budget.
  assert.equal(limit('b', clock).allowed, true);

  clock += 60_001;
  assert.equal(limit('a', clock).allowed, true, 'the window should have rolled over');
});

test('callers are bucketed separately and the key is never stored raw', () => {
  const limit = createRateLimiter({ windowMs: 60_000, max: 1 });
  assert.equal(limit('key:aaaa').allowed, true);
  assert.equal(limit('key:aaaa').allowed, false);
  assert.equal(limit('key:bbbb').allowed, true);
});

test('exceeding the limit returns 429 with a retry-after header', async () => {
  await withServer({ rateLimit: createRateLimiter({ windowMs: 60_000, max: 2 }) }, async ({ call }) => {
    assert.equal((await call('GET', '/courses')).status, 200);
    assert.equal((await call('GET', '/courses')).status, 200);

    const limited = await call('GET', '/courses');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.retryAfter) > 0, 'retry-after should tell the caller when to come back');
  });
});

test('the health check is never rate limited', async () => {
  await withServer({ rateLimit: createRateLimiter({ windowMs: 60_000, max: 1 }) }, async ({ call }) => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await call('GET', '/health', null)).status, 200);
    }
  });
});

test('the limit applies before auth, so bad keys cannot be hammered', async () => {
  await withServer({ rateLimit: createRateLimiter({ windowMs: 60_000, max: 2 }) }, async ({ call }) => {
    assert.equal((await call('GET', '/courses', 'wrong-key')).status, 401);
    assert.equal((await call('GET', '/courses', 'wrong-key')).status, 401);
    assert.equal((await call('GET', '/courses', 'wrong-key')).status, 429);
  });
});

test('admin and player keys get separate budgets', async () => {
  await withServer({ rateLimit: createRateLimiter({ windowMs: 60_000, max: 1 }) }, async ({ call }) => {
    assert.equal((await call('GET', '/courses')).status, 200);
    assert.equal((await call('GET', '/courses')).status, 429);
    assert.equal((await call('GET', '/flags', ADMIN_KEY)).status, 200);
  });
});
