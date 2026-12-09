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
 * SMTP server (the `email.smtp` integration). Sending never fails or holds up
 * the booking: the outcome is written to the tenant's audit log instead.
 */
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

  /**
   * Emails the booking invoice to the renter when the tenant has auto-email
   * on, the renter has an email and the tenant's SMTP is connected; otherwise
   * does nothing. Never throws.
   */
  async function emailOnBooking(ctx, rentalId) {
    const settings = settingsOf(ctx.config);
    if (!settings.autoEmail || !integrations || !mailer) return { sent: false, reason: 'off' };
    let built;
    try {
      const smtp = await integrations.smtpFor(ctx.tenantId);
      if (!smtp) return { sent: false, reason: 'no_smtp' };
      built = await build(ctx, rentalId);
      if (!built.renterEmail) return { sent: false, reason: 'no_email' };

      const values = invoicePlaceholders(built.config, built.invoice);
      await mailer.send(smtp, {
        to: built.renterEmail,
        subject: fill(settings.emailSubject, values),
        text: fill(settings.emailBody, values),
        attachments: [{ filename: built.filename, content: built.body, contentType: 'application/pdf' }]
      });
      await recordAudit(ctx, {
        action: 'rental.invoice_emailed',
        entityType: 'rental',
        entityId: String(rentalId),
        summary: `Emailed booking invoice ${built.invoice.code} to ${built.renterEmail}`
      });
      return { sent: true };
    } catch (error) {
      console.error(`[booking-invoice] Tenant ${ctx.tenantId}, rental ${rentalId}: ${error.message}`);
      await recordAudit(ctx, {
        action: 'rental.invoice_email_failed',
        entityType: 'rental',
        entityId: String(rentalId),
        summary: `Couldn't email booking invoice${built ? ` ${built.invoice.code} to ${built.renterEmail}` : ''}: ${String(error.message).slice(0, 300)}`
      }).catch(() => {});
      return { sent: false, reason: 'failed', error: error.message };
    }
  }

  return { build, emailOnBooking };
}

module.exports = { createBookingInvoices };
