/**
 * Fixed vocabularies of the tenant models, as uppercase keys the tenant app
 * shows with its own labels. Values that differ per tenant (document types,
 * payment methods, cost categories) are not here: records store the list key
 * from the tenant's config instead.
 */
const VEHICLE_STATUSES = ['AVAILABLE', 'RENTED', 'MAINTENANCE'];
/** Why a rental has extra days: extended before its return date, or returned after it. */
const EXTRA_PERIOD_KINDS = ['EXTENSION', 'LATE_RETURN'];
const TRANSMISSIONS = ['AUTOMATIC', 'MANUAL'];
const FUEL_TYPES = ['PETROL', 'DIESEL', 'HYBRID', 'ELECTRIC'];
/** Owned fleet vs supplier-sourced. Only used when modules.vehicles.thirdPartyVehicles is on. */
const VEHICLE_OWNERSHIPS = ['OWNED', 'THIRD_PARTY'];
/**
 * How a third-party vehicle's supplier charges the tenant: per rented day
 * (DAILY, × the booking's billable days), a monthly lease that accrues over the
 * contract period whether rented or not (MONTHLY), or a flat amount per booking (FIXED).
 */
const SUPPLIER_COST_BASES = ['DAILY', 'MONTHLY', 'FIXED'];

/** Overdue isn't stored: it's an ACTIVE rental past its end date. */
const RENTAL_STATUSES = ['RESERVED', 'ACTIVE', 'COMPLETED', 'CANCELLED'];

/** How a renter or booking arrived: at the counter, or through the guest portal. */
const SOURCES = ['COUNTER', 'ONLINE'];

/** Money in, except REFUND: money paid back to the renter (a deposit, or the advance of a cancelled booking). */
const PAYMENT_TYPES = ['ADVANCE', 'RENTAL', 'DEPOSIT', 'DAMAGE', 'LATE_FEE', 'REFUND'];

const MEMBER_STATUSES = ['active', 'removed'];

module.exports = {
  VEHICLE_STATUSES,
  EXTRA_PERIOD_KINDS,
  TRANSMISSIONS,
  FUEL_TYPES,
  VEHICLE_OWNERSHIPS,
  SUPPLIER_COST_BASES,
  RENTAL_STATUSES,
  SOURCES,
  PAYMENT_TYPES,
  MEMBER_STATUSES
};
