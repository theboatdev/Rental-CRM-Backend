const PDFDocument = require('pdfkit');
const { fillPlaceholders, BOOKING_INVOICE_PLACEHOLDERS } = require('../config/documents');
const { pdfText, formattersFor, isEmbeddableImage } = require('./returnReceipt');

/**
 * The booking invoice: the PDF a new booking is emailed to the renter as
 * (src/tenant/bookingInvoice.js). It shows the booking, the full booking
 * amount and what's left to pay. It names the vehicle by make and model
 * only, never by plate: the plate isn't part of `invoice` at all.
 *
 * `renderBookingInvoice` is a pure function of the config and an `invoice`
 * (plain data, built from a real booking or by ./sample.js for the preview).
 *
 * invoice = {
 *   code,                                     // the booking code, e.g. BK-2026-0042
 *   renter: { fullName, profileId, phone, details: [{ label, value }] },
 *   vehicle: { make, model, year },           // year may be null
 *   startDate, endDate: 'YYYY-MM-DD', totalDays, billableDays,
 *   dailyRate, totalAmount, depositAmount, paidAmount,
 *   issuedAt: Date
 * }
 */

const REGULAR = 'Helvetica';
const BOLD = 'Helvetica-Bold';
const COLORS = { ink: '#111827', muted: '#6B7280', line: '#E5E7EB', paper: '#F9FAFB', danger: '#B91C1C', success: '#047857' };
const MARGIN = 44;

const labelOf = (config, section, key) => config.fields[section].builtIn[key]?.label ?? key;

/** The full booking amount (rental and deposit), the advance paid, and what's left to pay. */
function amountsOf(invoice) {
  const total = invoice.totalAmount + invoice.depositAmount;
  const paid = invoice.paidAmount ?? 0;
  return { total, paid, due: Math.max(0, total - paid) };
}

const vehicleNameOf = (invoice) => `${invoice.vehicle.make ?? ''} ${invoice.vehicle.model ?? ''}`.trim();

/** The values of the booking invoice's {placeholders}, formatted for the tenant. */
function invoicePlaceholders(config, invoice) {
  const format = formattersFor(config.locale);
  const { total, due } = amountsOf(invoice);
  return {
    businessName: config.branding.displayName,
    renterName: invoice.renter.fullName,
    vehicle: vehicleNameOf(invoice),
    bookingCode: invoice.code,
    startDate: format.day(invoice.startDate),
    endDate: format.day(invoice.endDate),
    totalAmount: format.money(total),
    amountDue: format.money(due)
  };
}

const fill = (text, values) => fillPlaceholders(text, values, BOOKING_INVOICE_PLACEHOLDERS);

const invoiceFilename = (code) => `${String(code).replace(/[^A-Za-z0-9-]+/g, '_')}-booking-invoice.pdf`;

/** `hex` mixed with white; `amount` 1 is white. */
function tint(hex, amount) {
  const value = Number.parseInt(hex.slice(1), 16);
  const mix = (channel) => Math.round(channel + (255 - channel) * amount);
  return `#${[value >> 16, (value >> 8) & 255, value & 255].map((channel) => mix(channel).toString(16).padStart(2, '0')).join('')}`;
}

/** Renders the booking invoice to PDF bytes. `compress: false` keeps the content streams readable, for tests. */
function renderBookingInvoice({ config, invoice, logo = null }, { compress = true } = {}) {
  const settings = config.documents.bookingInvoice;
  const { branding } = config;
  const format = formattersFor(config.locale);
  const brand = branding.primaryColor;
  const vehicleName = vehicleNameOf(invoice);
  const placeholders = invoicePlaceholders(config, invoice);

  const doc = new PDFDocument({
    size: settings.paperSize,
    margin: MARGIN,
    compress,
    info: {
      Title: pdfText(`${settings.title} ${invoice.code}`),
      Author: pdfText(branding.displayName),
      Subject: pdfText(`${invoice.code}: ${vehicleName} booked by ${invoice.renter.fullName}`),
      Creator: pdfText(branding.displayName),
      CreationDate: invoice.issuedAt
    }
  });

  const left = MARGIN;
  const width = doc.page.width - MARGIN * 2;
  let y = MARGIN;

  const measure = (text, textWidth, { font = REGULAR, size = 9 } = {}) => {
    doc.font(font).fontSize(size);
    return doc.heightOfString(pdfText(text), { width: textWidth, lineGap: 1.5 });
  };
  const write = (text, x, top, textWidth, { font = REGULAR, size = 9, color = COLORS.ink, align = 'left', characterSpacing = 0 } = {}) => {
    doc.font(font).fontSize(size).fillColor(color);
    doc.text(pdfText(text), x, top, { width: textWidth, align, lineGap: 1.5, characterSpacing });
    return measure(text, textWidth, { font, size });
  };
  const caption = (text, x, top, textWidth, options = {}) =>
    write(String(text).toUpperCase(), x, top, textWidth, { font: BOLD, size: 7, color: COLORS.muted, characterSpacing: 0.6, ...options });
  const rule = (top) => doc.moveTo(left, top).lineTo(left + width, top).lineWidth(0.75).strokeColor(COLORS.line).stroke();

  // --- Header: the business on the left, the document on the right ---
  const header = () => {
    const leftWidth = width * 0.55;
    const rightX = left + width * 0.58;
    const rightWidth = width * 0.42;
    let leftY = y;
    if (isEmbeddableImage(logo)) {
      try {
        const image = doc.openImage(logo);
        const scale = Math.min(150 / image.width, 48 / image.height, 1);
        doc.image(image, left, leftY, { width: image.width * scale, height: image.height * scale });
        leftY += image.height * scale + 8;
      } catch {
        // No logo then.
      }
    }
    leftY += write(branding.displayName, left, leftY, leftWidth, { font: BOLD, size: 15 }) + 2;
    if (branding.tagline) leftY += write(branding.tagline, left, leftY, leftWidth, { size: 8.5, color: COLORS.muted }) + 2;
    for (const line of settings.issuerDetails) leftY += write(line, left, leftY, leftWidth, { size: 8.5 }) + 1;
    const contact = [branding.supportPhone, branding.supportEmail].filter(Boolean).join('   ·   ');
    if (contact) leftY += write(contact, left, leftY, leftWidth, { size: 8.5, color: COLORS.muted });

    let rightY = y;
    rightY += write(settings.title, rightX, rightY, rightWidth, { font: BOLD, size: 14, color: brand, align: 'right' }) + 8;
    const meta = [
      ['Invoice no.', invoice.code],
      ['Issued', format.dayOf(invoice.issuedAt)],
      ...(invoice.renter.profileId ? [['Renter ID', invoice.renter.profileId]] : [])
    ];
    for (const [label, value] of meta) {
      write(label, rightX, rightY, rightWidth * 0.45, { size: 8.5, color: COLORS.muted });
      rightY += write(value, rightX + rightWidth * 0.45, rightY, rightWidth * 0.55, { font: BOLD, size: 8.5, align: 'right' }) + 3;
    }
    y = Math.max(leftY, rightY) + 12;
    doc.rect(left, y, width, 2).fill(brand);
    y += 18;
  };

  // --- Billed to, and the booking ---
  const parties = () => {
    const columnWidth = (width - 24) / 2;
    const block = (x, title, lines) => {
      let blockY = y + caption(title, x, y, columnWidth) + 4;
      for (const [text, options] of lines) blockY += write(text, x, blockY, columnWidth, options) + 2;
      return blockY;
    };
    const { renter } = invoice;
    const renterBottom = block(left, `Billed to (${labelOf(config, 'rentals', 'renter')})`, [
      [renter.fullName, { font: BOLD, size: 10.5 }],
      [[renter.profileId, renter.phone].filter(Boolean).join('   ·   '), { color: COLORS.muted }],
      ...renter.details.map((detail) => [`${detail.label}: ${detail.value}`, {}])
    ]);
    const chargedDays = invoice.billableDays ?? invoice.totalDays;
    const bookingBottom = block(left + columnWidth + 24, 'Booking', [
      [[vehicleName, invoice.vehicle.year].filter(Boolean).join(' · '), { font: BOLD, size: 10.5 }],
      [`${format.day(invoice.startDate)} – ${format.day(invoice.endDate)}`, {}],
      [`${format.number(chargedDays)} ${chargedDays === 1 ? 'day' : 'days'}`, { color: COLORS.muted }]
    ]);
    y = Math.max(renterBottom, bookingBottom) + 20;
  };

  // --- Charges, the full amount and what's left to pay ---
  const charges = () => {
    const padding = 6;
    const columns = [
      { title: 'Description' },
      { title: 'Quantity', width: 70, align: 'right' },
      { title: labelOf(config, 'rentals', 'dailyRate'), width: 95, align: 'right' },
      { title: 'Amount', width: 95, align: 'right' }
    ];
    const fixed = columns.reduce((sum, column) => sum + (column.width ?? 0), 0);
    const widths = columns.map((column) => column.width ?? width - fixed);
    const xOf = (index) => left + widths.slice(0, index).reduce((sum, w) => sum + w, 0);
    const cellWidth = (index) => widths[index] - padding * 2;

    doc.rect(left, y, width, 20).fill(tint(brand, 0.88));
    columns.forEach((column, index) => caption(column.title, xOf(index) + padding, y + 7, cellWidth(index), { color: COLORS.ink, align: column.align ?? 'left' }));
    y += 20;

    const chargedDays = invoice.billableDays ?? invoice.totalDays;
    const rows = [[`Vehicle rental: ${vehicleName || 'Vehicle'}`, `${format.number(chargedDays)} ${chargedDays === 1 ? 'day' : 'days'}`, format.money(invoice.dailyRate), format.money(invoice.totalAmount)]];
    if (invoice.depositAmount > 0) rows.push([`${labelOf(config, 'rentals', 'depositAmount')} (refundable)`, '', '', format.money(invoice.depositAmount)]);
    for (const cells of rows) {
      const height = Math.max(...cells.map((cell, index) => measure(cell, cellWidth(index)))) + padding * 2;
      cells.forEach((cell, index) => write(cell, xOf(index) + padding, y + padding, cellWidth(index), { align: columns[index].align ?? 'left' }));
      y += height;
      rule(y);
    }

    const { total, paid, due } = amountsOf(invoice);
    const boxWidth = 260;
    const boxX = left + width - boxWidth;
    y += 12;
    const line = (label, value, { bold = false, color = COLORS.ink, size = 9 } = {}) => {
      const font = bold ? BOLD : REGULAR;
      write(label, boxX + 6, y, boxWidth * 0.55, { font, size, color: bold ? color : COLORS.muted });
      y += write(value, boxX + boxWidth * 0.55, y, boxWidth * 0.45 - 6, { font, size, color, align: 'right' }) + 6;
    };
    line('Full booking amount', format.money(total), { bold: true, size: 10 });
    if (paid > 0) line('Advance paid', format.money(-paid));
    doc.moveTo(boxX, y).lineTo(boxX + boxWidth, y).lineWidth(1).strokeColor(COLORS.ink).stroke();
    y += 6;
    line('Amount to be paid', due > 0 ? format.money(due) : 'Paid in full', { bold: true, size: 11, color: due > 0 ? COLORS.danger : COLORS.success });
    y += 18;
  };

  const closing = () => {
    const footer = fill(settings.footer, placeholders);
    if (!footer) return;
    rule(y);
    y += 12;
    write(footer, left, y, width, { size: 8.5, color: COLORS.muted, align: 'center' });
  };

  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    header();
    parties();
    charges();
    closing();
    doc.end();
  });
}

module.exports = { renderBookingInvoice, invoiceFilename, invoicePlaceholders, amountsOf, fill };
