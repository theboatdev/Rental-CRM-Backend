const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createTenantRouter } = require('../src/routes/tenant');
const { errorHandler } = require('../src/middleware/errorHandler');
const { createPlatformService } = require('../src/platform/service');
const { forbidden, unauthenticated } = require('../src/platform/errors');
const { todayIn, addDays, toDate } = require('../src/tenant/common');
const { DEFAULT_FIELDS } = require('../src/platform/config/schema');
const { startTestDb } = require('./helpers/db');
const { createFakeClerk, orgIdFor } = require('./helpers/fakeClerk');

// Tenant A: Sri Lanka template (LKR, Asia/Colombo, every module on, CL- renter codes,
// pickup and drop inspections required). Tenant B: base template, for isolation.
const ORG_A = orgIdFor('colombo-cars');
const ORG_B = orgIdFor('other-rentals');
const ADMIN = { id: 'user_test_admin', name: 'Test Admin' };
const TODAY = todayIn('Asia/Colombo');
const YEAR = TODAY.slice(0, 4);

function stubTenantAuth(req, res, next) {
  const userId = req.get('x-test-user');
  if (!userId) return next(unauthenticated('Sign in required'));
  req.identity = { userId, orgId: req.get('x-test-org') ?? ORG_A };
  next();
}

let db;
let service;
let tenantA;
let tenantB;
let points;
let server;
let baseUrl;

const as = (user, org = ORG_A) => async (method, path, body) => {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user, 'x-test-org': org },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const owner = as('user_owner');
const manager = as('user_manager');
const staff = as('user_staff');
const accountant = as('user_accountant');

const modelsA = () => db.getTenantDb(tenantA.dbName).models;

async function publish(tenant, change) {
  const active = await service.getActiveConfig(tenant.id);
  const config = structuredClone(active.config);
  change(config);
  await service.publishConfig(tenant.id, { config, note: 'Test change', baseVersion: active.version }, ADMIN);
}

let plates = 1000;
async function addVehicle(overrides = {}) {
  const res = await owner('POST', '/vehicles', { plateNumber: `wp cab-${plates++}`, make: 'Toyota', model: 'Axio', year: 2021, dailyRate: 10000, depositAmount: 20000, mileage: 50000, ...overrides });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function addRenter(overrides = {}) {
  const res = await staff('POST', '/renters', {
    fullName: 'Nimal Perera',
    phone: '+94 77 123 4567',
    residentType: 'local',
    documents: [
      { type: 'NIC', number: '198812304561', verified: true },
      { type: 'DRIVING_LICENSE_LK', number: 'B3920194', verified: true }
    ],
    ...overrides
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function book(vehicle, renter, overrides = {}, caller = staff) {
  // The booking form always sends the deposit (vehicles no longer default it); these tests keep using the vehicle's figure.
  return caller('POST', '/rentals', { vehicleId: vehicle.id, renterId: renter.id, startDate: TODAY, endDate: addDays(TODAY, 3), depositAmount: vehicle.depositAmount, ...overrides });
}

before(async () => {
  db = await startTestDb();
  const clerk = createFakeClerk();
  service = createPlatformService({ platformDb: db.platformDb, getTenantDb: db.getTenantDb, clerk });
  const limits = { maxVehicles: 20, maxUsers: 20, storageGb: 5 };
  ({ tenant: tenantA } = await service.createTenant({ name: 'Colombo Cars', slug: 'colombo-cars', template: 'sri-lanka', adminEmail: 'a@colombo.example', limits }, ADMIN));
  ({ tenant: tenantB } = await service.createTenant({ name: 'Other Rentals', slug: 'other-rentals', template: 'base', adminEmail: 'b@other.example', limits }, ADMIN));
  points = (await service.getActiveConfig(tenantA.id)).config.modules.rentals.inspectionPoints;

  const { Member } = modelsA();
  for (const [clerkUserId, roleKey] of [['user_owner', 'owner'], ['user_manager', 'manager'], ['user_staff', 'staff'], ['user_accountant', 'accountant']]) {
    await Member.create({ clerkUserId, email: `${clerkUserId}@colombo.example`, name: clerkUserId.replace('user_', ''), roleKey });
  }
  await db.getTenantDb(tenantB.dbName).models.Member.create({ clerkUserId: 'user_b_owner', email: 'b@other.example', roleKey: 'owner' });

  const router = createTenantRouter({ tenantAuth: stubTenantAuth, platformDb: db.platformDb, getTenantDb: db.getTenantDb, directory: service, clerk, cacheTtlMs: 0 });
  server = express().use(express.json()).use('/api/v1', router).use(errorHandler).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db?.stop();
});

describe('vehicles', () => {
  it('adds a vehicle with the plan limit, a unique plate and the default deposit', async () => {
    const { status, body } = await owner('POST', '/vehicles', { plateNumber: 'wp cba-7706', make: 'Toyota', model: 'Raize', year: 2025, dailyRate: 22500 });
    assert.equal(status, 201);
    assert.equal(body.plateNumber, 'WP CBA-7706');
    assert.equal(body.depositAmount, 25000); // rules.defaultDepositAmount of the Sri Lanka template
    assert.equal(body.status, 'AVAILABLE');
    assert.equal((await db.platformDb.models.Tenant.findById(tenantA.id).lean()).usage.vehicles, 1);

    assert.equal((await owner('POST', '/vehicles', { plateNumber: 'WP CBA-7706', make: 'X', model: 'Y', year: 2020, dailyRate: 1 })).status, 409);
    const bad = await owner('POST', '/vehicles', { plateNumber: 'WP X-1', model: 'Y', year: 2020, dailyRate: 1, thumbnail: 'http://insecure.example/car.jpg' });
    assert.equal(bad.status, 422);
    assert.deepEqual(bad.body.error.issues.map((i) => i.path).sort(), ['make', 'thumbnail']);
    assert.equal((await staff('POST', '/vehicles', { plateNumber: 'WP X-2', make: 'X', model: 'Y', year: 2020, dailyRate: 1 })).status, 403);
  });

  it('refuses vehicles beyond limits.maxVehicles', async () => {
    const count = (await owner('GET', '/vehicles')).body.length;
    await publish(tenantA, (config) => (config.limits.maxVehicles = count));
    try {
      const full = await owner('POST', '/vehicles', { plateNumber: 'WP FULL-1', make: 'X', model: 'Y', year: 2020, dailyRate: 1 });
      assert.equal(full.status, 409);
      assert.match(full.body.error.message, new RegExp(`allows ${count} vehicles`));
    } finally {
      await publish(tenantA, (config) => (config.limits.maxVehicles = 20));
    }
  });

  it('switches maintenance on and off, but never by hand to RENTED', async () => {
    const vehicle = await addVehicle();
    assert.equal((await staff('PATCH', `/vehicles/${vehicle.id}`, { status: 'MAINTENANCE', mileage: 50500 })).body.status, 'MAINTENANCE');
    assert.equal((await staff('PATCH', `/vehicles/${vehicle.id}`, { status: 'RENTED' })).status, 422);
    assert.equal((await staff('PATCH', `/vehicles/${vehicle.id}`, { status: 'AVAILABLE' })).body.mileage, 50500);
  });

  it('deletes only vehicles without history', async () => {
    const unused = await addVehicle();
    assert.deepEqual((await owner('DELETE', `/vehicles/${unused.id}`)).body, { id: unused.id, deleted: true });
    const used = await addVehicle();
    await owner('POST', '/costs', { vehicleId: used.id, category: 'TIRE_REPLACEMENT', title: 'Four tyres', amount: 80000 });
    assert.equal((await owner('DELETE', `/vehicles/${used.id}`)).status, 409);
  });
});

describe('renters', () => {
  it('numbers profiles with the tenant prefix and reports compliance gaps', async () => {
    const local = await addRenter();
    assert.match(local.profileId, /^CL-\d{4}$/);
    assert.deepEqual(local.compliance, { ok: true, missingDocuments: [], needsPermit: false, unverified: [] });
    assert.equal(local.documents[0].verifiedBy.id, 'user_staff');

    const tourist = await addRenter({ fullName: 'David Miller', residentType: 'tourist', country: 'United Kingdom', documents: [{ type: 'PASSPORT', number: 'GB9821034' }] });
    assert.equal(Number(tourist.profileId.slice(3)), Number(local.profileId.slice(3)) + 1);
    assert.equal(tourist.compliance.ok, false);
    assert.equal(tourist.compliance.needsPermit, true);
    assert.deepEqual(tourist.compliance.unverified, ['PASSPORT']);

    const added = await staff('POST', `/renters/${tourist.id}/documents`, { type: 'DMT_PERMIT', number: 'DMT-BIA-2026-491' });
    assert.equal(added.body.compliance.ok, true);
    const passport = added.body.documents.find((d) => d.type === 'PASSPORT');
    const verified = await staff('POST', `/renters/${tourist.id}/documents/${passport.id}/verify`);
    assert.equal(verified.body.documents.find((d) => d.type === 'PASSPORT').verified, true);
  });

  it('rejects unknown document types and verifying without renters:documents:verify', async () => {
    const unknown = await staff('POST', '/renters', { fullName: 'X Y', phone: '+94 70 000 0000', documents: [{ type: 'LIBRARY_CARD', number: '1' }] });
    assert.equal(unknown.status, 422);
    assert.equal(unknown.body.error.issues[0].path, 'documents[0].type');

    await owner('POST', '/roles', { key: 'intake', name: 'Intake', permissions: ['renters:read', 'renters:create', 'renters:update'] });
    await modelsA().Member.create({ clerkUserId: 'user_intake', email: 'intake@colombo.example', roleKey: 'intake' });
    const intake = as('user_intake');
    const doc = { type: 'NIC', number: '199578102391' };
    assert.equal((await intake('POST', '/renters', { fullName: 'Kavindi W', phone: '+94 71 889 9234', documents: [{ ...doc, verified: true }] })).status, 403);
    const created = await intake('POST', '/renters', { fullName: 'Kavindi W', phone: '+94 71 889 9234', documents: [doc] });
    assert.equal(created.status, 201);
    assert.equal((await intake('POST', `/renters/${created.body.id}/documents/${created.body.documents[0].id}/verify`)).status, 403);
  });
});

describe('bookings', () => {
  it('reserves without renting the vehicle out, recording the advance once', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const { status, body } = await book(vehicle, renter, { advance: { amount: 25, method: 'CASH' } });
    assert.equal(status, 201);
    assert.match(body.code, new RegExp(`^BK-${YEAR}-\\d{4}$`));
    assert.equal(body.status, 'RESERVED');
    assert.equal(body.totalDays, 4);
    assert.equal(body.totalAmount, 400);
    assert.equal(body.paidAmount, 25);
    assert.equal(body.balance, 425);
    assert.equal(body.payments.length, 1);
    assert.match(body.payments[0].receiptNumber, new RegExp(`^ADV-${YEAR}-\\d{4}$`));
    assert.equal((await staff('GET', `/vehicles/${vehicle.id}`)).body.status, 'AVAILABLE');
  });

  it('rejects overlapping bookings but allows back-to-back ones', async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    assert.equal((await book(vehicle, renter)).status, 201);
    const overlap = await book(vehicle, renter, { startDate: addDays(TODAY, 2), endDate: addDays(TODAY, 5) });
    assert.equal(overlap.status, 409);
    assert.match(overlap.body.error.message, /^Conflicts with BK-/);
    assert.equal((await book(vehicle, renter, { startDate: addDays(TODAY, 4), endDate: addDays(TODAY, 5) })).status, 201);

    const availability = (await staff('GET', `/vehicles/availability?startDate=${TODAY}&endDate=${addDays(TODAY, 1)}`)).body;
    assert.equal(availability.reservationMode, 'specificVehicle');
    assert.equal(availability.vehicles.find((a) => a.vehicle.id === vehicle.id).available, false);
  });

  it('rejects maintenance vehicles, bad dates, short rentals and oversized advances', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    assert.equal((await book(vehicle, renter, { endDate: addDays(TODAY, -1) })).status, 422);
    assert.equal((await book(vehicle, renter, { startDate: addDays(TODAY, -1) })).body.error.issues[0].path, 'startDate');
    assert.equal((await book(vehicle, renter, { advance: { amount: 451, method: 'CASH' } })).status, 422);
    assert.equal((await book(vehicle, renter, { advance: { amount: 10, method: 'ONLINE' } })).status, 422); // inactive method
    await publish(tenantA, (config) => (config.rules.minRentalDays = 5));
    try {
      assert.match((await book(vehicle, renter)).body.error.message, /at least 5 days/);
    } finally {
      await publish(tenantA, (config) => (config.rules.minRentalDays = 1));
    }
    await staff('PATCH', `/vehicles/${vehicle.id}`, { status: 'MAINTENANCE' });
    assert.match((await book(vehicle, renter)).body.error.message, /maintenance/);
  });

  it('lets only one of two simultaneous bookings take the same days', async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const results = await Promise.all([book(vehicle, renter), book(vehicle, renter)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  });

  it('reserves by make and model, then assigns a plate before check-in', async () => {
    await publish(tenantA, (config) => {
      config.modules.rentals.reservationMode = 'both';
    });
    try {
      const a = await addVehicle({ make: 'Toyota', model: 'Raize', dailyRate: 12000, depositAmount: 25000 });
      const b = await addVehicle({ make: 'Toyota', model: 'Raize', dailyRate: 11000, depositAmount: 20000 });
      await addVehicle({ make: 'Toyota', model: 'Raize', dailyRate: 13000, depositAmount: 25000 });
      const renter = await addRenter();

      const hold = await staff('POST', '/rentals', {
        requestedMake: 'Toyota',
        requestedModel: 'Raize',
        renterId: renter.id,
        startDate: TODAY,
        endDate: addDays(TODAY, 3)
      });
      assert.equal(hold.status, 201, JSON.stringify(hold.body));
      assert.equal(hold.body.vehicle, null);
      assert.equal(hold.body.needsVehicleAssignment, true);
      assert.equal(hold.body.requestedMake, 'Toyota');
      assert.equal(hold.body.requestedModel, 'Raize');
      assert.equal(hold.body.dailyRate, 11000); // cheapest free Raize

      const availability = (await staff('GET', `/vehicles/availability?startDate=${TODAY}&endDate=${addDays(TODAY, 3)}`)).body;
      assert.equal(availability.reservationMode, 'both');
      const raize = availability.classes.find((c) => c.make === 'Toyota' && c.model === 'Raize');
      // Earlier tests may already have added a Raize; the new hold should consume one free unit.
      assert.ok(raize.fleetCount >= 3);
      assert.equal(raize.availableCount, raize.fleetCount - 1);

      assert.match(
        (await staff('POST', `/rentals/${hold.body.id}/check-in`, { checkedPoints: points })).body.error.message,
        /needs a vehicle assigned/
      );

      const assigned = await staff('POST', `/rentals/${hold.body.id}/assign-vehicle`, { vehicleId: a.id });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      assert.equal(assigned.body.vehicle.id, a.id);
      assert.equal(assigned.body.needsVehicleAssignment, false);

      const wrong = await staff('POST', '/rentals', {
        requestedMake: 'Toyota',
        requestedModel: 'Raize',
        renterId: renter.id,
        startDate: TODAY,
        endDate: addDays(TODAY, 3),
        pickup: { checkedPoints: points }
      });
      assert.equal(wrong.status, 422);

      const second = await staff('POST', '/rentals', {
        requestedMake: 'Toyota',
        requestedModel: 'Raize',
        renterId: renter.id,
        startDate: TODAY,
        endDate: addDays(TODAY, 3)
      });
      assert.equal(second.status, 201);
      await staff('POST', `/rentals/${second.body.id}/assign-vehicle`, { vehicleId: b.id });

      const third = await staff('POST', '/rentals', {
        requestedMake: 'Toyota',
        requestedModel: 'Raize',
        renterId: renter.id,
        startDate: TODAY,
        endDate: addDays(TODAY, 3)
      });
      assert.equal(third.status, 201);

      // Exhaust any leftover Raize capacity from earlier tests, then the next hold must conflict.
      let full;
      for (let i = 0; i < 20; i += 1) {
        full = await staff('POST', '/rentals', {
          requestedMake: 'Toyota',
          requestedModel: 'Raize',
          renterId: renter.id,
          startDate: TODAY,
          endDate: addDays(TODAY, 3)
        });
        if (full.status === 409) break;
        assert.equal(full.status, 201, JSON.stringify(full.body));
      }
      assert.equal(full.status, 409);
    } finally {
      await publish(tenantA, (config) => {
        config.modules.rentals.reservationMode = 'specificVehicle';
      });
    }
  });

  it('checks in within the booking dates, after a full inspection, renting the vehicle out', async () => {
    const vehicle = await addVehicle({ mileage: 123 });
    const renter = await addRenter();
    const future = (await book(vehicle, renter, { startDate: addDays(TODAY, 5), endDate: addDays(TODAY, 8) })).body;
    assert.match((await staff('POST', `/rentals/${future.id}/check-in`, { checkedPoints: points })).body.error.message, /can only be checked in from/);

    const booking = (await book(vehicle, renter)).body;
    const partial = await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points.slice(1) });
    assert.equal(partial.status, 422);
    assert.match(partial.body.error.message, new RegExp(points[0].replace(/[&]/g, '\\$&')));
    assert.equal((await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points, odometer: 100 })).status, 422);

    const { status, body } = await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points, notes: 'Clean' });
    assert.equal(status, 200);
    assert.equal(body.status, 'ACTIVE');
    assert.match(body.code, new RegExp(`^RNT-${YEAR}-\\d{4}$`));
    assert.equal(body.bookingCode, booking.code);
    assert.equal(body.startMileage, 123);
    assert.deepEqual(body.pickupInspection.points, points);
    assert.equal((await staff('GET', `/vehicles/${vehicle.id}`)).body.status, 'RENTED');
    assert.equal((await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points })).status, 409);
  });

  it("won't hand over a vehicle that is still out", async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const booking = (await book(vehicle, renter)).body;
    await modelsA().Vehicle.updateOne({ _id: vehicle.id }, { $set: { status: 'RENTED' } });
    assert.match((await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points })).body.error.message, /still out/);
  });

  it('dispatches straight away: booking and check-in in one step', async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const { status, body } = await book(vehicle, renter, { pickup: { checkedPoints: points } });
    assert.equal(status, 201);
    assert.equal(body.status, 'ACTIVE');
    assert.match(body.bookingCode, /^BK-/);
    // Without rentals:checkin, the immediate hand-over is refused and nothing is booked.
    await owner('POST', '/roles', { key: 'booker', name: 'Booker', permissions: ['rentals:read', 'rentals:create', 'vehicles:read', 'renters:read'] });
    await modelsA().Member.create({ clerkUserId: 'user_booker', email: 'booker@colombo.example', roleKey: 'booker' });
    const other = await addVehicle();
    assert.equal((await book(other, renter, { pickup: { checkedPoints: points } }, as('user_booker'))).status, 403);
    assert.equal((await staff('GET', `/rentals?vehicleId=${other.id}`)).body.length, 0);
  });

  it('records the return: odometer, drop inspection, vehicle available again', async () => {
    const vehicle = await addVehicle({ mileage: 1000 });
    const renter = await addRenter();
    const rental = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body;
    assert.equal((await staff('POST', `/rentals/${rental.id}/return`, { odometer: 900, checkedPoints: points })).status, 422);
    assert.equal((await staff('POST', `/rentals/${rental.id}/return`, { odometer: 1650 })).status, 422); // drop inspection required

    const { body } = await staff('POST', `/rentals/${rental.id}/return`, { odometer: 1650, checkedPoints: points });
    assert.equal(body.status, 'COMPLETED');
    assert.equal(body.distance, 650);
    assert.ok(body.actualReturnDate);
    const after = (await staff('GET', `/vehicles/${vehicle.id}`)).body;
    assert.equal(after.status, 'AVAILABLE');
    assert.equal(after.mileage, 1650);
  });

  it('cancels reservations only, releasing the dates and keeping advances in the ledger', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const booking = (await book(vehicle, renter, { advance: { amount: 25, method: 'CASH' } })).body;
    const cancelled = (await staff('POST', `/rentals/${booking.id}/cancel`)).body;
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.paidAmount, 25);
    assert.equal((await staff('POST', `/rentals/${booking.id}/cancel`)).status, 409);
    assert.equal((await book(vehicle, renter)).status, 201);
  });

  it('keeps an overdue rental holding its vehicle until it is returned', async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const { Rental, Vehicle } = modelsA();
    await Rental.create({
      code: 'RNT-OLD-0001',
      renter: renter.id,
      vehicle: vehicle.id,
      status: 'ACTIVE',
      startDate: toDate(addDays(TODAY, -5)),
      endDate: toDate(addDays(TODAY, -1)),
      totalDays: 5,
      dailyRate: 1,
      totalAmount: 5,
      depositAmount: 0,
      startMileage: 50000
    });
    await Vehicle.updateOne({ _id: vehicle.id }, { $set: { status: 'RENTED' } });
    const blocked = await book(vehicle, renter, { startDate: TODAY, endDate: addDays(TODAY, 2) });
    assert.match(blocked.body.error.message, /RNT-OLD-0001/);
    const overdue = (await staff('GET', `/rentals?status=ACTIVE&vehicleId=${vehicle.id}`)).body[0];
    assert.equal(overdue.overdue, true);
  });

  it('shows a month of the fleet schedule', async () => {
    const { status, body } = await staff('GET', `/calendar?month=${TODAY.slice(0, 7)}`);
    assert.equal(status, 200);
    assert.equal(body.today, TODAY);
    assert.ok(body.vehicles.length > 0);
    assert.ok(body.rentals.every((r) => ['RESERVED', 'ACTIVE', 'COMPLETED'].includes(r.status)));
    assert.equal((await staff('GET', '/calendar?month=2026-13')).status, 422);
  });
});

describe('payments', () => {
  it('records payments with receipt numbers and keeps the paid amount in step', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const rental = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body;
    const paid = await staff('POST', '/payments', { rentalId: rental.id, type: 'RENTAL', method: 'BANK_TRANSFER', amount: 300, transactionReference: 'SLIP-1' });
    assert.equal(paid.status, 201);
    assert.match(paid.body.receiptNumber, new RegExp(`^RCPT-${YEAR}-\\d{4}$`));
    assert.equal(paid.body.rental.code, rental.code);
    assert.equal((await staff('GET', `/rentals/${rental.id}`)).body.paidAmount, 300);
    assert.equal((await staff('POST', '/payments', { rentalId: rental.id, type: 'RENTAL', method: 'BITCOIN', amount: 1 })).status, 422);
  });

  it("refuses more than is owed on a reservation, and refunds beyond what was paid", async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const booking = (await book(vehicle, renter)).body;
    assert.equal((await staff('POST', '/payments', { rentalId: booking.id, type: 'ADVANCE', method: 'CASH', amount: 451 })).status, 422);
    await staff('POST', '/payments', { rentalId: booking.id, type: 'ADVANCE', method: 'CASH', amount: 100 });
    await staff('POST', `/rentals/${booking.id}/cancel`);
    assert.equal((await staff('POST', '/payments', { rentalId: booking.id, type: 'RENTAL', method: 'CASH', amount: 10 })).status, 409);
    assert.equal((await staff('POST', '/payments', { rentalId: booking.id, type: 'REFUND', method: 'CASH', amount: 101 })).status, 422);
    assert.equal((await staff('POST', '/payments', { rentalId: booking.id, type: 'REFUND', method: 'CASH', amount: 100 })).status, 201);
    assert.equal((await staff('GET', `/rentals/${booking.id}`)).body.paidAmount, 0);
  });

  it('voids entries with a reason (payments:void), taking them back out', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const rental = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body;
    const payment = (await staff('POST', '/payments', { rentalId: rental.id, type: 'RENTAL', method: 'CASH', amount: 120 })).body;
    assert.equal((await staff('POST', `/payments/${payment.id}/void`, { reason: 'Typo' })).status, 403);
    assert.equal((await manager('POST', `/payments/${payment.id}/void`, {})).status, 422);
    const voided = await manager('POST', `/payments/${payment.id}/void`, { reason: 'Entered twice' });
    assert.equal(voided.body.voided, true);
    assert.equal(voided.body.voidedBy.id, 'user_manager');
    assert.equal((await staff('GET', `/rentals/${rental.id}`)).body.paidAmount, 0);
    assert.equal((await accountant('POST', `/payments/${payment.id}/void`, { reason: 'Again' })).status, 409);
  });
});

describe('full payment', () => {
  // addVehicle: 10,000 a day and a 20,000 deposit; book: four inclusive days (TODAY→TODAY+3). So 60,000 in all.
  const FULL = 60000;
  const owes = async (rental) => (await staff('GET', `/rentals/${rental.id}`)).body;

  // Each test books fresh vehicles; later suites add more, so the limit stays raised.
  before(() => publish(tenantA, (config) => (config.limits.maxVehicles = 100)));

  it('is confirmed at the hand-over only once the ledger shows nothing owed', async () => {
    const booking = (await book(await addVehicle(), await addRenter(), { advance: { amount: 10000, method: 'CASH' } })).body;
    const refused = await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points, confirmFullPayment: true });
    assert.equal(refused.status, 422);
    assert.match(refused.body.error.message, /LKR\s50,000 is still to be paid/);
    assert.deepEqual(refused.body.error.issues.map((i) => i.path), ['confirmFullPayment']);
    assert.equal((await owes(booking)).status, 'RESERVED');

    assert.equal((await staff('POST', '/payments', { rentalId: booking.id, type: 'ADVANCE', method: 'CASH', amount: FULL - 10000 })).status, 201);
    const { status, body } = await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points, confirmFullPayment: true });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.status, 'ACTIVE');
    assert.deepEqual(body.fullPayment.by, { id: 'user_staff', name: 'staff' });
    assert.ok(Date.parse(body.fullPayment.at));
    assert.ok((await staff('GET', '/rentals')).body.find((r) => r.id === booking.id).fullPayment);
    const [entry] = await modelsA().AuditLog.find({ action: 'rental.checked_in', entityId: booking.id }).lean();
    assert.match(entry.summary, /; full payment confirmed$/);

    const plain = (await book(await addVehicle(), await addRenter())).body;
    assert.equal((await staff('POST', `/rentals/${plain.id}/check-in`, { checkedPoints: points })).body.fullPayment, null);
  });

  it('is confirmed when booking and handing over at once, if the advance covers everything', async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const short = await book(vehicle, renter, { advance: { amount: 10000, method: 'CASH' }, pickup: { checkedPoints: points, confirmFullPayment: true } });
    assert.equal(short.status, 422);
    assert.deepEqual(short.body.error.issues.map((i) => i.path), ['pickup.confirmFullPayment']);
    assert.equal((await staff('GET', `/rentals?vehicleId=${vehicle.id}`)).body.length, 0);

    const full = await book(vehicle, renter, { advance: { amount: FULL, method: 'CASH' }, pickup: { checkedPoints: points, confirmFullPayment: true } });
    assert.equal(full.status, 201, JSON.stringify(full.body));
    assert.equal(full.body.status, 'ACTIVE');
    assert.ok(full.body.fullPayment);
  });

  it('can be confirmed later, and a void that leaves money owed clears it', async () => {
    const rental = (await book(await addVehicle(), await addRenter(), { pickup: { checkedPoints: points } })).body;
    assert.equal(rental.fullPayment, null);
    assert.equal((await accountant('POST', `/rentals/${rental.id}/full-payment`)).status, 409);

    const payment = (await accountant('POST', '/payments', { rentalId: rental.id, type: 'RENTAL', method: 'CASH', amount: FULL })).body;
    const confirmed = await accountant('POST', `/rentals/${rental.id}/full-payment`);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.fullPayment.by.id, 'user_accountant');
    assert.match((await accountant('POST', `/rentals/${rental.id}/full-payment`)).body.error.message, /already confirmed/);
    const [audit] = await modelsA().AuditLog.find({ action: 'rental.full_payment_confirmed', entityId: rental.id }).lean();
    assert.match(audit.summary, /paid in full$/);

    assert.equal((await accountant('POST', `/payments/${payment.id}/void`, { reason: 'Card declined' })).status, 200);
    assert.equal((await owes(rental)).fullPayment, null);
    const [voided] = await modelsA().AuditLog.find({ action: 'payment.voided', entityId: payment.id }).lean();
    assert.match(voided.summary, /full payment confirmation was cleared/);
  });

  it('stays through the deposit refund at the return', async () => {
    const rental = (await book(await addVehicle(), await addRenter(), { advance: { amount: FULL, method: 'CASH' }, pickup: { checkedPoints: points, confirmFullPayment: true } })).body;
    assert.equal((await staff('POST', `/rentals/${rental.id}/return`, { odometer: 50500, checkedPoints: points })).status, 200);
    assert.equal((await staff('POST', '/payments', { rentalId: rental.id, type: 'REFUND', method: 'CASH', amount: 20000 })).status, 201);
    const after = await owes(rental);
    assert.equal(after.depositRefunded, true);
    // The refunded deposit isn't owed any more, so nothing is outstanding.
    assert.equal(after.balance, 0);
    assert.ok(after.fullPayment);
  });

  it("can't be confirmed before the hand-over, and is staff's word without the payments module", async () => {
    const booking = (await book(await addVehicle(), await addRenter())).body;
    assert.match((await staff('POST', `/rentals/${booking.id}/full-payment`)).body.error.message, /is reserved/);

    await publish(tenantA, (config) => {
      config.modules.payments.enabled = false;
      config.navigation = config.navigation.filter((item) => item.module !== 'payments');
    });
    try {
      const handedOver = await staff('POST', `/rentals/${booking.id}/check-in`, { checkedPoints: points, confirmFullPayment: true });
      assert.equal(handedOver.status, 200, JSON.stringify(handedOver.body));
      assert.ok(handedOver.body.fullPayment);
      // Without payments:record (dropped with the module) or rentals:checkin, it can't be confirmed later.
      assert.equal((await accountant('POST', `/rentals/${booking.id}/full-payment`)).status, 403);
    } finally {
      await publish(tenantA, (config) => {
        config.modules.payments.enabled = true;
        config.navigation.push({ module: 'payments', label: 'Payments' });
      });
    }
  });
});

describe('costs and fuel', () => {
  it('logs costs against list categories and moves the odometer forward', async () => {
    const vehicle = await addVehicle({ mileage: 40000 });
    const cost = await staff('POST', '/costs', { vehicleId: vehicle.id, category: 'ROUTINE_MAINTENANCE', title: '40,000 km service', amount: 24500, odometer: 40200, serviceCenter: 'Toyota Lanka' });
    assert.equal(cost.status, 201);
    assert.equal(cost.body.incurredAt, TODAY);
    assert.equal((await staff('GET', `/vehicles/${vehicle.id}`)).body.mileage, 40200);
    assert.equal((await staff('POST', '/costs', { vehicleId: vehicle.id, category: 'SPA_DAY', title: 'Nope', amount: 1 })).status, 422);
    assert.equal((await staff('DELETE', `/costs/${cost.body.id}`)).status, 403);
    assert.equal((await manager('DELETE', `/costs/${cost.body.id}`)).status, 200);
  });

  it('works out the fuel total or price, and hides fuel when the module is off', async () => {
    const vehicle = await addVehicle();
    const log = await staff('POST', '/fuel-logs', { vehicleId: vehicle.id, liters: 36, pricePerLiter: 414 });
    assert.equal(log.body.totalCost, 14904);
    assert.equal((await staff('POST', '/fuel-logs', { vehicleId: vehicle.id, liters: 30, totalCost: 12000 })).body.pricePerLiter, 400);
    assert.equal((await staff('POST', '/fuel-logs', { vehicleId: vehicle.id, liters: 30 })).status, 422);

    await publish(tenantA, (config) => (config.modules.fuelLogs.enabled = false));
    try {
      assert.equal((await staff('GET', '/fuel-logs')).status, 404);
      assert.equal((await owner('GET', '/vehicles')).body[0].stats.fuelLiters, undefined);
    } finally {
      await publish(tenantA, (config) => (config.modules.fuelLogs.enabled = true));
    }
  });
});

describe('dashboard and WhatsApp digest', () => {
  it('shows owners the financial picture and per-vehicle figures', async () => {
    const { status, body } = await owner('GET', '/dashboard?range=all');
    assert.equal(status, 200);
    assert.equal(body.fleet.total, body.vehicles.length);
    assert.equal(body.fleet.rented + body.fleet.available + body.fleet.maintenance, body.fleet.total);
    const sum = (key) => body.vehicles.reduce((total, v) => total + v[key], 0);
    assert.equal(body.totals.revenue, sum('revenue'));
    assert.equal(body.totals.profit, body.totals.revenue - body.totals.operatingCosts);
    assert.ok(body.totals.revenue > 0);
    assert.ok(body.alerts.some((a) => a.kind === 'overdue'));
    assert.equal((await owner('GET', '/dashboard?range=1y')).status, 422);
  });

  it('hides revenue, costs totals and profit from staff without financials:view', async () => {
    const { body } = await staff('GET', '/dashboard?range=all');
    for (const key of ['revenue', 'operatingCosts', 'profit', 'profitMargin']) {
      assert.equal(key in body.totals, false, key);
      assert.ok(body.vehicles.every((v) => !(key in v)), key);
    }
    assert.ok('serviceCosts' in body.totals); // staff has costs:read
    assert.ok(body.fleet.total > 0);
    assert.ok((await staff('GET', '/vehicles')).body.every((v) => !('profit' in v.stats) && 'trips' in v.stats));
  });

  it('optionally hides booking prices from staff while leaving payment amounts', async () => {
    const vehicle = await addVehicle({ dailyRate: 15000, depositAmount: 30000 });
    const renter = await addRenter();
    const booked = await staff('POST', '/rentals', {
      vehicleId: vehicle.id,
      renterId: renter.id,
      startDate: TODAY,
      endDate: addDays(TODAY, 3),
      dailyRate: 15000,
      depositAmount: 30000
    });
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    assert.equal(booked.body.totalAmount, 60000);

    await publish(tenantA, (config) => {
      config.modules.rentals.hideBookingPricingWithoutFinancials = true;
    });
    try {
      const staffVehicle = (await staff('GET', `/vehicles/${vehicle.id}`)).body;
      assert.equal('dailyRate' in staffVehicle, false);
      assert.equal('depositAmount' in staffVehicle, false);
      assert.equal(staffVehicle.plateNumber, vehicle.plateNumber);

      const staffRental = (await staff('GET', `/rentals/${booked.body.id}`)).body;
      assert.equal('dailyRate' in staffRental, false);
      assert.equal('totalAmount' in staffRental, false);
      assert.equal('depositAmount' in staffRental, false);
      assert.equal('balance' in staffRental, false);
      assert.ok('paidAmount' in staffRental);

      const ownerRental = (await owner('GET', `/rentals/${booked.body.id}`)).body;
      assert.equal(ownerRental.dailyRate, 15000);
      assert.equal(ownerRental.totalAmount, 60000);
    } finally {
      await publish(tenantA, (config) => {
        config.modules.rentals.hideBookingPricingWithoutFinancials = false;
      });
    }
  });

  it('builds the digest text, with money lines only for financials:view', async () => {
    const full = (await manager('GET', '/whatsapp/digest')).body;
    assert.equal(full.includesFinancials, true);
    assert.match(full.message, /COLOMBO CARS — WEEKLY FLEET DIGEST/);
    assert.match(full.message, /Collected: /);
    assert.match(full.message, /ACTION ITEMS/);

    await owner('POST', '/roles', { key: 'digest_reader', name: 'Digest reader', permissions: ['whatsapp:view'] });
    await modelsA().Member.create({ clerkUserId: 'user_digest', email: 'digest@colombo.example', roleKey: 'digest_reader' });
    const limited = (await as('user_digest')('GET', '/whatsapp/digest')).body;
    assert.equal(limited.includesFinancials, false);
    assert.doesNotMatch(limited.message, /Collected/);
    assert.equal((await staff('GET', '/whatsapp/digest')).status, 403);
  });
});

describe('tenant isolation', () => {
  it("never shows one tenant's rentals to another", async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const rental = (await book(vehicle, renter)).body;
    const other = as('user_b_owner', ORG_B);
    assert.equal((await other('GET', `/rentals/${rental.id}`)).status, 404);
    assert.equal((await other('POST', `/rentals/${rental.id}/cancel`)).status, 404);
    assert.deepEqual((await other('GET', '/rentals')).body, []);
    assert.equal((await other('POST', '/rentals', { vehicleId: vehicle.id, renterId: renter.id, startDate: TODAY, endDate: addDays(TODAY, 2) })).status, 404);
  });
});

describe('custom fields', () => {
  const option = (key, active = true) => ({ key, label: key, active });

  before(() =>
    publish(tenantA, (config) => {
      config.fields.vehicles.custom = [
        { key: 'insuranceExpiry', label: 'Insurance expiry', type: 'date', required: true },
        { key: 'colour', label: 'Colour', type: 'select', options: [option('WHITE'), option('BLACK'), option('RED', false)] },
        { key: 'seats', label: 'Seats', type: 'number', min: 2, max: 9 },
        { key: 'gpsSerial', label: 'GPS serial', type: 'text', maxLength: 12 }
      ];
      config.fields.rentals.custom = [
        { key: 'flightNumber', label: 'Flight number', type: 'text', required: true },
        { key: 'childSeat', label: 'Child seat', type: 'boolean' }
      ];
      config.fields.payments.custom = [{ key: 'receivedAt', label: 'Received at', type: 'select', required: true, options: [option('COUNTER'), option('AIRPORT')] }];
      config.fields.costs.custom = [{ key: 'warrantyClaim', label: 'Warranty claim', type: 'boolean' }];
      config.limits.maxVehicles = 100;
    })
  );
  after(() => publish(tenantA, (config) => delete config.fields));

  it('serves the fields in the tenant config', async () => {
    const { body } = await staff('GET', '/config');
    assert.deepEqual(body.config.fields.vehicles.custom.map((f) => f.key), ['insuranceExpiry', 'colour', 'seats', 'gpsSerial']);
    assert.equal(body.config.fields.vehicles.builtIn.plateNumber.label, 'Registration plate');
  });

  it('validates values on create: required, unknown keys, inactive options, ranges', async () => {
    const vehicle = { plateNumber: 'WP CF-1', make: 'Toyota', model: 'Aqua', year: 2020, dailyRate: 9000 };
    const missing = await owner('POST', '/vehicles', vehicle);
    assert.equal(missing.status, 422);
    assert.deepEqual(missing.body.error.issues, [{ path: 'customFields.insuranceExpiry', message: 'Required' }]);

    const bad = await owner('POST', '/vehicles', {
      ...vehicle,
      customFields: { insuranceExpiry: '2026-02-30', colour: 'RED', seats: 12, gpsSerial: 'X'.repeat(13), mood: 'happy' }
    });
    assert.equal(bad.status, 422);
    assert.deepEqual(bad.body.error.issues.map((i) => i.path).sort(), [
      'customFields.colour',
      'customFields.gpsSerial',
      'customFields.insuranceExpiry',
      'customFields.mood',
      'customFields.seats'
    ]);

    const created = await owner('POST', '/vehicles', { ...vehicle, customFields: { insuranceExpiry: '2027-03-31', colour: 'WHITE', seats: 5, gpsSerial: '  ' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.customFields, { insuranceExpiry: '2027-03-31', colour: 'WHITE', seats: 5 });
  });

  it('merges edits: only the fields sent change, blanks clear, required ones stay', async () => {
    const vehicle = await addVehicle({ customFields: { insuranceExpiry: '2027-01-01', seats: 4 } });
    const edited = await staff('PATCH', `/vehicles/${vehicle.id}`, { customFields: { colour: 'BLACK', seats: null } });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(edited.body.customFields, { insuranceExpiry: '2027-01-01', colour: 'BLACK' });

    const cleared = await staff('PATCH', `/vehicles/${vehicle.id}`, { customFields: { insuranceExpiry: '' } });
    assert.equal(cleared.status, 422);
    assert.deepEqual(cleared.body.error.issues, [{ path: 'customFields.insuranceExpiry', message: 'Required' }]);

    const [entry] = await modelsA().AuditLog.find({ action: 'vehicle.updated', entityId: vehicle.id }).lean();
    assert.match(entry.summary, /colour, seats$/);
  });

  it('keeps the values of a deactivated field and ignores new ones', async () => {
    const vehicle = await addVehicle({ customFields: { insuranceExpiry: '2027-01-01', gpsSerial: 'GPS-1' } });
    await publish(tenantA, (config) => (config.fields.vehicles.custom.find((f) => f.key === 'gpsSerial').active = false));
    try {
      const ignored = await owner('PATCH', `/vehicles/${vehicle.id}`, { make: 'Honda', customFields: { gpsSerial: 'GPS-2' } });
      assert.equal(ignored.status, 200, JSON.stringify(ignored.body));
      assert.equal(ignored.body.make, 'Honda');
      assert.equal(ignored.body.customFields.gpsSerial, 'GPS-1');
    } finally {
      await publish(tenantA, (config) => (config.fields.vehicles.custom.find((f) => f.key === 'gpsSerial').active = true));
    }
  });

  it('takes rental and advance fields on booking, and edits them later', async () => {
    const vehicle = await addVehicle({ customFields: { insuranceExpiry: '2027-01-01' } });
    const renter = await addRenter();
    const advance = { amount: 5000, method: 'CASH' };

    const missing = await book(vehicle, renter, { advance });
    assert.equal(missing.status, 422);
    assert.deepEqual(missing.body.error.issues.map((i) => i.path).sort(), ['advance.customFields.receivedAt', 'customFields.flightNumber']);

    const booked = await book(vehicle, renter, { customFields: { flightNumber: 'UL 504' }, advance: { ...advance, customFields: { receivedAt: 'AIRPORT' } } });
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    assert.deepEqual(booked.body.customFields, { flightNumber: 'UL 504' });
    assert.deepEqual(booked.body.payments[0].customFields, { receivedAt: 'AIRPORT' });

    const edited = await staff('PATCH', `/rentals/${booked.body.id}`, { notes: 'Meet at arrivals', customFields: { childSeat: true } });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.notes, 'Meet at arrivals');
    assert.deepEqual(edited.body.customFields, { flightNumber: 'UL 504', childSeat: true });
    assert.equal((await accountant('PATCH', `/rentals/${booked.body.id}`, { notes: 'x' })).status, 403);
  });

  it('stores payment and cost fields', async () => {
    const vehicle = await addVehicle({ customFields: { insuranceExpiry: '2027-01-01' } });
    const rental = (await book(vehicle, await addRenter(), { customFields: { flightNumber: 'EK 650' } })).body;
    const payment = await staff('POST', '/payments', { rentalId: rental.id, type: 'RENTAL', method: 'CASH', amount: 1000, customFields: { receivedAt: 'COUNTER' } });
    assert.equal(payment.status, 201, JSON.stringify(payment.body));
    assert.deepEqual(payment.body.customFields, { receivedAt: 'COUNTER' });

    const cost = await staff('POST', '/costs', { vehicleId: vehicle.id, category: 'ROUTINE_MAINTENANCE', title: 'Oil change', amount: 8000, customFields: { warrantyClaim: false } });
    assert.equal(cost.status, 201, JSON.stringify(cost.body));
    assert.deepEqual(cost.body.customFields, { warrantyClaim: false });
    assert.deepEqual((await staff('GET', '/costs')).body.find((c) => c.id === cost.body.id).customFields, { warrantyClaim: false });
  });
});

describe('built-in fields', () => {
  const builtIn = (config, section, key, settings) => Object.assign(config.fields[section].builtIn[key], settings);
  // Each test starts from the default field settings.
  const publishFields = (change) =>
    publish(tenantA, (config) => {
      config.fields = structuredClone(DEFAULT_FIELDS);
      change(config);
    });
  after(() => publish(tenantA, (config) => delete config.fields));

  it('drops fields that are off, and lets a vehicle go without its year', async () => {
    await publishFields((config) => {
      builtIn(config, 'vehicles', 'year', { active: false });
      builtIn(config, 'vehicles', 'transmission', { active: false });
      config.limits.maxVehicles = 100;
    });
    const created = await owner('POST', '/vehicles', { plateNumber: 'WP BI-1', make: 'Suzuki', model: 'Alto', dailyRate: 6000, transmission: 'MANUAL' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.year, null);
    assert.equal(created.body.transmission, 'AUTOMATIC');

    const edited = await owner('PATCH', `/vehicles/${created.body.id}`, { year: 2019, mileage: 1200 });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.year, null);
    assert.equal(edited.body.mileage, 1200);
  });

  it('requires fields made required, on create and when an edit clears them', async () => {
    await publishFields((config) => {
      builtIn(config, 'renters', 'email', { required: true });
      builtIn(config, 'renters', 'emergencyContact', { required: true });
    });
    const missing = await staff('POST', '/renters', { fullName: 'Kamal Silva', phone: '+94 71 555 0101' });
    assert.equal(missing.status, 422);
    assert.deepEqual(missing.body.error.issues, [
      { path: 'email', message: 'Required' },
      { path: 'emergencyContact', message: 'Required' }
    ]);

    const renter = await staff('POST', '/renters', { fullName: 'Kamal Silva', phone: '+94 71 555 0101', email: 'kamal@example.com', emergencyContact: { name: 'Nimali' } });
    assert.equal(renter.status, 201, JSON.stringify(renter.body));
    assert.equal((await staff('PATCH', `/renters/${renter.body.id}`, { notes: 'Regular' })).status, 200);
    const cleared = await staff('PATCH', `/renters/${renter.body.id}`, { email: null });
    assert.equal(cleared.status, 422);
    assert.deepEqual(cleared.body.error.issues, [{ path: 'email', message: 'Required' }]);
  });

  it("applies the payment fields to a booking's advance, and takes the vehicle's rate when the rate field is off", async () => {
    await publishFields((config) => {
      builtIn(config, 'payments', 'transactionReference', { required: true });
      builtIn(config, 'rentals', 'dailyRate', { active: false });
    });
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const missing = await book(vehicle, renter, { advance: { amount: 1000, method: 'CASH' } });
    assert.equal(missing.status, 422);
    assert.deepEqual(missing.body.error.issues, [{ path: 'advance.transactionReference', message: 'Required' }]);

    const booked = await book(vehicle, renter, { dailyRate: 1, advance: { amount: 1000, method: 'CASH', transactionReference: 'SLIP-9' } });
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    assert.equal(booked.body.dailyRate, vehicle.dailyRate);
    assert.equal(booked.body.payments[0].transactionReference, 'SLIP-9');
  });

  it('dates a cost today when its date field is off', async () => {
    await publishFields((config) => builtIn(config, 'costs', 'incurredAt', { active: false }));
    const vehicle = await addVehicle();
    const cost = await staff('POST', '/costs', { vehicleId: vehicle.id, category: 'ROUTINE_MAINTENANCE', title: 'Wash', amount: 1500, incurredAt: '2020-01-01' });
    assert.equal(cost.status, 201, JSON.stringify(cost.body));
    assert.equal(cost.body.incurredAt, TODAY);
  });
});

describe('booking-only vehicle rates', () => {
  after(() =>
    publish(tenantA, (config) => {
      config.modules.vehicles.rateOnVehicle = true;
      config.limits.maxVehicles = 100;
    })
  );

  it('lets vehicles omit dailyRate and requires it on the booking', async () => {
    await publish(tenantA, (config) => {
      config.modules.vehicles.rateOnVehicle = false;
      config.limits.maxVehicles = 100;
    });

    const created = await owner('POST', '/vehicles', { plateNumber: 'WP RATE-1', make: 'Toyota', model: 'Yaris', year: 2022 });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.dailyRate, null);

    const renter = await addRenter();
    const missing = await staff('POST', '/rentals', {
      vehicleId: created.body.id,
      renterId: renter.id,
      startDate: TODAY,
      endDate: addDays(TODAY, 3)
    });
    assert.equal(missing.status, 422);
    assert.ok(missing.body.error.issues.some((i) => i.path === 'dailyRate'), JSON.stringify(missing.body));

    const booked = await staff('POST', '/rentals', {
      vehicleId: created.body.id,
      renterId: renter.id,
      startDate: TODAY,
      endDate: addDays(TODAY, 3),
      dailyRate: 7500
    });
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    assert.equal(booked.body.dailyRate, 7500);
    assert.equal(booked.body.totalDays, 4);
    assert.equal(booked.body.totalAmount, 30000);
  });

  it('still requires dailyRate on the vehicle when rateOnVehicle is on', async () => {
    await publish(tenantA, (config) => {
      config.modules.vehicles.rateOnVehicle = true;
      config.limits.maxVehicles = 100;
    });
    const missing = await owner('POST', '/vehicles', { plateNumber: 'WP RATE-2', make: 'Toyota', model: 'Yaris', year: 2022 });
    assert.equal(missing.status, 422);
    assert.ok(missing.body.error.issues.some((i) => i.path === 'dailyRate'), JSON.stringify(missing.body));
  });
});

describe('editing bookings', () => {
  before(() => publish(tenantA, (config) => (config.limits.maxVehicles = 100)));

  it('recomputes days and total when a reservation changes dates', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const booking = (await book(vehicle, renter)).body;
    assert.equal(booking.totalDays, 4);
    assert.equal(booking.totalAmount, 400);

    const edited = await staff('PATCH', `/rentals/${booking.id}`, { endDate: addDays(TODAY, 5) });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.endDate, addDays(TODAY, 5));
    assert.equal(edited.body.totalDays, 6);
    assert.equal(edited.body.totalAmount, 600);
    assert.equal(edited.body.balance, 650);

    assert.equal((await staff('PATCH', `/rentals/${booking.id}`, { startDate: addDays(TODAY, -1) })).status, 422);
  });

  it('rejects date changes that overlap another reservation', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    assert.equal((await book(vehicle, renter)).status, 201);
    const later = (await book(vehicle, renter, { startDate: addDays(TODAY, 10), endDate: addDays(TODAY, 12) })).body;
    const clash = await staff('PATCH', `/rentals/${later.id}`, { startDate: TODAY, endDate: addDays(TODAY, 2) });
    assert.equal(clash.status, 409);
    assert.match(clash.body.error.message, /^Conflicts with BK-/);
  });

  it('updates the rate and balance, and blocks dropping below what was paid', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const booking = (await book(vehicle, renter, { advance: { amount: 300, method: 'CASH' } })).body;
    assert.equal(booking.paidAmount, 300);
    assert.equal(booking.balance, 150);

    const raised = await staff('PATCH', `/rentals/${booking.id}`, { dailyRate: 200 });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    assert.equal(raised.body.dailyRate, 200);
    assert.equal(raised.body.totalAmount, 800);
    assert.equal(raised.body.paidAmount, 300);
    assert.equal(raised.body.balance, 550);

    const tooLow = await staff('PATCH', `/rentals/${booking.id}`, { dailyRate: 1 });
    assert.equal(tooLow.status, 422);
    assert.match(tooLow.body.error.message, /already paid/);
  });

  it('lets a reservation change its renter', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const first = await addRenter();
    const second = await addRenter();
    const booking = (await book(vehicle, first)).body;
    const edited = await staff('PATCH', `/rentals/${booking.id}`, { renterId: second.id });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.renter.id, second.id);
  });

  it('on an active rental allows rate changes but not dates or renter', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const other = await addRenter();
    const rental = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body;
    assert.equal(rental.status, 'ACTIVE');

    const dates = await staff('PATCH', `/rentals/${rental.id}`, { endDate: addDays(TODAY, 5) });
    assert.equal(dates.status, 422);
    assert.ok(dates.body.error.issues.some((i) => i.path === 'endDate'), JSON.stringify(dates.body));

    const renterChange = await staff('PATCH', `/rentals/${rental.id}`, { renterId: other.id });
    assert.equal(renterChange.status, 422);

    const rate = await staff('PATCH', `/rentals/${rental.id}`, { dailyRate: 150 });
    assert.equal(rate.status, 200, JSON.stringify(rate.body));
    assert.equal(rate.body.dailyRate, 150);
    assert.equal(rate.body.totalAmount, 600);
  });

  it('clears fullPayment on an active rental when a rate increase leaves money owed', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    // 4 days × 100 + 50 deposit = 450; pay in full at hand-over.
    const rental = (
      await book(vehicle, renter, {
        advance: { amount: 450, method: 'CASH' },
        pickup: { checkedPoints: points, confirmFullPayment: true }
      })
    ).body;
    assert.ok(rental.fullPayment);
    assert.equal(rental.balance, 0);

    const raised = await staff('PATCH', `/rentals/${rental.id}`, { dailyRate: 200 });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    assert.equal(raised.body.totalAmount, 800);
    assert.equal(raised.body.balance, 400); // 800 + 50 deposit − 450 paid
    assert.equal(raised.body.fullPayment, null);
  });

  it('refuses edits on completed and cancelled rentals', async () => {
    const vehicle = await addVehicle({ dailyRate: 100, depositAmount: 50 });
    const renter = await addRenter();
    const active = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body;
    assert.equal((await staff('POST', `/rentals/${active.id}/return`, { odometer: 50100, checkedPoints: points })).status, 200);
    const completed = await staff('PATCH', `/rentals/${active.id}`, { notes: 'After return' });
    assert.equal(completed.status, 409);
    assert.match(completed.body.error.message, /completed/);

    const reserved = (await book(await addVehicle({ dailyRate: 100, depositAmount: 50 }), renter)).body;
    assert.equal((await staff('POST', `/rentals/${reserved.id}/cancel`)).status, 200);
    const cancelled = await staff('PATCH', `/rentals/${reserved.id}`, { notes: 'After cancel' });
    assert.equal(cancelled.status, 409);
    assert.match(cancelled.body.error.message, /cancelled/);
  });
});

describe('extra days: extensions and late returns', () => {
  let codes = 0;
  /** An active rental that was due back `daysAgo` days ago: 4 booked days at 1,000. */
  async function overdueRental(daysAgo, overrides = {}) {
    const vehicle = await addVehicle(overrides.vehicle);
    const renter = await addRenter();
    const { Rental, Vehicle } = modelsA();
    const rental = await Rental.create({
      code: `RNT-LATE-${String(++codes).padStart(4, '0')}`,
      renter: renter.id,
      vehicle: vehicle.id,
      status: 'ACTIVE',
      startDate: toDate(addDays(TODAY, -daysAgo - 3)),
      endDate: toDate(addDays(TODAY, -daysAgo)),
      totalDays: 4,
      dailyRate: 1000,
      totalAmount: 4000,
      depositAmount: 0,
      startMileage: 50000,
      ...overrides.rental
    });
    await Vehicle.updateOne({ _id: vehicle.id }, { $set: { status: 'RENTED' } });
    return { id: String(rental._id), vehicle, renter };
  }
  const returnIt = (id, extra = {}) => staff('POST', `/rentals/${id}/return`, { odometer: 50500, checkedPoints: points, ...extra });

  it('charges every late day at the booking rate when the return says nothing', async () => {
    const rental = await overdueRental(3, { rental: { paidAmount: 4000, fullPayment: { at: new Date(), by: { id: 'user_staff', name: 'staff' } } } });
    const { status, body } = await returnIt(rental.id);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(
      body.extraPeriods.map(({ kind, from, to, days, dailyRate, extraCharge }) => ({ kind, from, to, days, dailyRate, extraCharge })),
      [{ kind: 'LATE_RETURN', from: addDays(TODAY, -2), to: TODAY, days: 3, dailyRate: 1000, extraCharge: 3000 }]
    );
    assert.equal(body.extraDays, 3);
    assert.equal(body.totalAmount, 7000);
    assert.equal(body.balance, 3000);
    assert.equal(body.fullPayment, null); // no longer paid in full
    assert.deepEqual(body.extraPeriods[0].by, { id: 'user_staff', name: 'staff' });
  });

  it('takes the days and rate staff choose, and 0 days waives them', async () => {
    const custom = await overdueRental(3);
    const charged = (await returnIt(custom.id, { lateReturn: { days: 2, dailyRate: 1500 } })).body;
    assert.equal(charged.extraPeriods[0].days, 2);
    assert.equal(charged.extraPeriods[0].to, addDays(TODAY, -1));
    assert.equal(charged.totalAmount, 7000);

    const waived = await overdueRental(3);
    const body = (await returnIt(waived.id, { lateReturn: { days: 0 } })).body;
    assert.deepEqual(body.extraPeriods, []);
    assert.equal(body.totalAmount, 4000);
  });

  it('adds nothing to an on-time return', async () => {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const rental = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body;
    const body = (await returnIt(rental.id, { lateReturn: { days: 5, dailyRate: 9999 } })).body;
    assert.deepEqual(body.extraPeriods, []);
    assert.equal(body.totalAmount, rental.totalAmount);
  });

  it('extends an active rental if the vehicle is free, at the rate given', async () => {
    const vehicle = await addVehicle(); // 10,000 a day
    const renter = await addRenter();
    const rental = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body; // today to +3: 40,000
    const next = (await book(vehicle, renter, { startDate: addDays(TODAY, 7), endDate: addDays(TODAY, 8) })).body;

    const { status, body } = await staff('POST', `/rentals/${rental.id}/extend`, { endDate: addDays(TODAY, 5), dailyRate: 12000 });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.endDate, addDays(TODAY, 5));
    assert.equal(body.totalDays, 4); // the booked days
    assert.deepEqual(
      body.extraPeriods.map(({ kind, from, to, days, extraCharge }) => ({ kind, from, to, days, extraCharge })),
      [{ kind: 'EXTENSION', from: addDays(TODAY, 4), to: addDays(TODAY, 5), days: 2, extraCharge: 24000 }]
    );
    assert.equal(body.totalAmount, 64000);

    const clash = await staff('POST', `/rentals/${rental.id}/extend`, { endDate: addDays(TODAY, 7) });
    assert.equal(clash.status, 409);
    assert.match(clash.body.error.message, new RegExp(next.code));
    assert.equal((await staff('POST', `/rentals/${rental.id}/extend`, { endDate: addDays(TODAY, 5) })).status, 422);
    assert.equal((await staff('POST', `/rentals/${next.id}/extend`, { endDate: addDays(TODAY, 9) })).status, 409);

    // Changing the booking's rate keeps the extension's own rate.
    const repriced = (await staff('PATCH', `/rentals/${rental.id}`, { dailyRate: 11000 })).body;
    assert.equal(repriced.totalAmount, 4 * 11000 + 24000);
  });

  it('keeps an extension and a late return, each at its own rate', async () => {
    const rental = await overdueRental(3);
    const extended = (await staff('POST', `/rentals/${rental.id}/extend`, { endDate: addDays(TODAY, -1), dailyRate: 1200 })).body;
    assert.equal(extended.overdue, true); // still due before today
    const body = (await returnIt(rental.id)).body;
    assert.deepEqual(
      body.extraPeriods.map(({ kind, days, dailyRate }) => ({ kind, days, dailyRate })),
      [
        { kind: 'EXTENSION', days: 2, dailyRate: 1200 },
        { kind: 'LATE_RETURN', days: 1, dailyRate: 1000 }
      ]
    );
    assert.equal(body.totalAmount, 4000 + 2400 + 1000);
  });

  it('counts the extra days in an automatic supplier cost', async () => {
    await publish(tenantA, (config) => {
      config.modules.vehicles.thirdPartyVehicles = true;
    });
    try {
      const rental = await overdueRental(2, {
        vehicle: { ownership: 'THIRD_PARTY', supplierCost: { basis: 'DAILY', amount: 300 } },
        rental: { supplierRentalCost: 1200, supplierRentalCostManual: false }
      });
      const body = (await returnIt(rental.id)).body;
      assert.equal(body.supplierRentalCost, 6 * 300);
    } finally {
      await publish(tenantA, (config) => {
        config.modules.vehicles.thirdPartyVehicles = false;
      });
    }
  });
});

describe('extra days with daily-rate-plus-late-fee pricing', () => {
  let codes = 0;
  async function overdueRental(daysAgo) {
    const vehicle = await addVehicle();
    const renter = await addRenter();
    const { Rental, Vehicle } = modelsA();
    const rental = await Rental.create({
      code: `RNT-FEE-${String(++codes).padStart(4, '0')}`,
      renter: renter.id,
      vehicle: vehicle.id,
      status: 'ACTIVE',
      startDate: toDate(addDays(TODAY, -daysAgo - 3)),
      endDate: toDate(addDays(TODAY, -daysAgo)),
      totalDays: 4,
      dailyRate: 1000,
      totalAmount: 4000,
      depositAmount: 0,
      startMileage: 50000
    });
    await Vehicle.updateOne({ _id: vehicle.id }, { $set: { status: 'RENTED' } });
    return String(rental._id);
  }
  const returnIt = (id, extra = {}) => staff('POST', `/rentals/${id}/return`, { odometer: 50500, checkedPoints: points, ...extra });

  before(() =>
    publish(tenantA, (config) => {
      config.modules.rentals.extraDaysPricing = 'dailyRatePlusLateFee';
      config.modules.rentals.defaultLateFee = 2500;
    })
  );
  after(() =>
    publish(tenantA, (config) => {
      config.modules.rentals.extraDaysPricing = 'customRate';
      config.modules.rentals.defaultLateFee = 0;
    })
  );

  it('charges late days at the daily rate plus the default late fee', async () => {
    const body = (await returnIt(await overdueRental(3))).body;
    const [late] = body.extraPeriods;
    assert.deepEqual({ days: late.days, dailyRate: late.dailyRate, extraCharge: late.extraCharge, lateFee: late.lateFee }, { days: 3, dailyRate: 1000, extraCharge: 3000, lateFee: 2500 });
    assert.equal(body.totalAmount, 4000 + 3000 + 2500);
  });

  it('takes the fee staff enter, ignores a custom rate, and keeps a fee when the days are waived', async () => {
    const charged = (await returnIt(await overdueRental(3), { lateReturn: { days: 3, dailyRate: 9999, lateFee: 500 } })).body;
    assert.equal(charged.extraPeriods[0].dailyRate, 1000);
    assert.equal(charged.totalAmount, 4000 + 3000 + 500);

    const feeOnly = (await returnIt(await overdueRental(2), { lateReturn: { days: 0, lateFee: 1500 } })).body;
    assert.deepEqual({ days: feeOnly.extraPeriods[0].days, lateFee: feeOnly.extraPeriods[0].lateFee }, { days: 0, lateFee: 1500 });
    assert.equal(feeOnly.totalAmount, 5500);

    const nothing = (await returnIt(await overdueRental(2), { lateReturn: { days: 0, lateFee: 0 } })).body;
    assert.deepEqual(nothing.extraPeriods, []);
    assert.equal(nothing.totalAmount, 4000);
  });

  it('extends at the daily rate, whatever rate is sent', async () => {
    const vehicle = await addVehicle(); // 10,000 a day
    const renter = await addRenter();
    const rental = (await book(vehicle, renter, { pickup: { checkedPoints: points } })).body;
    const body = (await staff('POST', `/rentals/${rental.id}/extend`, { endDate: addDays(TODAY, 4), dailyRate: 15000 })).body;
    assert.equal(body.extraPeriods[0].dailyRate, 10000);
    assert.equal(body.extraPeriods[0].lateFee, 0);
    assert.equal(body.totalAmount, 50000);
  });
});

describe('booking deposits', () => {
  it('defaults a booking without a deposit to the workspace default, not the vehicle', async () => {
    const vehicle = await addVehicle({ depositAmount: 1234 });
    const renter = await addRenter();
    const { status, body } = await staff('POST', '/rentals', { vehicleId: vehicle.id, renterId: renter.id, startDate: addDays(TODAY, 60), endDate: addDays(TODAY, 63) });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.depositAmount, 25000); // rules.defaultDepositAmount of the Sri Lanka template
    const typed = await book(vehicle, renter, { startDate: addDays(TODAY, 70), endDate: addDays(TODAY, 72), depositAmount: 5000 });
    assert.equal(typed.body.depositAmount, 5000);
    const availability = await staff('GET', `/vehicles/availability?startDate=${addDays(TODAY, 80)}&endDate=${addDays(TODAY, 82)}`);
    assert.equal(availability.body.vehicles.find((v) => v.vehicle.id === vehicle.id).depositAmount, 25000);
  });
});
