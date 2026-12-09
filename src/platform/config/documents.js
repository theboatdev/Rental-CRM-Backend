/**
 * The documents a tenant's app can issue, configured under `documents` in
 * the tenant config:
 * - the return receipt: the PDF bill a completed rental downloads as, which
 *   confirms the vehicle came back (src/platform/documents/returnReceipt.js);
 * - the booking invoice: the PDF a booking can be emailed to the renter as,
 *   with the full booking amount and what's left to pay. It never shows the
 *   vehicle's plate (src/platform/documents/bookingInvoice.js).
 *
 * Their texts can name the rental with placeholders such as `{renterName}`,
 * filled in when the PDF or email is made. Each document has its own set;
 * the admin dashboard lists them from GET /api/platform/meta
 * (`documentPlaceholders`).
 */
const RETURN_RECEIPT_PLACEHOLDERS = [
  { key: 'businessName', description: 'The business name (branding.displayName)' },
  { key: 'renterName', description: "The renter's full name" },
  { key: 'vehicle', description: 'Make and model, e.g. Toyota Aqua' },
  { key: 'plateNumber', description: "The vehicle's registration plate" },
  { key: 'rentalCode', description: 'The rental code, e.g. RNT-2026-0042' },
  { key: 'returnDate', description: 'The day the vehicle came back' }
];

/** No plate number on purpose: the booking invoice never shows it. */
const BOOKING_INVOICE_PLACEHOLDERS = [
  { key: 'businessName', description: 'The business name (branding.displayName)' },
  { key: 'renterName', description: "The renter's full name" },
  { key: 'vehicle', description: 'Make and model, e.g. Toyota Aqua' },
  { key: 'bookingCode', description: 'The booking code, e.g. BK-2026-0042' },
  { key: 'startDate', description: 'The first day of the booking' },
  { key: 'endDate', description: 'The last day of the booking' },
  { key: 'totalAmount', description: 'The full booking amount: rental plus deposit' },
  { key: 'amountDue', description: 'What is left to pay: the full amount less any advance' }
];

const PLACEHOLDER = /\{([^{}\s]*)\}/g;
const keysOf = (placeholders) => new Set(placeholders.map((placeholder) => placeholder.key));
const RETURN_RECEIPT_KEYS = keysOf(RETURN_RECEIPT_PLACEHOLDERS);

/** The `{names}` in `text` that aren't in `placeholders` (default: the return receipt's). */
const unknownPlaceholders = (text, placeholders = RETURN_RECEIPT_PLACEHOLDERS) => {
  const keys = placeholders === RETURN_RECEIPT_PLACEHOLDERS ? RETURN_RECEIPT_KEYS : keysOf(placeholders);
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1]).filter((name) => !keys.has(name));
};

/** `text` with the placeholders of `placeholders` (default: the return receipt's) replaced by `values`. */
const fillPlaceholders = (text, values, placeholders = RETURN_RECEIPT_PLACEHOLDERS) => {
  const keys = placeholders === RETURN_RECEIPT_PLACEHOLDERS ? RETURN_RECEIPT_KEYS : keysOf(placeholders);
  return text.replace(PLACEHOLDER, (match, name) => (keys.has(name) ? String(values[name] ?? '') : match));
};

const RETURN_RECEIPT_DEFAULTS = {
  title: 'Rental invoice & return receipt',
  returnStatement: 'This confirms that {renterName} returned the {vehicle} ({plateNumber}) on {returnDate}, and that rental {rentalCode} is complete.',
  footer: 'Thank you for renting with {businessName}.',
  googleReviewText: 'Enjoyed your rental? Please leave us a Google review.'
};

const BOOKING_INVOICE_DEFAULTS = {
  title: 'Booking invoice',
  emailSubject: 'Your booking {bookingCode} with {businessName}',
  emailBody:
    'Dear {renterName},\n\nThank you for booking with {businessName}. Your booking {bookingCode} for the {vehicle} runs from {startDate} to {endDate}.\n\nThe full booking amount is {totalAmount}, and {amountDue} is left to pay. Your invoice is attached.\n\nKind regards,\n{businessName}',
  footer: 'Thank you for booking with {businessName}.'
};

module.exports = {
  RETURN_RECEIPT_PLACEHOLDERS,
  RETURN_RECEIPT_DEFAULTS,
  BOOKING_INVOICE_PLACEHOLDERS,
  BOOKING_INVOICE_DEFAULTS,
  unknownPlaceholders,
  fillPlaceholders
};
