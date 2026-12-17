const { z } = require('zod');
const { conflict, forbidden, invalid } = require('../platform/errors');
const { parse, findOr404, inTransaction, nextCode, todayIn, toDate, dateString, iso, roundMoney, can, DateStringSchema, activeListKey } = require('./common');
const { recordAudit } = require('./audit');
const { leaseCostOf } = require('./metrics');

/**
 * Payments to a third-party supplier, and what the supplier is still owed.
 *
 * Owed = the supplier cost of COMPLETED bookings on the supplier's vehicles,
 * plus each MONTHLY lease accrued to today. Bookings still reserved or on hire
 * aren't owed yet. Payments are lump sums against that total, so
 * outstanding = owed − paid; anything paid beyond it is the supplier's credit.
 */

const PaymentInputSchema = (ctx) =>
  z.strictObject({
    amount: z.number().positive(),
    method: activeListKey(ctx.config, 'paymentMethods'),
    paidAt: DateStringSchema.optional(),
    transactionReference: z.string().trim().max(80).optional(),
    notes: z.string().trim().max(500).default('')
  });

const VoidInputSchema = z.strictObject({ reason: z.string().trim().min(3).max(300) });

const vehicleRef = (v) => (v ? { id: String(v._id), plateNumber: v.plateNumber, make: v.make, model: v.model } : null);

/**
 * Supplier balances are supplier costs, so they follow the dossier's cost
 * totals: hidden from callers without financials:view when the tenant hides
 * booking pricing.
 */
function assertCanSeeBalances(ctx) {
  if (ctx.config.modules.rentals?.hideBookingPricingWithoutFinancials && !can(ctx, 'financials:view')) {
    throw forbidden("You don't have the financials:view permission");
  }
}

/** What the supplier is owed to date: completed bookings' supplier costs and leases accrued to today. */
async function owedItems(ctx, supplierId) {
  const vehicles = await ctx.models.Vehicle.find({ supplierId }).sort({ plateNumber: 1 }).lean();
  const byId = new Map(vehicles.map((v) => [String(v._id), v]));
  const rentals = vehicles.length
    ? await ctx.models.Rental.find({ vehicle: { $in: vehicles.map((v) => v._id) }, status: 'COMPLETED', supplierRentalCost: { $gt: 0 } })
        .sort({ endDate: -1 })
        .lean()
    : [];

  const today = todayIn(ctx.timezone);
  const leases = vehicles
    .map((v) => ({ vehicle: v, amount: leaseCostOf(ctx, v) }))
    .filter(({ amount }) => amount > 0)
    .map(({ vehicle, amount }) => {
      const end = vehicle.supplierCost.endDate ? dateString(vehicle.supplierCost.endDate) : null;
      return {
        kind: 'LEASE',
        label: `${vehicle.plateNumber} monthly lease`,
        vehicle: vehicleRef(vehicle),
        rental: null,
        startDate: dateString(vehicle.supplierCost.startDate),
        endDate: end && end < today ? end : today,
        monthlyAmount: vehicle.supplierCost.amount,
        amount
      };
    });

  const bookings = rentals.map((r) => ({
    kind: 'RENTAL',
    label: r.code,
    vehicle: vehicleRef(byId.get(String(r.vehicle))),
    rental: { id: String(r._id), code: r.code },
    startDate: dateString(r.startDate),
    endDate: dateString(r.endDate),
    monthlyAmount: null,
    amount: roundMoney(r.supplierRentalCost)
  }));
  return [...leases, ...bookings];
}

const presentSupplierPayment = (p) => ({
  id: String(p._id),
  paymentNumber: p.paymentNumber,
  supplierId: String(p.supplier),
  amount: p.amount,
  method: p.method,
  transactionReference: p.transactionReference ?? null,
  paidAt: dateString(p.paidAt),
  notes: p.notes ?? '',
  recordedBy: p.recordedBy ?? null,
  createdAt: iso(p.createdAt),
  voided: Boolean(p.voidedAt),
  voidedAt: iso(p.voidedAt),
  voidedBy: p.voidedBy ?? null,
  voidReason: p.voidReason ?? null
});

function createSupplierPayments() {
  return {
    /** GET /suppliers/:id/payments: totals, what is owed, and the payment history (newest first, voided included). */
    async account(ctx, supplierId) {
      assertCanSeeBalances(ctx);
      const supplier = await findOr404(ctx.models.Supplier, supplierId, 'Supplier');
      const [items, payments] = await Promise.all([
        owedItems(ctx, supplier._id),
        ctx.models.SupplierPayment.find({ supplier: supplier._id }).sort({ paidAt: -1, createdAt: -1 }).lean()
      ]);
      const totalOwed = roundMoney(items.reduce((sum, i) => sum + i.amount, 0));
      const totalPaid = roundMoney(payments.filter((p) => !p.voidedAt).reduce((sum, p) => sum + p.amount, 0));
      return {
        summary: {
          totalOwed,
          totalPaid,
          outstanding: roundMoney(Math.max(0, totalOwed - totalPaid)),
          credit: roundMoney(Math.max(0, totalPaid - totalOwed))
        },
        owed: items,
        payments: payments.map(presentSupplierPayment)
      };
    },

    /** Records a lump-sum payment to the supplier. */
    async recordPayment(ctx, supplierId, input) {
      assertCanSeeBalances(ctx);
      const data = parse(PaymentInputSchema(ctx), input);
      const today = todayIn(ctx.timezone);
      if (data.paidAt && data.paidAt > today) {
        throw invalid('The payment date cannot be in the future', [{ path: 'paidAt', message: 'In the future' }]);
      }
      const supplier = await findOr404(ctx.models.Supplier, supplierId, 'Supplier');
      const paidAt = data.paidAt ?? today;

      let payment;
      await inTransaction(ctx, async (session) => {
        const paymentNumber = await nextCode(ctx, {
          prefix: ctx.config.rules.codePrefixes.supplierPayment ?? 'SPAY',
          sequence: 'supplierPayment',
          year: paidAt.slice(0, 4),
          session
        });
        [payment] = await ctx.models.SupplierPayment.create(
          [
            {
              paymentNumber,
              supplier: supplier._id,
              amount: roundMoney(data.amount),
              method: data.method,
              transactionReference: data.transactionReference,
              paidAt: toDate(paidAt),
              notes: data.notes,
              recordedBy: ctx.actor
            }
          ],
          { session }
        );
      });
      await recordAudit(ctx, {
        action: 'supplier_payment.recorded',
        entityType: 'supplier_payment',
        entityId: String(payment._id),
        summary: `${payment.paymentNumber}: paid ${payment.amount} to ${supplier.name}`
      });
      return presentSupplierPayment(payment.toObject());
    },

    /** Marks a payment void with a reason; it no longer counts as paid. */
    async voidPayment(ctx, supplierId, paymentId, input) {
      assertCanSeeBalances(ctx);
      const { reason } = parse(VoidInputSchema, input);
      const supplier = await findOr404(ctx.models.Supplier, supplierId, 'Supplier');
      const payment = await findOr404(ctx.models.SupplierPayment, paymentId, 'Supplier payment');
      if (String(payment.supplier) !== String(supplier._id)) throw invalid('That payment belongs to another supplier');
      const updated = await ctx.models.SupplierPayment.findOneAndUpdate(
        { _id: payment._id, voidedAt: null },
        { $set: { voidedAt: new Date(), voidedBy: ctx.actor, voidReason: reason } },
        { returnDocument: 'after' }
      ).lean();
      if (!updated) throw conflict(`${payment.paymentNumber} is already void`);
      await recordAudit(ctx, {
        action: 'supplier_payment.voided',
        entityType: 'supplier_payment',
        entityId: String(payment._id),
        summary: `Voided ${payment.paymentNumber} to ${supplier.name}: ${reason}`
      });
      return presentSupplierPayment(updated);
    }
  };
}

module.exports = { createSupplierPayments };
