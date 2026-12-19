const { Schema } = require('mongoose');
const actorSchema = require('../actor');

/**
 * Money the tenant paid a third-party vehicle supplier, as a lump sum against
 * what the supplier is owed (src/tenant/supplierPayments.js). Voided, never deleted.
 */
const supplierPaymentSchema = new Schema(
  {
    paymentNumber: { type: String, required: true }, // SPAY-2026-0007, prefix from rules.codePrefixes.supplierPayment
    supplier: { type: Schema.Types.ObjectId, ref: 'Supplier', required: true },
    amount: { type: Number, required: true, min: 0 },
    method: { type: String, required: true }, // lists.paymentMethods key
    transactionReference: { type: String },
    paidAt: { type: Date, required: true }, // the calendar day it was paid (UTC midnight)
    notes: { type: String },
    recordedBy: { type: actorSchema },
    voidedAt: { type: Date },
    voidedBy: { type: actorSchema },
    voidReason: { type: String }
  },
  { collection: 'supplier_payments', timestamps: true }
);

supplierPaymentSchema.index({ paymentNumber: 1 }, { unique: true });
supplierPaymentSchema.index({ supplier: 1, paidAt: -1 });

module.exports = supplierPaymentSchema;
