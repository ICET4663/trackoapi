// fetch() for the live-check scripts that tolerates a dropped connection.
//
// A long run against production (the trip simulation sends pings for minutes) can lose the
// connection for a moment; Node then throws "fetch failed" and the whole run used to stop
// halfway, leaving a demo shipment mid-trip. This retries only when no answer came back at
// all (fetch threw). Any HTTP answer, including 4xx/5xx/429, is returned untouched so the
// checks still see exactly what the API said.
//
// A retried POST may already have reached the API before the connection dropped. For the
// trip scripts that is harmless or loud: a GPS ping carries an id and is stored once, an
// escrow check set twice stays set, a repeated status step is refused ("Shipment cannot
// move from X to X"), and a repeated proof of delivery only adds a second demo photo.
// Only use it in scripts that run against demo accounts.

const DEFAULT_ATTEMPTS = 4;
const DEFAULT_DELAY_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithRetry(url, init = {}, options = {}) {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const delayMs = Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS);
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((line) => console.log(line));

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetchImpl(url, init);
    } catch (error) {
      if (attempt >= attempts) throw error;
      const wait = delayMs * 2 ** (attempt - 1);
      const method = init.method || 'GET';
      const reason = error?.cause?.code || error?.message || 'network error';
      log(`  (connection dropped on ${method} ${new URL(url).pathname}: ${reason}; retry ${attempt}/${attempts - 1} in ${wait / 1000}s)`);
      await sleep(wait);
    }
  }
}

module.exports = { fetchWithRetry };
