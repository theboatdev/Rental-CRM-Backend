const { toDate, can, moduleOn, todayIn, DAY_MS } = require('./common');

const inRange = (field, from, to) =>
  from || to ? { [field]: { ...(from ? { $gte: toDate(from) } : {}), ...(to ? { $lte: toDate(to) } : {}) } } : {};

const blankTotals = () => ({
  trips: 0,
  renters: 0,
  distance: 0,
  revenue: 0,
  supplierCosts: 0, // supplierHireCosts + supplierLeaseCosts
  supplierHireCosts: 0, // supplierRentalCost on the period's rentals (DAILY / FIXED terms, or typed)
  supplierLeaseCosts: 0, // MONTHLY lease accrued over the period
  serviceCosts: 0,
  fuelCosts: 0,
  fuelLiters: 0,
  lastServiceOdometer: null
});

/**
 * A monthly amount accrued over [start, end] (UTC-midnight dates, both days
 * counted): each calendar month contributes amount × days covered / days in
 * that month. 30,000/month from Jan 15 to Jan 31 → 30,000 × 17/31.
 */
function leaseAccrual(amount, start, end) {
  if (!(amount > 0) || !start || !end || end < start) return 0;
  let total = 0;
  let cursor = new Date(start);
  while (cursor <= end) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth();
    const monthEnd = new Date(Date.UTC(year, month + 1, 0));
    const sliceEnd = end < monthEnd ? end : monthEnd;
    const days = Math.round((sliceEnd - cursor) / DAY_MS) + 1;
    total += (amount * days) / monthEnd.getUTCDate();
    cursor = new Date(Date.UTC(year, month + 1, 1));
  }
  return Math.round(total * 100) / 100;
}

/**
 * What a third-party vehicle's MONTHLY supplier lease cost over an optional
 * YYYY-MM-DD range: the overlap of the contract [startDate, endDate] with
 * [from, to], never past today (accrued, not committed). 0 for other terms.
 */
function leaseCostOf(ctx, vehicle, { from, to } = {}) {
  const terms = vehicle.supplierCost;
  if (!ctx.config.modules.vehicles.thirdPartyVehicles) return 0;
  if ((vehicle.ownership ?? 'OWNED') !== 'THIRD_PARTY' || terms?.basis !== 'MONTHLY' || !terms.startDate) return 0;
  const today = toDate(todayIn(ctx.timezone));
  const latest = (...dates) => new Date(Math.max(...dates.filter(Boolean).map(Number)));
  const earliest = (...dates) => new Date(Math.min(...dates.filter(Boolean).map(Number)));
  const start = latest(new Date(terms.startDate), from && toDate(from));
  const end = earliest(terms.endDate && new Date(terms.endDate), to ? toDate(to) : null, today);
  return leaseAccrual(terms.amount, start, end);
}

/**
 * Per-vehicle totals, keyed by vehicle id, over an optional YYYY-MM-DD range:
 * trips, distinct renters, distance and revenue of active and completed
 * rentals (by start date), supplier hire costs on those rentals, service
 * costs (by date) and fuel (by fill-up date). Revenue is the contract value
 * of those rentals, not what was collected. Supplier costs are the rentals'
 * supplier hire plus MONTHLY supplier leases accrued over the range.
 */
async function vehicleTotals(ctx, { from, to } = {}) {
  const { Rental, VehicleCost, FuelLog } = ctx.models;
  const { Vehicle } = ctx.models;
  const leasesOn = Boolean(ctx.config.modules.vehicles.thirdPartyVehicles);
  const [rentals, costs, fuel, leased] = await Promise.all([
    Rental.aggregate([
      { $match: { status: { $in: ['ACTIVE', 'COMPLETED'] }, ...inRange('startDate', from, to) } },
      {
        $group: {
          _id: '$vehicle',
          trips: { $sum: 1 },
          renters: { $addToSet: '$renter' },
          revenue: { $sum: '$totalAmount' },
          supplierCosts: { $sum: { $ifNull: ['$supplierRentalCost', 0] } },
          distance: {
            $sum: {
              $cond: [{ $and: [{ $gt: ['$endMileage', null] }, { $gt: ['$startMileage', null] }] }, { $subtract: ['$endMileage', '$startMileage'] }, 0]
            }
          }
        }
      }
    ]),
    VehicleCost.aggregate([
      { $match: inRange('incurredAt', from, to) },
      { $group: { _id: '$vehicle', serviceCosts: { $sum: '$amount' }, lastServiceOdometer: { $max: '$odometer' } } }
    ]),
    FuelLog.aggregate([
      { $match: inRange('filledAt', from, to) },
      { $group: { _id: '$vehicle', fuelCosts: { $sum: '$totalCost' }, fuelLiters: { $sum: '$liters' } } }
    ]),
    leasesOn
      ? Vehicle.find({ ownership: 'THIRD_PARTY', 'supplierCost.basis': 'MONTHLY' }, { ownership: 1, supplierCost: 1 }).lean()
      : []
  ]);

  const totals = new Map();
  const entry = (id) => {
    const key = String(id);
    if (!totals.has(key)) totals.set(key, blankTotals());
    return totals.get(key);
  };
  for (const r of rentals) {
    Object.assign(entry(r._id), {
      trips: r.trips,
      renters: r.renters.length,
      revenue: r.revenue,
      supplierCosts: r.supplierCosts,
      supplierHireCosts: r.supplierCosts,
      distance: r.distance
    });
  }
  for (const v of leased) {
    const lease = leaseCostOf(ctx, v, { from, to });
    if (!lease) continue;
    const t = entry(v._id);
    t.supplierLeaseCosts = lease;
    t.supplierCosts += lease;
  }
  for (const c of costs) Object.assign(entry(c._id), { serviceCosts: c.serviceCosts, lastServiceOdometer: c.lastServiceOdometer ?? null });
  for (const f of fuel) Object.assign(entry(f._id), { fuelCosts: f.fuelCosts, fuelLiters: f.fuelLiters });
  return { of: (vehicleId) => totals.get(String(vehicleId)) ?? blankTotals() };
}

/**
 * Totals as the caller may see them. Cost figures need costs:read (and fuel
 * figures fuel:read) with the module on. `revenue`, `operatingCosts` and
 * `profit` are always included; the tenant API strips them unless the caller
 * has financials:view. When third-party vehicle tracking is on, also exposes
 * `supplierCosts` and `grossProfit` (revenue − supplier hire).
 */
function presentTotals(ctx, t) {
  const thirdParty = Boolean(ctx.config.modules.vehicles.thirdPartyVehicles);
  const supplierCosts = t.supplierCosts ?? 0;
  const operatingCosts = t.serviceCosts + t.fuelCosts;
  const grossProfit = t.revenue - supplierCosts;
  const profit = thirdParty ? grossProfit - operatingCosts : t.revenue - operatingCosts;
  return {
    trips: t.trips,
    renters: t.renters,
    distance: t.distance,
    ...(can(ctx, 'costs:read') && moduleOn(ctx, 'costs') ? { serviceCosts: t.serviceCosts } : {}),
    ...(can(ctx, 'fuel:read') && moduleOn(ctx, 'fuelLogs') ? { fuelCosts: t.fuelCosts, fuelLiters: t.fuelLiters } : {}),
    revenue: t.revenue,
    ...(thirdParty
      ? { supplierCosts, supplierHireCosts: t.supplierHireCosts ?? 0, supplierLeaseCosts: t.supplierLeaseCosts ?? 0, grossProfit }
      : {}),
    operatingCosts,
    profit
  };
}

/** Whether a vehicle is due a service: `modules.vehicles.serviceIntervalKm` since the last service with an odometer reading. */
function serviceDue(ctx, vehicle, lastServiceOdometer) {
  const interval = ctx.config.modules.vehicles.serviceIntervalKm;
  return vehicle.mileage - (lastServiceOdometer ?? 0) >= interval;
}

module.exports = { vehicleTotals, presentTotals, serviceDue, inRange, leaseAccrual, leaseCostOf };
