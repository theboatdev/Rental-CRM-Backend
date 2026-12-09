const { iso, dateString, todayIn, extraDaysOf } = require('./common');
const { fileView, isStoredFile } = require('./files');

/**
 * Response shapes for the tenant operations. Ids are strings, timestamps ISO
 * strings, calendar dates YYYY-MM-DD. `customFields` holds the values of the
 * config's custom fields by key (see fields.js). Files are `fileView`s, with
 * a short-lived link for callers who may read the record. The tenant app's
 * `contract.ts` mirrors these.
 */

/** A record's custom field values, with the files of `file` fields as `fileView`s for callers with `permission`. */
const presentCustomFields = (ctx, values, permission) =>
  Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [key, isStoredFile(value) ? fileView(ctx, value, permission) : value]));

const idOf = (value) => (value?._id ? String(value._id) : value ? String(value) : null);

const vehicleRef = (v) => (v?._id ? { id: String(v._id), plateNumber: v.plateNumber, make: v.make, model: v.model } : null);
const renterRef = (r) => (r?._id ? { id: String(r._id), profileId: r.profileId, fullName: r.fullName, phone: r.phone } : null);

/** A vehicle compliance document as the API returns it. `file.url` is a short-lived link. */
const presentVehicleDocument = (d, ctx) => ({
  id: String(d._id),
  type: d.type,
  expiresAt: d.expiresAt ? dateString(d.expiresAt) : null,
  file: fileView(ctx, d.file, 'vehicles:read'),
  uploadedAt: iso(d.uploadedAt)
});

/** A third-party vehicle's supplier cost terms, or null. Stripped like booking pricing (see financialFields). */
const presentSupplierCost = (c) =>
  c && c.basis
    ? {
        basis: c.basis,
        amount: c.amount,
        startDate: c.startDate ? dateString(c.startDate) : null,
        endDate: c.endDate ? dateString(c.endDate) : null
      }
    : null;

const presentVehicle = (v, ctx) => ({
  id: String(v._id),
  plateNumber: v.plateNumber,
  make: v.make,
  model: v.model,
  year: v.year ?? null,
  transmission: v.transmission,
  fuelType: v.fuelType,
  dailyRate: v.dailyRate ?? null,
  secondaryDailyRate: v.secondaryDailyRate ?? null,
  depositAmount: v.depositAmount,
  mileage: v.mileage,
  status: v.status,
  ownership: v.ownership ?? 'OWNED',
  supplierId: v.supplierId ? String(v.supplierId) : null,
  supplierCost: presentSupplierCost(v.supplierCost),
  thumbnail: v.thumbnail ?? null,
  notes: v.notes ?? '',
  customFields: presentCustomFields(ctx, v.customFields, 'vehicles:read'),
  documents: (v.documents ?? []).map((d) => presentVehicleDocument(d, ctx)),
  createdAt: iso(v.createdAt),
  updatedAt: iso(v.updatedAt)
});

const presentSupplier = (s, vehicleCount = 0) => ({
  id: String(s._id),
  profileId: s.profileId,
  name: s.name,
  contactPerson: s.contactPerson ?? null,
  phone: s.phone,
  email: s.email ?? null,
  bankName: s.bankName ?? null,
  bankAccount: s.bankAccount ?? null,
  bankAccountHolder: s.bankAccountHolder ?? null,
  status: s.status ?? 'ACTIVE',
  notes: s.notes ?? '',
  vehicleCount,
  createdAt: iso(s.createdAt),
  updatedAt: iso(s.updatedAt)
});

/**
 * What a renter is missing for the tenant's compliance rules: the document
 * types `lists.documentTypes` requires for their resident type, and for a
 * tourist one of `rules.touristPermitDocumentKeys` (a driving permit).
 */
function complianceOf(renter, config) {
  const held = new Set(renter.documents.map((d) => d.type));
  const missingDocuments = config.lists.documentTypes
    .filter((type) => type.active && type.requiredFor.includes(renter.residentType) && !held.has(type.key))
    .map((type) => type.key);
  const permitKeys = config.rules.touristPermitDocumentKeys;
  const needsPermit = renter.residentType === 'tourist' && permitKeys.length > 0 && !permitKeys.some((key) => held.has(key));
  const unverified = renter.documents.filter((d) => !d.verified).map((d) => d.type);
  return { ok: missingDocuments.length === 0 && !needsPermit, missingDocuments, needsPermit, unverified };
}

const presentDocument = (d, ctx) => ({
  id: String(d._id),
  type: d.type,
  number: d.number ?? null,
  file: fileView(ctx, d.file, 'renters:read'),
  verified: d.verified,
  verifiedBy: d.verifiedBy ?? null,
  verifiedAt: iso(d.verifiedAt),
  uploadedAt: iso(d.uploadedAt)
});

const presentRenter = (r, ctx, rentalsCountOrStats = 0) => {
  const stats =
    typeof rentalsCountOrStats === 'number'
      ? { rentalsCount: rentalsCountOrStats, activeRentalsCount: 0, reservedRentalsCount: 0, outstandingBalance: 0, heldDeposit: 0 }
      : {
          rentalsCount: rentalsCountOrStats?.rentalsCount ?? 0,
          activeRentalsCount: rentalsCountOrStats?.activeRentalsCount ?? 0,
          reservedRentalsCount: rentalsCountOrStats?.reservedRentalsCount ?? 0,
          outstandingBalance: rentalsCountOrStats?.outstandingBalance ?? 0,
          heldDeposit: rentalsCountOrStats?.heldDeposit ?? 0
        };
  return {
    id: String(r._id),
    profileId: r.profileId,
    fullName: r.fullName,
    phone: r.phone,
    email: r.email ?? null,
    residentType: r.residentType,
    country: r.country ?? null,
    address: r.address ?? null,
    emergencyContact: r.emergencyContact?.name ? { name: r.emergencyContact.name, phone: r.emergencyContact.phone ?? null, relation: r.emergencyContact.relation ?? null } : null,
    documents: r.documents.map((d) => presentDocument(d, ctx)),
    compliance: complianceOf(r, ctx.config),
    source: r.source,
    notes: r.notes ?? '',
    customFields: presentCustomFields(ctx, r.customFields, 'renters:read'),
    rentalsCount: stats.rentalsCount,
    activeRentalsCount: stats.activeRentalsCount,
    reservedRentalsCount: stats.reservedRentalsCount,
    outstandingBalance: stats.outstandingBalance,
    heldDeposit: stats.heldDeposit,
    createdAt: iso(r.createdAt)
  };
};

/** `points` are the checked inspection points; `photos` the ones with a photo. */
const presentInspection = (i, ctx) =>
  i
    ? {
        at: iso(i.at),
        by: i.by ?? null,
        odometer: i.odometer ?? null,
        points: (i.photos ?? []).map((p) => p.point),
        photos: (i.photos ?? []).filter((p) => p.file?.publicId).map((p) => ({ point: p.point, file: fileView(ctx, p.file, 'rentals:read') })),
        notes: i.notes ?? ''
      }
    : null;

/**
 * What the renter still owes on a rental: the rental and its deposit, less
 * what's been paid. A deposit that was refunded no longer counts, so a
 * settled rental owes nothing after its deposit goes back.
 */
const owedOn = (rental) => rental.totalAmount + (rental.depositRefunded ? 0 : rental.depositAmount) - (rental.paidAmount ?? 0);

/** `today` (the tenant's date) decides whether an active rental is overdue. */
function presentRental(r, ctx) {
  const today = todayIn(ctx.timezone);
  const endDate = dateString(r.endDate);
  const vehicle = r.vehicle ? vehicleRef(r.vehicle) ?? { id: idOf(r.vehicle) } : null;
  return {
    id: String(r._id),
    code: r.code,
    bookingCode: r.bookingCode ?? null,
    status: r.status,
    overdue: r.status === 'ACTIVE' && endDate < today,
    source: r.source,
    vehicle,
    requestedMake: r.requestedMake ?? vehicle?.make ?? null,
    requestedModel: r.requestedModel ?? vehicle?.model ?? null,
    needsVehicleAssignment: r.status === 'RESERVED' && !r.vehicle,
    renter: renterRef(r.renter) ?? { id: idOf(r.renter) },
    startDate: dateString(r.startDate),
    endDate,
    actualReturnDate: iso(r.actualReturnDate),
    // The tenant's calendar day of the return, to compare with endDate.
    actualReturnDay: r.actualReturnDate ? todayIn(ctx.timezone, new Date(r.actualReturnDate)) : null,
    // The booked days; extensions and late returns are in extraPeriods.
    totalDays: r.totalDays,
    extraDays: extraDaysOf(r),
    extraPeriods: (r.extraPeriods ?? []).map((p) => ({
      kind: p.kind,
      from: dateString(p.from),
      to: dateString(p.to),
      days: p.days,
      dailyRate: p.dailyRate,
      extraCharge: p.extraCharge,
      lateFee: p.lateFee ?? 0,
      at: iso(p.at),
      by: p.by ?? null
    })),
    // Null = charge totalDays. When set, totalAmount = billableDays × dailyRate.
    billableDays: r.billableDays ?? null,
    dailyRate: r.dailyRate,
    totalAmount: r.totalAmount,
    depositAmount: r.depositAmount,
    ...(r.supplierRentalCost != null
      ? { supplierRentalCost: r.supplierRentalCost, supplierRentalCostManual: r.supplierRentalCostManual !== false }
      : {}),
    paidAmount: r.paidAmount ?? 0,
    // What the renter still owes, counting the deposit until it's refunded.
    balance: owedOn(r),
    depositRefunded: r.depositRefunded ?? false,
    // Staff's confirmation that the renter paid everything (usually at pickup), or null.
    fullPayment: r.fullPayment?.at ? { at: iso(r.fullPayment.at), by: r.fullPayment.by ?? null } : null,
    startMileage: r.startMileage ?? null,
    endMileage: r.endMileage ?? null,
    distance: r.endMileage != null && r.startMileage != null ? r.endMileage - r.startMileage : null,
    pickupInspection: presentInspection(r.pickupInspection, ctx),
    dropInspection: presentInspection(r.dropInspection, ctx),
    cancelledAt: iso(r.cancelledAt),
    createdBy: r.createdBy ?? null,
    notes: r.notes ?? '',
    customFields: presentCustomFields(ctx, r.customFields, 'rentals:read'),
    createdAt: iso(r.createdAt)
  };
}

const presentPayment = (p, ctx) => ({
  id: String(p._id),
  receiptNumber: p.receiptNumber,
  type: p.type,
  method: p.method,
  amount: p.amount,
  rental: p.rental?._id ? { id: String(p.rental._id), code: p.rental.code } : { id: idOf(p.rental) },
  renter: renterRef(p.renter) ?? { id: idOf(p.renter) },
  paidAt: iso(p.paidAt),
  receivedBy: p.receivedBy ?? null,
  transactionReference: p.transactionReference ?? null,
  notes: p.notes ?? '',
  customFields: presentCustomFields(ctx, p.customFields, 'payments:read'),
  voided: Boolean(p.voidedAt),
  voidedAt: iso(p.voidedAt),
  voidedBy: p.voidedBy ?? null,
  voidReason: p.voidReason ?? null
});

const presentCost = (c, ctx) => ({
  id: String(c._id),
  vehicle: vehicleRef(c.vehicle) ?? { id: idOf(c.vehicle) },
  category: c.category,
  title: c.title,
  amount: c.amount,
  incurredAt: dateString(c.incurredAt),
  serviceCenter: c.serviceCenter ?? null,
  invoiceNumber: c.invoiceNumber ?? null,
  bill: fileView(ctx, c.billFile, 'costs:read'),
  odometer: c.odometer ?? null,
  createdBy: c.createdBy ?? null,
  notes: c.notes ?? '',
  customFields: presentCustomFields(ctx, c.customFields, 'costs:read'),
  createdAt: iso(c.createdAt)
});

const presentFuelLog = (f) => ({
  id: String(f._id),
  vehicle: vehicleRef(f.vehicle) ?? { id: idOf(f.vehicle) },
  filledAt: dateString(f.filledAt),
  liters: f.liters,
  pricePerLiter: f.pricePerLiter ?? null,
  totalCost: f.totalCost,
  station: f.station ?? null,
  odometer: f.odometer ?? null,
  createdBy: f.createdBy ?? null,
  notes: f.notes ?? '',
  createdAt: iso(f.createdAt)
});

module.exports = {
  vehicleRef,
  renterRef,
  presentVehicle,
  presentVehicleDocument,
  presentSupplierCost,
  presentSupplier,
  presentRenter,
  presentDocument,
  presentRental,
  presentPayment,
  presentCost,
  presentFuelLog,
  complianceOf,
  owedOn
};
