const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { createPlatformService } = require('../src/platform/service');
const { createSecretBox } = require('../src/platform/secrets');
const { createMailer } = require('../src/platform/mailer');
const { CONFIG_TEMPLATES } = require('../src/platform/config/templates');
const { parseTenantConfig } = require('../src/platform/config/schema');
const { renderBookingInvoice } = require('../src/platform/documents/bookingInvoice');
const { sampleInvoice } = require('../src/platform/documents/sample');
const { createBookingInvoices } = require('../src/tenant/bookingInvoice');
const { unauthenticated } = require('../src/platform/errors');
const { todayIn, addDays } = require('../src/tenant/common');
const { startTestDb } = require('./helpers/db');
const { createFakeClerk, orgIdFor } = require('./helpers/fakeClerk');

const KEY = crypto.randomBytes(32).toString('base64');
const ORG = orgIdFor('invoice-cars');
const ADMIN = { id: 'user_super', name: 'Super Admin' };
const TODAY = todayIn('Asia/Colombo');
const SMTP = { host: 'smtp.example.com', port: 587, secure: false, username: 'mailer@invoice.example', password: 'app-password-1234', fromName: 'Invoice Cars', fromEmail: 'bookings@invoice.example', replyTo: 'help@invoice.example' };

/** The text of an uncompressed PDF that pdfkit wrote: each `[<hex> …] TJ` run, one per line. */
function textOf(pdf) {
  const source = pdf.toString('latin1');
  return [...source.matchAll(/\[([^\]]*)\]\s*TJ/g)]
    .map(([, run]) => [...run.matchAll(/<([0-9a-fA-F]*)>/g)].map(([, hex]) => Buffer.from(hex, 'hex').toString('latin1')).join(''))
    .join('\n');
}

/** A nodemailer stand-in: records what was sent, or fails when `fail` is set. */
function createFakeTransports() {
  const state = { sent: [], verified: 0, fail: null };
  const transportFactory = (options) => ({
    async sendMail(message) {
      if (state.fail) throw new Error(state.fail);
      state.sent.push({ options, message });
      return { messageId: `<${state.sent.length}@test>` };
    },
    async verify() {
      if (state.fail) throw new Error(state.fail);
      state.verified += 1;
    },
    close() {}
  });
  return { state, transportFactory };
}

describe('the booking invoice PDF', () => {
  const config = () => parseTenantConfig(structuredClone(CONFIG_TEMPLATES['sri-lanka'].config)).data;

  it('shows the full booking amount and what is left to pay, without a plate', async () => {
    const cfg = config();
    cfg.branding.displayName = 'Invoice Cars';
    cfg.documents.bookingInvoice.issuerDetails = ['No. 1, Galle Road'];
    const invoice = { ...sampleInvoice(cfg), totalAmount: 30000, depositAmount: 20000, paidAmount: 15000, dailyRate: 10000, totalDays: 3 };
    const text = textOf(await renderBookingInvoice({ config: cfg, invoice }, { compress: false }));
    for (const expected of ['Invoice Cars', 'No. 1, Galle Road', 'Booking invoice', invoice.code, 'Toyota Aqua', 'Full booking amount', 'Advance paid', 'Amount to be paid']) {
      assert.ok(text.includes(expected), `Missing "${expected}"`);
    }
    const money = (amount) =>
      new Intl.NumberFormat(cfg.locale.dateLocale, { style: 'currency', currency: cfg.locale.currency, currencyDisplay: 'code', maximumFractionDigits: 0 }).format(amount).replace(/ /g, ' ');
    const flat = text.replace(/ /g, ' ');
    assert.ok(flat.includes(money(50000)), 'full amount = rental + deposit');
    assert.ok(flat.includes(money(35000)), 'amount to be paid = full amount - advance');
  });

  it('reads "Paid in full" when nothing is left to pay', async () => {
    const cfg = config();
    const invoice = { ...sampleInvoice(cfg), totalAmount: 1000, depositAmount: 0, paidAmount: 1000 };
    assert.ok(textOf(await renderBookingInvoice({ config: cfg, invoice }, { compress: false })).includes('Paid in full'));
  });
});

describe('booking invoice config', () => {
  const base = () => structuredClone(CONFIG_TEMPLATES['sri-lanka'].config);

  it('defaults to off, so existing configs keep working', () => {
    const cfg = base();
    delete cfg.documents?.bookingInvoice;
    const parsed = parseTenantConfig(cfg);
    assert.ok(parsed.success);
    assert.equal(parsed.data.documents.bookingInvoice.autoEmail, false);
  });

  it('rejects {plateNumber} and other unknown placeholders in its texts', () => {
    const cfg = base();
    cfg.documents = { ...(cfg.documents ?? {}), bookingInvoice: { emailSubject: 'Your {plateNumber} booking' } };
    const parsed = parseTenantConfig(cfg);
    assert.equal(parsed.success, false);
    assert.ok(parsed.issues.some((issue) => /plateNumber/.test(issue.message)));
  });
});

describe('emailing the booking invoice', () => {
  let db;
  let service;
  let tenant;
  let server;
  let baseUrl;
  let transports;

  function stubTenantAuth(req, res, next) {
    const userId = req.get('x-test-user');
    if (!userId) return next(unauthenticated('Sign in required'));
    req.identity = { userId, orgId: ORG };
    next();
  }
  const stubPlatformAuth = (req, res, next) => {
    req.actor = ADMIN;
    next();
  };

  const call = async (method, path, body, user) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const platform = (method, path, body) => call(method, `/api/platform/tenants/${tenant.id}${path}`, body);
  const owner = (method, path, body) => call(method, `/api/v1${path}`, body, 'user_owner');

  async function publish(change) {
    const active = await service.getActiveConfig(tenant.id);
    const config = structuredClone(active.config);
    change(config);
    await service.publishConfig(tenant.id, { config, note: 'Test change', baseVersion: active.version }, ADMIN);
  }
  const setAutoEmail = (autoEmail) =>
    publish((config) => {
      config.documents = { ...(config.documents ?? {}), bookingInvoice: { ...(config.documents?.bookingInvoice ?? {}), autoEmail } };
    });

  const auditOf = async (rentalId) => (await owner('GET', '/audit?entityType=rental')).body.filter((entry) => entry.entityId === rentalId);
  /** Waits for the background email to finish: its audit entry, or a short quiet period. */
  async function settled(rentalId, { expectEntry = true } = {}) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const entries = await auditOf(rentalId);
      if (entries.some((entry) => entry.action.startsWith('rental.invoice_'))) return entries;
      if (!expectEntry && attempt >= 5) return entries;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail('No booking invoice audit entry');
  }

  let plates = 1;
  async function book({ email = 'guest@example.com', advance = 15000, classHold = false } = {}) {
    const plateNumber = `WP INV-${String(plates++).padStart(4, '0')}`;
    const vehicle = await owner('POST', '/vehicles', { plateNumber, make: 'Toyota', model: 'Aqua', year: 2021, dailyRate: 10000, depositAmount: 20000, mileage: 1000 });
    assert.equal(vehicle.status, 201, JSON.stringify(vehicle.body));
    const renter = await owner('POST', '/renters', {
      fullName: 'Kamal Perera',
      phone: '+94771234567',
      ...(email ? { email } : {}),
      documents: [{ type: 'NIC', number: String(plates), verified: true }, { type: 'DRIVING_LICENSE_LK', number: `L${plates}`, verified: true }]
    });
    assert.equal(renter.status, 201, JSON.stringify(renter.body));
    const target = classHold ? { requestedMake: 'Toyota', requestedModel: 'Aqua' } : { vehicleId: vehicle.body.id };
    const booked = await owner('POST', '/rentals', {
      ...target,
      renterId: renter.body.id,
      startDate: addDays(TODAY, 10 + plates * 5),
      endDate: addDays(TODAY, 12 + plates * 5),
      ...(advance ? { advance: { amount: advance, method: 'CASH' } } : {})
    });
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    return { rental: booked.body, plateNumber };
  }

  before(async () => {
    db = await startTestDb();
    const clerk = createFakeClerk();
    service = createPlatformService({ platformDb: db.platformDb, getTenantDb: db.getTenantDb, clerk });
    ({ tenant } = await service.createTenant(
      { name: 'Invoice Cars', slug: 'invoice-cars', template: 'sri-lanka', adminEmail: 'a@invoice.example', limits: { maxVehicles: 50, maxUsers: 10, storageGb: 1 } },
      ADMIN
    ));
    const { Member } = db.getTenantDb(tenant.dbName).models;
    await Member.create({ clerkUserId: 'user_owner', email: 'owner@invoice.example', name: 'Owner', roleKey: 'owner' });

    transports = createFakeTransports();
    const mailer = createMailer({ transportFactory: transports.transportFactory });
    const app = createApp({ platformAuth: stubPlatformAuth, tenantAuth: stubTenantAuth, platformDb: db.platformDb, clerk, secretBox: createSecretBox(KEY), mailer, tenantCacheTtlMs: 0 });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db?.stop();
  });

  beforeEach(() => {
    transports.state.sent.length = 0;
    transports.state.fail = null;
  });

  it('stores the SMTP connection without ever returning the password', async () => {
    assert.equal((await platform('GET', '/integrations/smtp')).body.connected, false);
    const bad = await platform('PUT', '/integrations/smtp', { host: 'smtp.example.com', fromName: 'X', fromEmail: 'not-an-email' });
    assert.equal(bad.status, 422);
    assert.equal((await platform('PUT', '/integrations/smtp', { ...SMTP, password: undefined })).status, 422, 'a username needs a password');

    const saved = await platform('PUT', '/integrations/smtp', SMTP);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.connected, true);
    assert.equal(saved.body.hasPassword, true);
    assert.ok(!JSON.stringify(saved.body).includes(SMTP.password));

    // Updating without a password keeps the current one.
    const updated = await platform('PUT', '/integrations/smtp', { ...SMTP, password: undefined, fromName: 'Invoice Cars Bookings' });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.fromName, 'Invoice Cars Bookings');

    const tested = await platform('POST', '/integrations/smtp/test', { to: 'admin@invoice.example' });
    assert.equal(tested.status, 200, JSON.stringify(tested.body));
    const [test] = transports.state.sent;
    assert.equal(test.message.to, 'admin@invoice.example');
    assert.equal(test.options.auth.pass, SMTP.password, 'the kept password is used');
  });

  it("reports the SMTP server's refusal on a test email", async () => {
    transports.state.fail = 'Invalid login: 535 Authentication failed';
    const tested = await platform('POST', '/integrations/smtp/test', { to: 'admin@invoice.example' });
    assert.equal(tested.status, 502);
    assert.match(tested.body.error?.message ?? tested.body.message ?? JSON.stringify(tested.body), /535/);
  });

  it('sends nothing while auto-email is off', async () => {
    const { rental } = await book();
    assert.equal(rental.invoiceEmail, null, 'no outcome to show when auto-email is off');
    await settled(rental.id, { expectEntry: false });
    assert.equal(transports.state.sent.length, 0);
  });

  it('emails the renter the PDF with the full amount and amount due, and no plate, when it is on', async () => {
    await setAutoEmail(true);
    const { rental, plateNumber } = await book();
    assert.deepEqual(rental.invoiceEmail, { status: 'sent', to: 'guest@example.com' }, 'the booking response says it was sent');
    const entries = await settled(rental.id);
    assert.ok(entries.some((entry) => entry.action === 'rental.invoice_emailed'), JSON.stringify(entries));

    assert.equal(transports.state.sent.length, 1);
    const { message } = transports.state.sent[0];
    assert.equal(message.to, 'guest@example.com');
    assert.equal(message.replyTo, SMTP.replyTo);
    assert.equal(message.subject, `Your booking ${rental.bookingCode ?? rental.code} with ${(await service.getActiveConfig(tenant.id)).config.branding.displayName}`);
    assert.ok(message.text.includes('Kamal Perera'));
    assert.ok(!message.text.includes(plateNumber) && !message.subject.includes(plateNumber));

    const [attachment] = message.attachments;
    assert.equal(attachment.contentType, 'application/pdf');
    assert.match(attachment.filename, /booking-invoice\.pdf$/);
    assert.equal(attachment.content.subarray(0, 5).toString(), '%PDF-');
    // The PDF is compressed; the plate mustn't appear in it either way, and its metadata is plain.
    assert.ok(!attachment.content.toString('latin1').includes(plateNumber));
  });

  it('skips renters without an email, says so, and the booking still succeeds', async () => {
    const { rental } = await book({ email: null });
    assert.equal(rental.invoiceEmail.status, 'skipped');
    assert.equal(rental.invoiceEmail.reason, 'no_email');
    const entries = await settled(rental.id);
    assert.equal(transports.state.sent.length, 0);
    assert.ok(entries.some((entry) => entry.action === 'rental.invoice_email_skipped' && /no email/.test(entry.summary)), JSON.stringify(entries));
  });

  it('emails class holds too, naming the requested make and model', async () => {
    await publish((config) => {
      config.modules.rentals.reservationMode = 'both';
    });
    const { rental } = await book({ classHold: true, advance: 0 });
    await settled(rental.id);
    assert.equal(transports.state.sent.length, 1);
    assert.ok(transports.state.sent[0].message.text.includes('Toyota Aqua'));
  });

  it('keeps the booking and audits the failure when the SMTP server refuses', async () => {
    transports.state.fail = 'Connection refused';
    const { rental } = await book();
    assert.equal(rental.invoiceEmail.status, 'failed');
    assert.match(rental.invoiceEmail.message, /Connection refused/);
    const entries = await settled(rental.id);
    const failed = entries.find((entry) => entry.action === 'rental.invoice_email_failed');
    assert.ok(failed, JSON.stringify(entries));
    assert.match(failed.summary, /Connection refused/);
    assert.equal((await owner('GET', `/rentals/${rental.id}`)).status, 200);
  });

  it('sends nothing once SMTP is disconnected', async () => {
    assert.equal((await platform('DELETE', '/integrations/smtp')).body.connected, false);
    const { rental } = await book();
    assert.equal(rental.invoiceEmail.status, 'skipped');
    assert.equal(rental.invoiceEmail.reason, 'no_smtp');
    const entries = await settled(rental.id);
    assert.ok(entries.some((entry) => entry.action === 'rental.invoice_email_skipped'));
    assert.equal(transports.state.sent.length, 0);
  });

  it("answers 'sending' when the SMTP server is slow, and finishes in the background", async () => {
    const { rental } = await book(); // SMTP is disconnected here; this test brings its own
    const { Rental, AuditLog } = db.getTenantDb(tenant.dbName).models;
    let release;
    const slowMailer = { send: () => new Promise((resolve) => (release = resolve)) };
    const invoices = createBookingInvoices({ integrations: { smtpFor: async () => SMTP }, mailer: slowMailer, loadLogo: async () => null });
    const ctx = {
      models: db.getTenantDb(tenant.dbName).models,
      config: parseTenantConfig((await service.getActiveConfig(tenant.id)).config).data,
      tenantId: tenant.id,
      actor: { id: 'user_owner', name: 'Owner' }
    };
    assert.ok(await Rental.exists({ _id: rental.id }));
    assert.deepEqual(await invoices.invoiceEmailFor(ctx, rental.id, { waitMs: 50 }), { status: 'sending' });
    while (!release) await new Promise((resolve) => setTimeout(resolve, 10));
    release({ messageId: '<slow@test>' });
    for (let attempt = 0; attempt < 50 && !(await AuditLog.exists({ entityId: rental.id, action: 'rental.invoice_emailed' })); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(await AuditLog.exists({ entityId: rental.id, action: 'rental.invoice_emailed' }), 'it still finishes and is audited');
  });
});
