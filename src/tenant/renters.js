const { z } = require('zod');
const { RESIDENT_TYPES } = require('../platform/config/schema');
const { forbidden, notFound } = require('../platform/errors');
const { parse, findOr404, nextCode, IdSchema, activeListKey, can, moduleOn } = require('./common');
const { presentRenter, presentRental, owedOn } = require('./presenters');
const { recordAudit } = require('./audit');
const { parseRecord, customFieldsInput, updateWithCustomFields, changedCustomFields, customFieldFiles, discardReplacedFieldFiles } = require('./fields');
const { fileInput, discardFiles } = require('./files');
const { refreshStorageUsage } = require('../platform/usage');

/** A document's type and number, with the scan the app uploaded (`file`, see files.js) when there is one. */
const DocumentInputSchema = (ctx) =>
  z.strictObject({
    type: activeListKey(ctx.config, 'documentTypes'),
    number: z.string().trim().min(1).max(60),
    file: fileInput(ctx, 'document').optional(),
    // Marking a document verified on entry needs renters:documents:verify.
    verified: z.boolean().default(false)
  });

const RENTER_FIELDS = {
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(5).max(30),
  email: z.email().transform((email) => email.toLowerCase()).nullable(),
  residentType: z.enum(RESIDENT_TYPES),
  country: z.string().trim().max(60).nullable(),
  address: z.string().trim().max(300).nullable(),
  emergencyContact: z
    .strictObject({ name: z.string().trim().min(1).max(120), phone: z.string().trim().max(30).optional(), relation: z.string().trim().max(40).optional() })
    .nullable(),
  notes: z.string().trim().max(1000)
};

const RenterInputSchema = (ctx) =>
  z.strictObject({
    ...RENTER_FIELDS,
    email: RENTER_FIELDS.email.optional(),
    residentType: RENTER_FIELDS.residentType.default('local'),
    country: RENTER_FIELDS.country.optional(),
    address: RENTER_FIELDS.address.optional(),
    emergencyContact: RENTER_FIELDS.emergencyContact.optional(),
    notes: RENTER_FIELDS.notes.default(''),
    documents: z.array(DocumentInputSchema(ctx)).max(10).default([]),
    customFields: customFieldsInput(ctx, 'renters')
  });

const RenterUpdateSchema = (ctx) =>
  z.strictObject(RENTER_FIELDS).partial().extend({ customFields: customFieldsInput(ctx, 'renters', { update: true }) });

const AttachFileSchema = (ctx) => z.strictObject({ file: fileInput(ctx, 'document') });

/**
 * Saves a parsed profile with the next code with the `rules.codePrefixes.renter`
 * prefix, e.g. SR-0146. The guest portal calls it inside its booking transaction.
 */
async function insertRenter(ctx, data, { source = 'COUNTER', session } = {}) {
  const profileId = await nextCode(ctx, { prefix: ctx.config.rules.codePrefixes.renter, sequence: 'renter', session });
  const [renter] = await ctx.models.Renter.create([{ ...data, profileId, source }], { session });
  return renter.toObject();
}

/** Computes per-renter rental counts and balances from a list of Rental records. */
function summarizeRenterRentals(rentals) {
  const byRenter = new Map();
  for (const r of rentals) {
    const key = String(r.renter);
    let s = byRenter.get(key);
    if (!s) {
      s = { rentalsCount: 0, activeRentalsCount: 0, reservedRentalsCount: 0, outstandingBalance: 0, heldDeposit: 0 };
      byRenter.set(key, s);
    }
    if (r.status === 'ACTIVE' || r.status === 'COMPLETED') s.rentalsCount += 1;
    if (r.status === 'ACTIVE') s.activeRentalsCount += 1;
    if (r.status === 'RESERVED') s.reservedRentalsCount += 1;
    if (r.status !== 'CANCELLED') {
      const owed = owedOn(r);
      if (owed > 0) s.outstandingBalance += owed;
      if (!r.depositRefunded && (r.depositAmount ?? 0) > 0) s.heldDeposit += r.depositAmount;
    }
  }
  return byRenter;
}

/**
 * Renter profiles with identity documents. Document types are the config's
 * `lists.documentTypes` keys; each profile reports what it lacks for the
 * tenant's compliance rules (see presenters.complianceOf).
 */
function createRenters({ platformDb }) {
  const refreshStorage = (ctx) => refreshStorageUsage({ Tenant: platformDb.models.Tenant, tenantId: ctx.tenantId, models: ctx.models });
  const assertCanVerify = (ctx, documents) => {
    if (documents.some((d) => d.verified) && !can(ctx, 'renters:documents:verify')) {
      throw forbidden("You don't have the renters:documents:verify permission");
    }
  };
  const withVerifier = (ctx, document) =>
    document.verified ? { ...document, verifiedBy: ctx.actor, verifiedAt: new Date() } : document;

  return {
    /** Newest first, each with its rental counts, outstanding balance and held deposit. */
    async listRenters(ctx) {
      const [renters, rentals] = await Promise.all([
        ctx.models.Renter.find().sort({ createdAt: -1 }).lean(),
        ctx.models.Rental.find({ status: { $ne: 'CANCELLED' } })
          .select('renter status totalAmount depositAmount depositRefunded paidAmount')
          .lean()
      ]);
      const statsOf = summarizeRenterRentals(rentals);
      return renters.map((r) => presentRenter(r, ctx, statsOf.get(String(r._id))));
    },

    async getRenter(ctx, renterId) {
      const renter = await findOr404(ctx.models.Renter, renterId, 'Renter');
      const showRentals = can(ctx, 'rentals:read') && moduleOn(ctx, 'rentals');
      const allRentals = await ctx.models.Rental.find({ renter: renter._id })
        .sort({ startDate: -1 })
        .populate('vehicle', 'plateNumber make model')
        .lean();
      const stats = summarizeRenterRentals(allRentals).get(String(renter._id));
      return {
        ...presentRenter(renter, ctx, stats),
        rentals: showRentals ? allRentals.map((r) => presentRental({ ...r, renter }, ctx)) : null
      };
    },

    async createRenter(ctx, input) {
      const data = parseRecord(RenterInputSchema(ctx), input, ctx.config, 'renters');
      assertCanVerify(ctx, data.documents);
      const renter = await insertRenter(ctx, { ...data, documents: data.documents.map((d) => withVerifier(ctx, d)) });
      if (data.documents.some((d) => d.file) || customFieldFiles(data.customFields).length) await refreshStorage(ctx);
      await recordAudit(ctx, { action: 'renter.created', entityType: 'renter', entityId: String(renter._id), summary: `Registered ${renter.fullName} (${renter.profileId})` });
      return presentRenter(renter, ctx);
    },

    async updateRenter(ctx, renterId, input) {
      const renter = await findOr404(ctx.models.Renter, renterId, 'Renter');
      const { customFields, ...changes } = parseRecord(RenterUpdateSchema(ctx), input, ctx.config, 'renters', { update: true });
      const updated = await ctx.models.Renter.findOneAndUpdate({ _id: renter._id }, updateWithCustomFields(changes, customFields), { returnDocument: 'after' }).lean();
      if (await discardReplacedFieldFiles(ctx, renter, customFields)) await refreshStorage(ctx);
      const fields = [...Object.keys(changes), ...changedCustomFields(renter, customFields)];
      await recordAudit(ctx, { action: 'renter.updated', entityType: 'renter', entityId: String(renter._id), summary: `Updated ${renter.fullName}: ${fields.join(', ')}` });
      return presentRenter(updated, ctx);
    },

    async addDocument(ctx, renterId, input) {
      const renter = await findOr404(ctx.models.Renter, renterId, 'Renter');
      const document = parse(DocumentInputSchema(ctx), input);
      assertCanVerify(ctx, [document]);
      const updated = await ctx.models.Renter.findOneAndUpdate(
        { _id: renter._id },
        { $push: { documents: withVerifier(ctx, document) } },
        { returnDocument: 'after', runValidators: true }
      ).lean();
      if (document.file) await refreshStorage(ctx);
      const scan = document.file ? ' with its scan' : '';
      await recordAudit(ctx, { action: 'renter.document_added', entityType: 'renter', entityId: String(renter._id), summary: `Added a ${document.type} document${scan} to ${renter.fullName}` });
      return presentRenter(updated, ctx);
    },

    /** Attaches the scan of a document, replacing (and deleting) the one it had. */
    async attachDocumentFile(ctx, renterId, documentId, input) {
      const renter = await findOr404(ctx.models.Renter, renterId, 'Renter');
      const document = findDocument(renter, documentId);
      const { file } = parse(AttachFileSchema(ctx), input);
      const updated = await ctx.models.Renter.findOneAndUpdate(
        { _id: renter._id, 'documents._id': document._id },
        { $set: { 'documents.$.file': file } },
        { returnDocument: 'after' }
      ).lean();
      await discardFiles(ctx, [document.file], 'document');
      await refreshStorage(ctx);
      await recordAudit(ctx, {
        action: 'renter.document_file_attached',
        entityType: 'renter',
        entityId: String(renter._id),
        summary: `${document.file ? 'Replaced' : 'Attached'} the scan of ${renter.fullName}'s ${document.type}`
      });
      return presentRenter(updated, ctx);
    },

    async verifyDocument(ctx, renterId, documentId) {
      const renter = await findOr404(ctx.models.Renter, renterId, 'Renter');
      const document = findDocument(renter, documentId);
      const updated = await ctx.models.Renter.findOneAndUpdate(
        { _id: renter._id, 'documents._id': document._id },
        { $set: { 'documents.$.verified': true, 'documents.$.verifiedBy': ctx.actor, 'documents.$.verifiedAt': new Date() } },
        { returnDocument: 'after' }
      ).lean();
      await recordAudit(ctx, { action: 'renter.document_verified', entityType: 'renter', entityId: String(renter._id), summary: `Verified ${renter.fullName}'s ${document.type}` });
      return presentRenter(updated, ctx);
    }
  };
}

function findDocument(renter, documentId) {
  const { success } = IdSchema.safeParse(documentId);
  const document = success && renter.documents.find((d) => String(d._id) === documentId);
  if (!document) throw notFound('Document not found');
  return document;
}

module.exports = { createRenters, insertRenter, RENTER_FIELDS };
