const { DEFAULT_DOCUMENTS } = require('../platform/config/schema');
const { renderBookingInvoice, invoiceFilename, invoicePlaceholders, fill } = require('../platform/documents/bookingInvoice');
const { renterDetails } = require('../platform/documents/returnReceipt');
const { fetchLogo } = require('../platform/documents/images');
const { findOr404, dateString } = require('./common');
const { recordAudit } = require('./audit');

/**
 * The booking invoice: a PDF with the full booking amount and what's left to
 * pay, emailed to the renter when staff place a booking, if the tenant turned
 * on `documents.bookingInvoice.autoEmail`. It goes through the tenant's own
 * SMTP server (the `email.smtp` integration). Sending never fails the
 * booking: the outcome is written to the tenant's audit log, and returned with
 * the booking (`invoiceEmail`) when it's known within INVOICE_WAIT_MS.
 *
 * Outcome: null when auto-email is off, otherwise
 *   { status: 'sent', to } | { status: 'skipped', reason: 'no_smtp' | 'no_email', message }
 *   | { status: 'failed', to, message } | { status: 'sending' } (still going after the wait)
 */

/** How long a booking waits for its invoice email before answering anyway (the email carries on). */
const INVOICE_WAIT_MS = 8_000;

const SKIP_MESSAGES = {
  no_smtp: "The workspace's SMTP server isn't connected",
  no_email: 'The renter has no email address'
};
function createBookingInvoices({ integrations, mailer, loadLogo = fetchLogo }) {
  const settingsOf = (config) => (config.documents ?? DEFAULT_DOCUMENTS).bookingInvoice ?? DEFAULT_DOCUMENTS.bookingInvoice;

  /** The rental as invoice data (src/platform/documents/bookingInvoice.js). The plate is never read. */
  async function invoiceOf(ctx, rentalId) {
    const rental = await findOr404(ctx.models.Rental, rentalId, 'Rental', {
      populate: { vehicle: 'make model year', renter: 'profileId fullName phone email address country' }
    });
    const renter = rental.renter ?? {};
    const vehicle = rental.vehicle ?? {};
    return {
      rental,
      renterEmail: renter.email ?? null,
      invoice: {
        code: rental.bookingCode ?? rental.code,
        renter: { fullName: renter.fullName ?? '', profileId: renter.profileId ?? '', phone: renter.phone ?? '', details: renterDetails(ctx.config, renter) },
        vehicle: { make: vehicle.make ?? rental.requestedMake ?? '', model: vehicle.model ?? rental.requestedModel ?? '', year: vehicle.year ?? null },
        startDate: dateString(rental.startDate),
        endDate: dateString(rental.endDate),
        totalDays: rental.totalDays,
        billableDays: rental.billableDays ?? null,
        dailyRate: rental.dailyRate,
        totalAmount: rental.totalAmount,
        depositAmount: rental.depositAmount,
        paidAmount: rental.paidAmount ?? 0,
        issuedAt: new Date()
      }
    };
  }

  /** Builds the booking invoice PDF of a rental. */
  async function build(ctx, rentalId) {
    const { invoice, renterEmail, rental } = await invoiceOf(ctx, rentalId);
    const config = { ...ctx.config, documents: { ...(ctx.config.documents ?? DEFAULT_DOCUMENTS), bookingInvoice: settingsOf(ctx.config) } };
    const logo = await loadLogo(config.branding.logoUrl);
    const body = await renderBookingInvoice({ config, invoice, logo });
    return { filename: invoiceFilename(invoice.code), contentType: 'application/pdf', body, invoice, renterEmail, rental, config };
  }

  const audit = (ctx, rentalId, action, summary) =>
    recordAudit(ctx, { action, entityType: 'rental', entityId: String(rentalId), summary }).catch((error) =>
      console.error(`[booking-invoice] Couldn't audit ${action}: ${error.message}`)
    );

  async function skip(ctx, rentalId, reason, code) {
    const message = SKIP_MESSAGES[reason];
    await audit(ctx, rentalId, 'rental.invoice_email_skipped', `Didn't email booking invoice${code ? ` ${code}` : ''}: ${message}`);
    return { status: 'skipped', reason, message };
  }

  /**
   * Emails the booking invoice to the renter when the tenant has auto-email
   * on, the renter has an email and the tenant's SMTP is connected. Returns
   * the outcome (see above); never throws.
   */
  async function emailOnBooking(ctx, rentalId) {
    const settings = settingsOf(ctx.config);
    if (!settings.autoEmail || !integrations || !mailer) return null;
    let built;
    try {
      const smtp = await integrations.smtpFor(ctx.tenantId);
      if (!smtp) return await skip(ctx, rentalId, 'no_smtp');
      built = await build(ctx, rentalId);
      if (!built.renterEmail) return await skip(ctx, rentalId, 'no_email', built.invoice.code);

      const values = invoicePlaceholders(built.config, built.invoice);
      await mailer.send(smtp, {
        to: built.renterEmail,
        subject: fill(settings.emailSubject, values),
        text: fill(settings.emailBody, values),
        attachments: [{ filename: built.filename, content: built.body, contentType: 'application/pdf' }]
      });
      await audit(ctx, rentalId, 'rental.invoice_emailed', `Emailed booking invoice ${built.invoice.code} to ${built.renterEmail}`);
      return { status: 'sent', to: built.renterEmail };
    } catch (error) {
      const message = String(error.message).slice(0, 300);
      console.error(`[booking-invoice] Tenant ${ctx.tenantId}, rental ${rentalId}: ${message}`);
      await audit(ctx, rentalId, 'rental.invoice_email_failed', `Couldn't email booking invoice${built ? ` ${built.invoice.code} to ${built.renterEmail}` : ''}: ${message}`);
      return { status: 'failed', to: built?.renterEmail ?? null, message };
    }
  }

  /**
   * Starts the booking's invoice email and waits for it up to `waitMs`. If it
   * isn't done by then, answers { status: 'sending' } and lets it finish.
   */
  async function invoiceEmailFor(ctx, rentalId, { waitMs = INVOICE_WAIT_MS } = {}) {
    const sending = emailOnBooking(ctx, rentalId).catch((error) => {
      console.error(`[booking-invoice] ${error.message}`);
      return { status: 'failed', to: null, message: error.message };
    });
    let timer;
    const stillSending = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: 'sending' }), waitMs);
    });
    try {
      return await Promise.race([sending, stillSending]);
    } finally {
      clearTimeout(timer);
    }
  }

  return { build, emailOnBooking, invoiceEmailFor };
}

module.exports = { createBookingInvoices, INVOICE_WAIT_MS };
