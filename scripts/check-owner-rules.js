// Truck-owner input and access rules against a deployed API (3 Dec 2026). Demo accounts only.
// Reads, plus requests that must be refused before anything is saved: no truck, expense, payout,
// bank change, invite or assignment is written. It stops before the truck checks on an API older
// than 3 Dec, which read "-5 tons" as 5 tons and saved the truck (ZZ-CHECK-4, 3 Dec).
//
//   API_BASE_URL=https://trackoapi.vercel.app node scripts/check-owner-rules.js
const API = (process.env.API_BASE_URL || 'http://localhost:4000').replace(/\/$/, '');
const PASSWORD = process.env.SIM_PASSWORD || process.env.DEMO_STAFF_PASSWORD;
const results = [];
function check(id, name, ok, detail = '') {
  results.push({ id, name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id.padEnd(4)} ${name}${detail ? `  (${detail})` : ''}`);
}
async function req(path, { method = 'GET', token, body } = {}) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let payload; try { payload = text ? JSON.parse(text) : {}; } catch { payload = { message: text }; }
  const m = payload?.message;
  return { status: r.status, ok: r.ok, payload, msg: Array.isArray(m) ? m.join('; ') : String(m ?? '') };
}
const short = (r) => `${r.status} ${r.msg.slice(0, 90)}`;
const is = (r, status) => r.status === status;
async function login(email, role) {
  const r = await req('/v1/auth/login', { method: 'POST', body: { identifier: email, password: PASSWORD, role } });
  if (!r.ok || !r.payload.accessToken) throw new Error(`${role} login failed: ${short(r)}`);
  return r.payload.accessToken;
}
const list = (p) => (Array.isArray(p) ? p : Array.isArray(p?.items) ? p.items : Array.isArray(p?.data) ? p.data : []);

(async () => {
  console.log(`API ${API}\n`);
  const owner = await login('truckowner@tracko.ng', 'TRUCK_OWNER');
  const driver = await login('driver@tracko.ng', 'DRIVER');

  // --- Reads the owner screens depend on
  for (const [id, path] of [['G1', '/v1/owner/portal'], ['G2', '/v1/owner/earnings'], ['G3', '/v1/owner/vehicle-income'], ['G4', '/v1/owner/fleet-analytics'], ['G5', '/v1/owner/payout-account'], ['G6', '/v1/data/owner-trucks'], ['G7', '/v1/data/seeking-drivers'], ['G8', '/v1/kyc'], ['G9', '/v1/notifications']]) {
    const r = await req(path, { token: owner });
    check(id, `owner can load ${path}`, r.ok, short(r));
  }
  const income = await req('/v1/owner/vehicle-income', { token: owner });
  const trucks = list(income.payload);
  const truck = trucks.find((t) => t.plateNumber === (process.env.SIM_OWNER_PLATE || 'TRK-OWN-01')) ?? trucks[0];
  console.log(`   owner trucks: ${trucks.map((t) => `${t.plateNumber}`).join(', ') || 'none'}`);
  const earnings = (await req('/v1/owner/earnings', { token: owner })).payload;
  const balance = Number(earnings?.availableBalance ?? 0);
  console.log(`   available balance (kobo): ${balance}; bank verified: ${earnings?.bankAccount?.verified}`);
  const seeking = list((await req('/v1/data/seeking-drivers', { token: owner })).payload);
  const onOtherTrucks = seeking.filter((d) => d.notes && !String(d.notes).startsWith('Waiting'));
  console.log(`   seeking-drivers rows: ${seeking.length}; already on a truck: ${onOtherTrucks.length}; with phone: ${seeking.filter((d) => d.phone && d.phone !== 'Phone pending').length}`);
  const month = await req('/v1/owner/fleet-analytics?month=2026-13', { token: owner });
  check('G10', 'fleet report with an impossible month (2026-13) is refused or falls back', month.status === 400 || month.ok, short(month));

  // --- Access control
  check('A1', 'no sign-in is refused', is(await req('/v1/owner/earnings'), 401));
  check('A2', 'a driver cannot read owner earnings', is(await req('/v1/owner/earnings', { token: driver }), 403));
  check('A3', 'a driver cannot register a truck as an owner', is(await req('/v1/data/owner-trucks', { method: 'POST', token: driver, body: { reg: 'ZZ-CHECK-1', capacity: '30 tons', volumeCapacity: '55' } }), 403));
  if (truck) {
    const r = await req(`/v1/owner/vehicles/${truck.vehicleId}/documents`, { token: driver });
    check('A4', "a driver cannot read the owner's truck documents", r.status === 403 || r.status === 404, short(r));
    const e = await req(`/v1/owner/vehicles/${truck.vehicleId}/expenses`, { token: driver });
    check('A5', "a driver cannot read the owner's truck expenses", e.status === 403 || e.status === 404, short(e));
  }
  check('A6', 'a made-up truck is not found', is(await req('/v1/owner/vehicles/not-a-truck/documents', { token: owner }), 404));
  check('A7', 'an unrelated load is not found', is(await req('/v1/owner/loads/not-a-load', { token: owner }), 404));
  const receipt = await req('/v1/owner/settlements/not-a-load/receipt', { token: owner });
  check('A8', 'an unrelated settlement receipt is not found', receipt.status === 404, short(receipt));

  // --- Truck registration (all refused before insert)
  const reg = (body) => req('/v1/data/owner-trucks', { method: 'POST', token: owner, body });
  let r;
  // Guard: the old API read "-5 tons" as 5 tons and saved the truck. Truck edits came with the
  // fix, and an edit to a negative size is refused there and unknown (404) before it, so this
  // probe saves nothing on either version.
  r = truck
    ? await req(`/v1/owner/vehicles/${truck.vehicleId}`, { method: 'PATCH', token: owner, body: { capacity: '-5 tons' } })
    : { status: 0, msg: 'the demo owner has no truck' };
  if (!(r.status === 400 && /weight capacity/.test(r.msg))) throw new Error(`API does not have the 3 Dec truck rules (${short(r)}); deploy it first.`);
  r = await reg({ capacity: '30 tons', volumeCapacity: '55' }); check('T1', 'plate number required', is(r, 400), short(r));
  r = await reg({ reg: 'AB@#1', capacity: '30 tons', volumeCapacity: '55' }); check('T2', 'plate with symbols refused', is(r, 400), short(r));
  r = await reg({ reg: 'X'.repeat(25), capacity: '30 tons', volumeCapacity: '55' }); check('T3', 'plate over 20 characters refused', is(r, 400), short(r));
  r = await reg({ reg: 'ZZ-CHECK-2', capacity: 'heavy', volumeCapacity: '55' }); check('T4', 'unreadable weight capacity refused', is(r, 400), short(r));
  r = await reg({ reg: 'ZZ-CHECK-3', capacity: '30 tons' }); check('T5', 'missing body volume refused', is(r, 400), short(r));
  r = await reg({ reg: 'ZZ-CHECK-6', capacity: '-5 tons', volumeCapacity: '55' }); check('T6', 'negative capacity refused', is(r, 400), short(r));
  r = await reg({ reg: 'ZZ-CHECK-7', capacity: '30 tons', volumeCapacity: '-55' }); check('T9', 'negative volume refused', is(r, 400), short(r));
  r = await reg({ reg: 'ZZ-CHECK-5', capacity: '30 tons', volumeCapacity: '55', base: 'B'.repeat(150) }); check('T7', 'base over 100 characters refused', is(r, 400), short(r));
  if (truck) { r = await reg({ reg: truck.plateNumber, capacity: '30 tons', volumeCapacity: '55' }); check('T8', 'duplicate plate refused with a clear message', is(r, 400), short(r)); }

  if (truck) {
    const base = `/v1/owner/vehicles/${truck.vehicleId}`;
    // --- Truck documents
    r = await req(`${base}/documents/PASSPORT/upload-request`, { method: 'POST', token: owner, body: { fileUrl: 'https://example.com/a.jpg' } }); check('D1', 'unsupported document type refused', is(r, 400), short(r));
    r = await req(`${base}/documents/INSURANCE/upload-request`, { method: 'POST', token: owner, body: {} }); check('D2', 'document without a file refused', is(r, 400), short(r));
    r = await req(`${base}/documents/INSURANCE/upload-request`, { method: 'POST', token: owner, body: { fileUrl: 'https://example.com/a.jpg' } }); check('D3', 'outside file link refused', is(r, 400), short(r));

    // --- Expenses
    const exp = (body) => req(`${base}/expenses`, { method: 'POST', token: owner, body });
    r = await exp({ category: 'PARTY', amountKobo: 100000 }); check('E1', 'unknown expense category refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 0 }); check('E2', 'zero amount refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: -5000 }); check('E3', 'negative amount refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 5e12 }); check('E4', 'amount above the column limit refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 'abc' }); check('E5', 'text amount refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 1000, serviceDate: 'yesterday' }); check('E6', 'unreadable date refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 1000, nextServiceDate: '2026-99-99' }); check('E7', 'impossible next service date refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 1000, odometerKm: 99_000_000 }); check('E8', 'odometer above 10 million km refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 1000, description: 'd'.repeat(600) }); check('E9', 'description over 500 characters refused', is(r, 400), short(r));
    r = await exp({ category: 'FUEL', amountKobo: 1000, receiptUrl: 'javascript:alert(1)' }); check('E10', 'script link as receipt refused', is(r, 400), short(r));
    r = await req(`${base}/expenses/not-an-expense`, { method: 'DELETE', token: owner }); check('E11', 'deleting a made-up expense is not found', is(r, 404), short(r));

    // --- Driver assignment (refusals only)
    r = await req('/v1/owner/fleet-assignments', { method: 'POST', token: owner, body: { vehicleId: truck.vehicleId } }); check('F1', 'assignment without a driver refused', is(r, 400), short(r));
    r = await req('/v1/owner/fleet-assignments', { method: 'POST', token: owner, body: { vehicleId: 'not-a-truck', driverId: 'x' } }); check('F2', 'assignment to a made-up truck not found', is(r, 404), short(r));
    const self = JSON.parse(Buffer.from(owner.split('.')[1], 'base64url').toString()).sub;
    r = await req('/v1/owner/fleet-assignments', { method: 'POST', token: owner, body: { vehicleId: truck.vehicleId, driverId: self } }); check('F3', 'a non-driver (the owner account) cannot be assigned', is(r, 400), short(r));
  }

  // --- Invites and truck management (3 Dec routes; refusals only)
  if (truck) {
    r = await req(`/v1/owner/vehicles/${truck.vehicleId}`, { method: 'PATCH', token: owner, body: { capacity: '-5 tons' } }); check('M1', 'editing to a negative capacity refused', is(r, 400), short(r));
    r = await req(`/v1/owner/vehicles/${truck.vehicleId}`, { method: 'PATCH', token: driver, body: { base: 'X' } }); check('M2', "a driver cannot edit the owner's truck", is(r, 403), short(r));
    r = await req(`/v1/owner/vehicles/${truck.vehicleId}`, { method: 'DELETE', token: driver }); check('M3', "a driver cannot remove the owner's truck", is(r, 403), short(r));
    r = await req(`/v1/driver/vehicles/${truck.vehicleId}/leave`, { method: 'POST', token: owner }); check('M4', 'an owner cannot use the driver leave route', is(r, 403), short(r));
  }
  r = await req('/v1/owner/vehicles/not-a-truck', { method: 'DELETE', token: owner }); check('M5', 'removing a made-up truck is not found', is(r, 404), short(r));
  r = await req('/v1/owner/fleet-invites', { token: owner }); check('M6', 'owner can list their invites', r.ok, short(r));
  r = await req('/v1/driver/fleet-invites', { token: driver }); check('M7', 'driver can list their invites', r.ok, short(r));
  r = await req('/v1/driver/fleet-invites/not-an-invite/accept', { method: 'POST', token: driver }); check('M8', 'accepting a made-up invite is not found', is(r, 404), short(r));
  r = await req('/v1/driver/fleet-invites/not-an-invite/accept', { method: 'POST', token: owner }); check('M9', 'an owner cannot answer invites', is(r, 403), short(r));
  r = await req('/v1/owner/fleet-invites/not-an-invite', { method: 'DELETE', token: owner }); check('M10', 'withdrawing a made-up invite is not found', is(r, 404), short(r));

  // --- Withdrawals (only amounts that must be refused)
  const wd = (body) => req('/v1/owner/withdrawals', { method: 'POST', token: owner, body });
  r = await wd({ amountKobo: 0 }); check('W1', 'zero withdrawal refused', is(r, 400), short(r));
  r = await wd({ amountKobo: -100 }); check('W2', 'negative withdrawal refused', is(r, 400), short(r));
  r = await wd({ amountKobo: 'lots' }); check('W3', 'text withdrawal refused', is(r, 400), short(r));
  r = await wd({ amountKobo: 5e12 }); check('W4', 'withdrawal above the column limit refused', is(r, 400), short(r));
  if (balance + 100_000 < 2_000_000_000) { r = await wd({ amountKobo: balance + 100_000 }); check('W5', 'withdrawal above the available balance refused', is(r, 400), short(r)); }
  r = await wd({ amountKobo: balance + 100_000, note: 'n'.repeat(600) }); check('W6', 'note over 500 characters refused', is(r, 400), short(r));

  // --- Payout account (format refusals happen before Paystack is called)
  const bank = (body) => req('/v1/owner/payout-account/change-request', { method: 'POST', token: owner, body });
  r = await bank({ bankCode: '058', accountNumber: '123' }); check('B1', 'account number not 10 digits refused', is(r, 400), short(r));
  r = await bank({ bankCode: '', accountNumber: '0123456789' }); check('B2', 'missing bank refused', is(r, 400), short(r));
  r = await bank({ bankCode: '058', accountNumber: '01234ABCDE' }); check('B3', 'letters in account number refused', is(r, 400), short(r));

  // --- KYC (refusals only)
  r = await req('/v1/kyc', { method: 'POST', token: owner, body: { role: 'DRIVER', idType: 'NIN', idNumber: '12345678901' } }); check('K1', 'KYC for a different role refused', is(r, 400), short(r));
  r = await req('/v1/kyc', { method: 'POST', token: owner, body: { role: 'TRUCK_OWNER', idType: 'NIN' } }); check('K2', 'KYC without an ID number refused', is(r, 400), short(r));
  r = await req('/v1/kyc', { method: 'POST', token: owner, body: { role: 'TRUCK_OWNER', idType: 'NIN', idNumber: '1'.repeat(300) } }); check('K3', 'ID number over 200 characters refused', is(r, 400), short(r));

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map((x) => x.id).join(', ')}` : ''}`);
})().catch((e) => { console.error('STOPPED:', e.message); process.exit(1); });
