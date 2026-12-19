const ExcelJS = require('exceljs');
const { invalid } = require('../platform/errors');
const { DateStringSchema, toDate, addDays, dateString, todayIn, roundMoney, moduleOn, extraDaysOf, extraChargeOf } = require('./common');
const { vehicleTotals, presentTotals, inRange, leaseCostOf } = require('./metrics');
const { owedOn } = require('./presenters');

/**
 * The finance workbook (GET /finance/export?from&to): a Summary and one sheet
 * per kind of money record over a date range, for members with
 * financials:view. Figures match the dashboard: revenue is the contract value
 * of ACTIVE and COMPLETED bookings by start date; supplier costs are their
 * supplier hire plus MONTHLY leases accrued over the range; costs and fuel by
 * their own dates. Ledger entries (payments, supplier payouts) count on the
 * tenant's calendar day they were paid; voided ones are listed but not counted.
 */

const COUNTED = ['ACTIVE', 'COMPLETED'];
const MAX_DAYS = 366 * 5;

const MONEY = '#,##0.00';
const DAY = 'yyyy-mm-dd';
const PERCENT = '0.0%';

/** A YYYY-MM-DD string as an Excel date cell (UTC midnight, so Excel shows that day). */
const day = (value) => (value ? toDate(typeof value === 'string' ? value : dateString(value)) : null);
const yesNo = (value) => (value ? 'Yes' : 'No');

function parseRange(query) {
  const from = DateStringSchema.safeParse(query?.from);
  const to = DateStringSchema.safeParse(query?.to);
  const issues = [
    ...(from.success ? [] : [{ path: 'from', message: 'Use the YYYY-MM-DD format' }]),
    ...(to.success ? [] : [{ path: 'to', message: 'Use the YYYY-MM-DD format' }])
  ];
  if (issues.length) throw invalid('Choose the dates to export', issues);
  if (to.data < from.data) throw invalid('The end date is before the start date', [{ path: 'to', message: 'Before the start date' }]);
  if ((toDate(to.data) - toDate(from.data)) / 86_400_000 > MAX_DAYS) {
    throw invalid('Export at most five years at a time', [{ path: 'from', message: 'Range too long' }]);
  }
  return { from: from.data, to: to.data };
}

/** Adds a sheet with bold, frozen headers, money / date / percent formats by column, and auto-filter. */
function addTable(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = columns.map(({ header, key, width, format }) => ({
    header,
    key,
    width: width ?? Math.max(12, header.length + 2),
    style: format ? { numFmt: { money: MONEY, day: DAY, percent: PERCENT }[format] } : {}
  }));
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
  for (const row of rows) sheet.addRow(row);
  if (rows.length) sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return sheet;
}

function createFinanceExport() {
  return {
    async exportWorkbook(ctx, query) {
      const { from, to } = parseRange(query);
      const config = ctx.config;
      const currency = config.locale.currency;
      const labelOf = (list, key) => (config.lists[list] ?? []).find((item) => item.key === key)?.label ?? key;
      const localDay = (date) => todayIn(ctx.timezone, new Date(date));
      const localTime = (date) =>
        new Intl.DateTimeFormat('en-GB', { timeZone: ctx.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(date));
      const thirdParty = Boolean(config.modules.vehicles.thirdPartyVehicles);
      const suppliersOn = thirdParty && moduleOn(ctx, 'suppliers');
      const { Vehicle, Rental, Payment, VehicleCost, FuelLog, Supplier, SupplierPayment } = ctx.models;
      // Timestamped ledgers: a day either side, then kept by the tenant's calendar day.
      const paidWindow = { $gte: toDate(addDays(from, -1)), $lt: toDate(addDays(to, 2)) };
      const inPeriod = (date) => {
        const d = localDay(date);
        return d >= from && d <= to;
      };

      const [vehicles, totals, rentals, payments, costs, fuel, suppliers, supplierPayments] = await Promise.all([
        Vehicle.find().sort({ plateNumber: 1 }).lean(),
        vehicleTotals(ctx, { from, to }),
        Rental.find(inRange('startDate', from, to)).sort({ startDate: 1, code: 1 }).populate('renter', 'profileId fullName phone').lean(),
        moduleOn(ctx, 'payments')
          ? Payment.find({ paidAt: paidWindow }).sort({ paidAt: 1 }).populate('rental', 'code').populate('renter', 'profileId fullName').lean()
          : [],
        moduleOn(ctx, 'costs') ? VehicleCost.find(inRange('incurredAt', from, to)).sort({ incurredAt: 1 }).lean() : [],
        moduleOn(ctx, 'fuelLogs') ? FuelLog.find(inRange('filledAt', from, to)).sort({ filledAt: 1 }).lean() : [],
        moduleOn(ctx, 'suppliers') ? Supplier.find().sort({ name: 1 }).lean() : [],
        suppliersOn ? SupplierPayment.find({ paidAt: { $gte: toDate(from), $lte: toDate(to) } }).sort({ paidAt: 1 }).lean() : []
      ]);
      const vehicleById = new Map(vehicles.map((v) => [String(v._id), v]));
      const supplierById = new Map(suppliers.map((s) => [String(s._id), s]));
      const plateOf = (id) => vehicleById.get(String(id))?.plateNumber ?? '(deleted vehicle)';
      const supplierOfVehicle = (id) => supplierById.get(String(vehicleById.get(String(id))?.supplierId ?? ''))?.name ?? '';
      const ledger = payments.filter((p) => inPeriod(p.paidAt));

      // --- Figures (as the dashboard works them out) -----------------------------------------------------------
      const perVehicle = vehicles.map((v) => ({ vehicle: v, t: presentTotals({ ...ctx, permissions: new Set(['costs:read', 'fuel:read']) }, totals.of(v._id)) }));
      const sum = (fn) => roundMoney(perVehicle.reduce((acc, { t }) => acc + (fn(t) ?? 0), 0));
      const revenue = sum((t) => t.revenue);
      const supplierHire = sum((t) => t.supplierHireCosts);
      const supplierLease = sum((t) => t.supplierLeaseCosts);
      const supplierCosts = thirdParty ? roundMoney(supplierHire + supplierLease) : 0;
      const serviceCosts = sum((t) => t.serviceCosts);
      const fuelCosts = sum((t) => t.fuelCosts);
      const operatingCosts = roundMoney(serviceCosts + fuelCosts);
      const grossProfit = roundMoney(revenue - supplierCosts);
      const netProfit = roundMoney(grossProfit - operatingCosts);
      const live = ledger.filter((p) => !p.voidedAt);
      const received = roundMoney(live.filter((p) => p.type !== 'REFUND').reduce((acc, p) => acc + p.amount, 0));
      const refunded = roundMoney(live.filter((p) => p.type === 'REFUND').reduce((acc, p) => acc + p.amount, 0));
      const counted = rentals.filter((r) => COUNTED.includes(r.status));
      const owedByRenters = roundMoney(counted.reduce((acc, r) => acc + Math.max(0, owedOn(r)), 0));
      const paidToSuppliers = roundMoney(supplierPayments.filter((p) => !p.voidedAt).reduce((acc, p) => acc + p.amount, 0));

      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Rental CRM';
      workbook.created = new Date();

      // --- Summary --------------------------------------------------------------------------------------------
      const summary = workbook.addWorksheet('Summary');
      summary.columns = [
        { key: 'label', width: 42 },
        { key: 'value', width: 20 },
        { key: 'note', width: 70 }
      ];
      summary.addRow(['Financial report']).font = { bold: true, size: 14 };
      summary.addRow(['Period', `${from} to ${to}`]);
      summary.addRow(['Currency', currency]);
      summary.addRow(['Generated', `${todayIn(ctx.timezone)} ${localTime(new Date())} (${ctx.timezone}) by ${ctx.actor.name}`]);
      summary.addRow([]);
      const figure = (label, value, note = '', format = MONEY) => {
        const row = summary.addRow([label, value, note]);
        row.getCell(2).numFmt = format;
        return row;
      };
      summary.addRow(['Profit and loss']).font = { bold: true };
      figure('Revenue', revenue, 'Contract value of active and completed bookings starting in the period');
      if (thirdParty) {
        figure('Supplier hire costs', supplierHire, 'Supplier cost on those bookings');
        figure('Supplier lease costs', supplierLease, 'Monthly supplier leases accrued over the period');
        figure('Gross profit', grossProfit, 'Revenue − supplier costs').font = { bold: true };
      }
      if (moduleOn(ctx, 'costs')) figure('Service and repair costs', serviceCosts, 'Operating costs logged in the period');
      if (moduleOn(ctx, 'fuelLogs')) figure('Fuel costs', fuelCosts, 'Fill-ups in the period');
      figure('Net profit', netProfit, thirdParty ? 'Gross profit − operating costs' : 'Revenue − operating costs').font = { bold: true };
      figure('Profit margin', revenue ? netProfit / revenue : 0, 'Net profit ÷ revenue', PERCENT);
      summary.addRow([]);
      summary.addRow(['Cash']).font = { bold: true };
      if (moduleOn(ctx, 'payments')) {
        figure('Received from renters', received, 'Receipts, advances, deposits, damage and late fees paid in the period (voids excluded)');
        figure('Refunded to renters', refunded, 'Refunds paid in the period (voids excluded)');
        figure('Net cash in', roundMoney(received - refunded));
      }
      figure('Still owed by renters', owedByRenters, 'Balance left on the period’s active and completed bookings, today');
      if (suppliersOn) figure('Paid to suppliers', paidToSuppliers, 'Supplier payments made in the period (voids excluded)');
      summary.addRow([]);
      summary.addRow(['Bookings']).font = { bold: true };
      for (const status of ['RESERVED', 'ACTIVE', 'COMPLETED', 'CANCELLED']) {
        figure(`${status.charAt(0)}${status.slice(1).toLowerCase()} bookings starting in the period`, rentals.filter((r) => r.status === status).length, '', '0');
      }

      // --- Vehicle P&L ----------------------------------------------------------------------------------------
      addTable(
        workbook,
        'Vehicle P&L',
        [
          { header: 'Plate', key: 'plate', width: 14 },
          { header: 'Make', key: 'make' },
          { header: 'Model', key: 'model' },
          { header: 'Ownership', key: 'ownership' },
          ...(suppliersOn ? [{ header: 'Supplier', key: 'supplier', width: 24 }] : []),
          { header: 'Status', key: 'status' },
          { header: 'Trips', key: 'trips', width: 8 },
          { header: 'Renters', key: 'renters', width: 9 },
          { header: 'Distance', key: 'distance', width: 10 },
          { header: `Revenue (${currency})`, key: 'revenue', format: 'money', width: 16 },
          ...(thirdParty
            ? [
                { header: `Supplier hire (${currency})`, key: 'hire', format: 'money', width: 18 },
                { header: `Supplier lease (${currency})`, key: 'lease', format: 'money', width: 18 },
                { header: `Gross profit (${currency})`, key: 'gross', format: 'money', width: 18 }
              ]
            : []),
          { header: `Service costs (${currency})`, key: 'service', format: 'money', width: 18 },
          { header: `Fuel (${currency})`, key: 'fuel', format: 'money', width: 14 },
          { header: 'Fuel litres', key: 'liters', width: 11 },
          { header: `Net profit (${currency})`, key: 'profit', format: 'money', width: 18 },
          { header: 'Margin', key: 'margin', format: 'percent', width: 9 }
        ],
        perVehicle.map(({ vehicle: v, t }) => ({
          plate: v.plateNumber,
          make: v.make,
          model: v.model,
          ownership: v.ownership === 'THIRD_PARTY' ? 'Third party' : 'Owned',
          supplier: supplierOfVehicle(v._id),
          status: v.status,
          trips: t.trips,
          renters: t.renters,
          distance: t.distance,
          revenue: t.revenue,
          hire: t.supplierHireCosts ?? 0,
          lease: t.supplierLeaseCosts ?? 0,
          gross: t.grossProfit ?? null,
          service: t.serviceCosts ?? 0,
          fuel: t.fuelCosts ?? 0,
          liters: t.fuelLiters ?? 0,
          profit: t.profit,
          margin: t.revenue ? t.profit / t.revenue : null
        }))
      );

      // --- Bookings -------------------------------------------------------------------------------------------
      addTable(
        workbook,
        'Bookings',
        [
          { header: 'Code', key: 'code', width: 16 },
          { header: 'Booking code', key: 'bookingCode', width: 16 },
          { header: 'Status', key: 'status', width: 11 },
          { header: 'Counted in revenue', key: 'counted', width: 10 },
          { header: 'Source', key: 'source', width: 10 },
          { header: 'Renter code', key: 'renterCode' },
          { header: 'Renter', key: 'renter', width: 24 },
          { header: 'Renter phone', key: 'phone', width: 16 },
          { header: 'Vehicle', key: 'plate', width: 14 },
          ...(suppliersOn ? [{ header: 'Supplier', key: 'supplier', width: 22 }] : []),
          { header: 'Start', key: 'start', format: 'day' },
          { header: 'End', key: 'end', format: 'day' },
          { header: 'Returned', key: 'returned', format: 'day' },
          { header: 'Booked days', key: 'days', width: 8 },
          { header: 'Extra days', key: 'extraDays', width: 8 },
          { header: 'Billable days', key: 'billable', width: 8 },
          { header: `Daily rate (${currency})`, key: 'rate', format: 'money', width: 16 },
          { header: `Extra charges (${currency})`, key: 'extra', format: 'money', width: 16 },
          { header: `Total (${currency})`, key: 'total', format: 'money', width: 16 },
          { header: `Deposit (${currency})`, key: 'deposit', format: 'money', width: 14 },
          { header: 'Deposit refunded', key: 'depositRefunded', width: 9 },
          { header: `Paid (${currency})`, key: 'paid', format: 'money', width: 14 },
          { header: `Balance (${currency})`, key: 'balance', format: 'money', width: 14 },
          ...(thirdParty ? [{ header: `Supplier cost (${currency})`, key: 'supplierCost', format: 'money', width: 16 }] : []),
          { header: 'Distance', key: 'distance', width: 9 },
          { header: 'Created by', key: 'createdBy', width: 18 },
          { header: 'Notes', key: 'notes', width: 40 }
        ],
        rentals.map((r) => ({
          code: r.code,
          bookingCode: r.bookingCode ?? '',
          status: r.status,
          counted: yesNo(COUNTED.includes(r.status)),
          source: r.source ?? '',
          renterCode: r.renter?.profileId ?? '',
          renter: r.renter?.fullName ?? '',
          phone: r.renter?.phone ?? '',
          plate: r.vehicle ? plateOf(r.vehicle) : r.requestedMake ? `${r.requestedMake} ${r.requestedModel ?? ''} (class)` : '',
          supplier: r.vehicle ? supplierOfVehicle(r.vehicle) : '',
          start: day(r.startDate),
          end: day(r.endDate),
          returned: r.actualReturnDate ? day(localDay(r.actualReturnDate)) : null,
          days: r.totalDays,
          extraDays: extraDaysOf(r),
          billable: r.billableDays ?? r.totalDays,
          rate: r.dailyRate,
          extra: extraChargeOf(r),
          total: r.totalAmount,
          deposit: r.depositAmount,
          depositRefunded: yesNo(r.depositRefunded),
          paid: r.paidAmount ?? 0,
          balance: owedOn(r),
          supplierCost: r.supplierRentalCost ?? null,
          distance: r.endMileage != null && r.startMileage != null ? r.endMileage - r.startMileage : null,
          createdBy: r.createdBy?.name ?? '',
          notes: r.notes ?? ''
        }))
      );

      // --- Payment ledger -------------------------------------------------------------------------------------
      if (moduleOn(ctx, 'payments')) {
        addTable(
          workbook,
          'Payments',
          [
            { header: 'Receipt', key: 'receipt', width: 18 },
            { header: 'Date', key: 'date', format: 'day' },
            { header: 'Time', key: 'time', width: 8 },
            { header: 'Type', key: 'type', width: 11 },
            { header: 'Method', key: 'method', width: 20 },
            { header: `Amount (${currency})`, key: 'amount', format: 'money', width: 16 },
            { header: `Net effect (${currency})`, key: 'net', format: 'money', width: 16 },
            { header: 'Booking', key: 'rental', width: 16 },
            { header: 'Renter code', key: 'renterCode' },
            { header: 'Renter', key: 'renter', width: 24 },
            { header: 'Reference', key: 'reference', width: 18 },
            { header: 'Received by', key: 'by', width: 18 },
            { header: 'Void', key: 'void', width: 7 },
            { header: 'Void reason', key: 'voidReason', width: 28 },
            { header: 'Notes', key: 'notes', width: 36 }
          ],
          ledger.map((p) => ({
            receipt: p.receiptNumber,
            date: day(localDay(p.paidAt)),
            time: localTime(p.paidAt),
            type: p.type,
            method: labelOf('paymentMethods', p.method),
            amount: p.amount,
            net: p.voidedAt ? 0 : p.type === 'REFUND' ? -p.amount : p.amount,
            rental: p.rental?.code ?? '',
            renterCode: p.renter?.profileId ?? '',
            renter: p.renter?.fullName ?? '',
            reference: p.transactionReference ?? '',
            by: p.receivedBy?.name ?? '',
            void: yesNo(p.voidedAt),
            voidReason: p.voidReason ?? '',
            notes: p.notes ?? ''
          }))
        );
      }

      // --- Operating costs and fuel ---------------------------------------------------------------------------
      if (moduleOn(ctx, 'costs')) {
        addTable(
          workbook,
          'Costs',
          [
            { header: 'Date', key: 'date', format: 'day' },
            { header: 'Vehicle', key: 'plate', width: 14 },
            { header: 'Category', key: 'category', width: 22 },
            { header: 'Title', key: 'title', width: 36 },
            { header: `Amount (${currency})`, key: 'amount', format: 'money', width: 16 },
            { header: 'Service centre', key: 'center', width: 22 },
            { header: 'Invoice no.', key: 'invoice', width: 14 },
            { header: 'Odometer', key: 'odometer', width: 10 },
            { header: 'Bill attached', key: 'bill', width: 8 },
            { header: 'Logged by', key: 'by', width: 18 },
            { header: 'Notes', key: 'notes', width: 36 }
          ],
          costs.map((c) => ({
            date: day(c.incurredAt),
            plate: plateOf(c.vehicle),
            category: labelOf('costCategories', c.category),
            title: c.title,
            amount: c.amount,
            center: c.serviceCenter ?? '',
            invoice: c.invoiceNumber ?? '',
            odometer: c.odometer ?? null,
            bill: yesNo(c.billFile?.publicId),
            by: c.createdBy?.name ?? '',
            notes: c.notes ?? ''
          }))
        );
      }
      if (moduleOn(ctx, 'fuelLogs')) {
        addTable(
          workbook,
          'Fuel',
          [
            { header: 'Date', key: 'date', format: 'day' },
            { header: 'Vehicle', key: 'plate', width: 14 },
            { header: 'Litres', key: 'liters', width: 9 },
            { header: `Price per litre (${currency})`, key: 'price', format: 'money', width: 18 },
            { header: `Total (${currency})`, key: 'total', format: 'money', width: 14 },
            { header: 'Station', key: 'station', width: 22 },
            { header: 'Odometer', key: 'odometer', width: 10 },
            { header: 'Logged by', key: 'by', width: 18 },
            { header: 'Notes', key: 'notes', width: 36 }
          ],
          fuel.map((f) => ({
            date: day(f.filledAt),
            plate: plateOf(f.vehicle),
            liters: f.liters,
            price: f.pricePerLiter ?? null,
            total: f.totalCost,
            station: f.station ?? '',
            odometer: f.odometer ?? null,
            by: f.createdBy?.name ?? '',
            notes: f.notes ?? ''
          }))
        );
      }

      // --- Suppliers ------------------------------------------------------------------------------------------
      if (thirdParty) {
        const hireRows = counted
          .filter((r) => r.supplierRentalCost > 0)
          .map((r) => ({
            kind: 'Booking',
            supplier: supplierOfVehicle(r.vehicle),
            plate: r.vehicle ? plateOf(r.vehicle) : '',
            reference: r.code,
            status: r.status,
            start: day(r.startDate),
            end: day(r.endDate),
            terms: '',
            amount: r.supplierRentalCost
          }));
        const leaseRows = vehicles
          .map((v) => ({ v, amount: leaseCostOf(ctx, v, { from, to }) }))
          .filter(({ amount }) => amount > 0)
          .map(({ v, amount }) => {
            const start = dateString(v.supplierCost.startDate);
            const end = v.supplierCost.endDate ? dateString(v.supplierCost.endDate) : null;
            const today = todayIn(ctx.timezone);
            const last = [to, today, end].filter(Boolean).sort()[0];
            return {
              kind: 'Monthly lease',
              supplier: supplierOfVehicle(v._id),
              plate: v.plateNumber,
              reference: '',
              status: '',
              start: day(start > from ? start : from),
              end: day(last),
              terms: `${v.supplierCost.amount} per month`,
              amount
            };
          });
        addTable(
          workbook,
          'Supplier costs',
          [
            { header: 'Kind', key: 'kind', width: 14 },
            ...(suppliersOn ? [{ header: 'Supplier', key: 'supplier', width: 24 }] : []),
            { header: 'Vehicle', key: 'plate', width: 14 },
            { header: 'Booking', key: 'reference', width: 16 },
            { header: 'Booking status', key: 'status', width: 12 },
            { header: 'From', key: 'start', format: 'day' },
            { header: 'To', key: 'end', format: 'day' },
            { header: 'Lease terms', key: 'terms', width: 18 },
            { header: `Amount (${currency})`, key: 'amount', format: 'money', width: 16 }
          ],
          [...hireRows, ...leaseRows]
        );

        if (suppliersOn) {
          const owedTo = new Map();
          for (const row of [...hireRows, ...leaseRows]) owedTo.set(row.supplier, roundMoney((owedTo.get(row.supplier) ?? 0) + row.amount));
          const paidTo = new Map();
          for (const p of supplierPayments) {
            if (p.voidedAt) continue;
            const name = supplierById.get(String(p.supplier))?.name ?? '(deleted supplier)';
            paidTo.set(name, roundMoney((paidTo.get(name) ?? 0) + p.amount));
          }
          addTable(
            workbook,
            'Supplier summary',
            [
              { header: 'Supplier', key: 'name', width: 28 },
              { header: 'Code', key: 'code', width: 12 },
              { header: 'Status', key: 'status', width: 10 },
              { header: `Costs in period (${currency})`, key: 'owed', format: 'money', width: 20 },
              { header: `Paid in period (${currency})`, key: 'paid', format: 'money', width: 20 },
              { header: `Difference (${currency})`, key: 'diff', format: 'money', width: 18 }
            ],
            suppliers.map((s) => {
              const owed = owedTo.get(s.name) ?? 0;
              const paid = paidTo.get(s.name) ?? 0;
              return { name: s.name, code: s.profileId, status: s.status, owed, paid, diff: roundMoney(owed - paid) };
            })
          );
          addTable(
            workbook,
            'Supplier payments',
            [
              { header: 'Payment', key: 'number', width: 18 },
              { header: 'Date', key: 'date', format: 'day' },
              { header: 'Supplier', key: 'supplier', width: 24 },
              { header: `Amount (${currency})`, key: 'amount', format: 'money', width: 16 },
              { header: 'Method', key: 'method', width: 20 },
              { header: 'Reference', key: 'reference', width: 18 },
              { header: 'Recorded by', key: 'by', width: 18 },
              { header: 'Void', key: 'void', width: 7 },
              { header: 'Void reason', key: 'voidReason', width: 28 },
              { header: 'Notes', key: 'notes', width: 36 }
            ],
            supplierPayments.map((p) => ({
              number: p.paymentNumber,
              date: day(p.paidAt),
              supplier: supplierById.get(String(p.supplier))?.name ?? '(deleted supplier)',
              amount: p.amount,
              method: labelOf('paymentMethods', p.method),
              reference: p.transactionReference ?? '',
              by: p.recordedBy?.name ?? '',
              void: yesNo(p.voidedAt),
              voidReason: p.voidReason ?? '',
              notes: p.notes ?? ''
            }))
          );
        }
      }

      const body = Buffer.from(await workbook.xlsx.writeBuffer());
      return {
        filename: `finance-${from}-to-${to}.xlsx`,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        body
      };
    }
  };
}

module.exports = { createFinanceExport };
