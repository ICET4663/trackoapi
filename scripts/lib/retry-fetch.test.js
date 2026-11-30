const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fetchWithRetry } = require('./retry-fetch');

const URL_ = 'https://api.example.test/v1/tracking/location';
const quiet = { delayMs: 0, log: () => {} };

test('returns the first answer without retrying', async () => {
  let calls = 0;
  const answer = await fetchWithRetry(URL_, {}, { ...quiet, fetchImpl: async () => { calls += 1; return { status: 200 }; } });
  assert.equal(answer.status, 200);
  assert.equal(calls, 1);
});

test('retries a dropped connection and returns the later answer', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('fetch failed');
    return { status: 201 };
  };
  const answer = await fetchWithRetry(URL_, { method: 'POST' }, { ...quiet, fetchImpl });
  assert.equal(answer.status, 201);
  assert.equal(calls, 3);
});

test('never retries an HTTP answer, even an error or 429', async () => {
  for (const status of [400, 429, 500]) {
    let calls = 0;
    const answer = await fetchWithRetry(URL_, {}, { ...quiet, fetchImpl: async () => { calls += 1; return { status }; } });
    assert.equal(answer.status, status);
    assert.equal(calls, 1);
  }
});

test('gives up after the last attempt with the original error', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new TypeError('fetch failed'); };
  await assert.rejects(fetchWithRetry(URL_, {}, { ...quiet, attempts: 3, fetchImpl }), /fetch failed/);
  assert.equal(calls, 3);
});

test('says which request it is retrying', async () => {
  const lines = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return { status: 200 };
  };
  await fetchWithRetry(URL_, { method: 'POST' }, { delayMs: 0, log: (line) => lines.push(line), fetchImpl });
  assert.match(lines[0], /POST \/v1\/tracking\/location: ECONNRESET; retry 1\/3/);
});
