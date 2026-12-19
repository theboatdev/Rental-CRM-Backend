const { z } = require('zod');
const { MODULES, MODULE_KEYS, TAB_MODULE_KEYS } = require('./modules');
const { formatPath } = require('./path');
const { FINANCIAL_FIELDS, BOOKING_PRICING_FIELDS } = require('../rbac/financialFields');
const { BUILT_IN_FIELDS, FIELD_SECTIONS } = require('./fields');
const { RETURN_RECEIPT_DEFAULTS, RETURN_RECEIPT_PLACEHOLDERS, BOOKING_INVOICE_DEFAULTS, BOOKING_INVOICE_PLACEHOLDERS, unknownPlaceholders } = require('./documents');
const { SUPPLIER_COST_BASES } = require('../../models/tenant/enums');

const CONFIG_SCHEMA_VERSION = 1;
const RESIDENT_TYPES = ['local', 'tourist'];
/** How extra days (extensions, late returns) are charged: see modules.rentals.extraDaysPricing. */
const EXTRA_DAYS_PRICING = ['customRate', 'dailyRatePlusLateFee'];
/** Filters the tenant app's fleet tab can offer, in their default order. */
const VEHICLE_FILTERS = ['status', 'transmission', 'fuelType', 'ownership', 'make', 'documentAlerts'];
/** Filters the tenant app's Renters page can offer, in their default order. */
const RENTER_FILTERS = ['nationality', 'active', 'inactive', 'currentlyHired', 'repeatClients', 'outstandingBalance', 'depositHeld'];

// ---------------------------------------------------------------------------
// Primitive validators
// ---------------------------------------------------------------------------

let currencyCodes;
function isSupportedCurrency(code) {
  if (currencyCodes === undefined) {
    try {
      currencyCodes = new Set(Intl.supportedValuesOf('currency'));
    } catch {
      currencyCodes = null; // Runtime without Intl.supportedValuesOf: accept any well-formed code.
    }
  }
  return currencyCodes ? currencyCodes.has(code) : true;
}

function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function isValidLocale(tag) {
  try {
    return Intl.getCanonicalLocales(tag).length === 1;
  } catch {
    return false;
  }
}

const CRON_FIELD = /^[\d*/,-]+$/;

const hexColor = z.string().regex(/^#[0-9A-Fa-f]{6}$/, { error: 'Use a 6-digit hex colour such as #FF4F00' });

const currencyCode = z
  .string()
  .regex(/^[A-Z]{3}$/, { error: 'Use an ISO 4217 currency code such as LKR or USD' })
  .refine(isSupportedCurrency, { error: 'Unknown currency code' });

const e164Phone = z
  .string()
  .regex(/^\+[1-9]\d{6,14}$/, { error: 'Use international format without spaces, e.g. +94771234567' });

const cronExpression = z
  .string()
  .trim()
  .refine(
    (value) => {
      const fields = value.split(/\s+/);
      return fields.length === 5 && fields.every((field) => CRON_FIELD.test(field));
    },
    { error: 'Use a 5-field cron expression such as 0 8 * * 1 (Mondays 08:00)' }
  );

const LIST_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;
const listKey = z.string().regex(LIST_KEY_PATTERN, { error: 'Keys are UPPER_SNAKE_CASE, e.g. BANK_TRANSFER' });

const codePrefix = z.string().regex(/^[A-Z]{2,6}$/, { error: 'Use 2–6 capital letters' });

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

const BrandingSchema = z.strictObject({
  displayName: z.string().trim().min(2).max(80),
  shortName: z.string().trim().min(1).max(24),
  tagline: z.string().trim().max(140).default(''),
  logoUrl: z.url({ protocol: /^https$/, error: 'Logo must be an https URL' }).nullable().default(null),
  primaryColor: hexColor,
  supportEmail: z.email().nullable().default(null),
  supportPhone: z.string().trim().max(32).nullable().default(null),
  /** Number renters message to confirm bookings (guest portal voucher). */
  whatsappNumber: e164Phone.nullable().default(null)
});

const LocaleSchema = z.strictObject({
  country: z.string().regex(/^[A-Z]{2}$/, { error: 'Use an ISO 3166-1 alpha-2 country code such as LK' }),
  currency: currencyCode,
  secondaryCurrency: currencyCode.nullable().default(null),
  timezone: z.string().refine(isValidTimeZone, { error: 'Unknown IANA time zone, e.g. Asia/Colombo' }),
  dateLocale: z.string().refine(isValidLocale, { error: 'Use a BCP 47 locale such as en-GB' }),
  distanceUnit: z.enum(['km', 'mi']).default('km')
});

const enabled = { enabled: z.boolean() };

const ModulesSchema = z.strictObject({
  dashboard: z.strictObject({ ...enabled }),
  vehicles: z.strictObject({
    ...enabled,
    /** Distance between routine services; drives "service due" warnings. */
    serviceIntervalKm: z.number().int().positive().default(5000),
    /**
     * When on: vehicles can be marked OWNED or THIRD_PARTY, third-party
     * vehicles carry supplier cost terms (see supplierCostBases), bookings for
     * them capture a supplier rental cost, and profit breaks into gross
     * (revenue − supplier costs) and net (gross − operating costs).
     */
    thirdPartyVehicles: z.boolean().default(false),
    /**
     * Supplier cost bases staff may pick on a third-party vehicle: DAILY
     * (× billable days per booking), MONTHLY (lease accrued over the contract
     * period) and FIXED (flat amount per booking).
     */
    supplierCostBases: z.array(z.enum(SUPPLIER_COST_BASES)).min(1).default([...SUPPLIER_COST_BASES]),
    /** Pre-selected basis on new third-party vehicles; must be one of supplierCostBases. */
    supplierCostDefaultBasis: z.enum(SUPPLIER_COST_BASES).default('DAILY'),
    /**
     * When on (default): each vehicle must have a daily rate; bookings may
     * override it. When off: the rate is entered on each booking instead.
     */
    rateOnVehicle: z.boolean().default(true),
    /**
     * The fleet tab's filters (the search bar is always there). `builtIn`
     * lists the platform's filters to show, in order; `customFields` lists
     * vehicle custom fields of type select or boolean to filter by.
     */
    filters: z
      .strictObject({
        builtIn: z.array(z.enum(VEHICLE_FILTERS)).default([...VEHICLE_FILTERS]),
        customFields: z.array(z.string()).max(20).default([])
      })
      .prefault({})
  }).superRefine((vehicles, ctx) => {
    if (new Set(vehicles.filters.builtIn).size !== vehicles.filters.builtIn.length) {
      ctx.addIssue({ code: 'custom', path: ['filters', 'builtIn'], message: 'Each filter may only be listed once' });
    }
    if (new Set(vehicles.supplierCostBases).size !== vehicles.supplierCostBases.length) {
      ctx.addIssue({ code: 'custom', path: ['supplierCostBases'], message: 'Each basis may only be listed once' });
    }
    if (!vehicles.supplierCostBases.includes(vehicles.supplierCostDefaultBasis)) {
      ctx.addIssue({ code: 'custom', path: ['supplierCostDefaultBasis'], message: 'Must be one of the allowed bases' });
    }
  }),
  renters: z
    .strictObject({
      ...enabled,
      /** When on (default): staff can search client profiles by name, phone, ID, or email. */
      search: z.boolean().default(true),
      /** Which client-profile filters are shown on the Renters page. */
      filters: z.array(z.enum(RENTER_FILTERS)).default([...RENTER_FILTERS])
    })
    .superRefine((renters, ctx) => {
      if (new Set(renters.filters).size !== renters.filters.length) {
        ctx.addIssue({ code: 'custom', path: ['filters'], message: 'Each filter may only be listed once' });
      }
    }),
  rentals: z.strictObject({
    ...enabled,
    inspectionPoints: z.array(z.string().trim().min(1).max(60)).min(1).max(20),
    requirePickupInspection: z.boolean().default(true),
    requireDropInspection: z.boolean().default(true),
    /**
     * How counter reservations pick a vehicle:
     * - specificVehicle: must pick a plate (current default)
     * - vehicleClass: reserve by make + model; assign a plate later
     * - both: staff choose per booking
     */
    reservationMode: z.enum(['specificVehicle', 'vehicleClass', 'both']).default('specificVehicle'),
    /**
     * When on: roles without financials:view no longer see booking prices
     * (daily rate, total, deposit, supplier rental cost, outstanding balance)
     * or vehicle rates. Payment ledger amounts stay visible so staff can still
     * collect money. Default off.
     */
    hideBookingPricingWithoutFinancials: z.boolean().default(false),
    /**
     * How days added after booking (extensions and late returns) are charged:
     * - customRate: at a rate staff choose for them (the daily rate by default)
     * - dailyRatePlusLateFee: always at the daily rate, and a late return can
     *   also carry a one-off late fee (defaultLateFee pre-filled)
     */
    extraDaysPricing: z.enum(EXTRA_DAYS_PRICING).default('customRate'),
    /** dailyRatePlusLateFee: the late fee suggested on a late return; 0 = none. */
    defaultLateFee: z.number().min(0).default(0)
  }),
  calendar: z.strictObject({ ...enabled }),
  payments: z.strictObject({ ...enabled }),
  costs: z.strictObject({ ...enabled, requireBillUpload: z.boolean().default(false) }),
  // Default off so older published configs without this key still validate.
  suppliers: z.strictObject({ ...enabled }).default({ enabled: false }),
  fuelLogs: z.strictObject({ ...enabled }),
  whatsappDigest: z.strictObject({
    ...enabled,
    /** Evaluated in the tenant's locale.timezone. */
    cron: cronExpression.default('0 8 * * 1'),
    recipients: z.array(e164Phone).max(10).default([])
  }),
  guestPortal: z.strictObject({
    ...enabled,
    residentTypes: z.array(z.enum(RESIDENT_TYPES)).min(1).default(['local', 'tourist']),
    requireDocumentUpload: z.boolean().default(true)
  })
});

const NavigationItemSchema = z.strictObject({
  module: z.enum(TAB_MODULE_KEYS),
  label: z.string().trim().min(1).max(40)
});

const ListItemSchema = z.strictObject({
  key: listKey,
  label: z.string().trim().min(1).max(80),
  active: z.boolean().default(true)
});

const DocumentTypeSchema = ListItemSchema.extend({
  /** Resident types that must provide this document before a rental. */
  requiredFor: z.array(z.enum(RESIDENT_TYPES)).default([])
});

/** One kind of compliance document a vehicle must carry (e.g. insurance, revenue licence). */
const VehicleDocumentTypeSchema = ListItemSchema.extend({
  /** Days before expiry to show a document_expiry alert on the dashboard (default 7). */
  alertDaysBefore: z.number().int().min(1).max(365).default(7)
});

function uniqueKeys(items, ctx) {
  const seen = new Set();
  items.forEach((entry, index) => {
    if (seen.has(entry.key)) {
      ctx.addIssue({ code: 'custom', message: `Duplicate key "${entry.key}"`, path: [index, 'key'] });
    }
    seen.add(entry.key);
  });
}

const keyedList = (item) => z.array(item).min(1).superRefine(uniqueKeys);

const ListsSchema = z.strictObject({
  documentTypes: keyedList(DocumentTypeSchema),
  paymentMethods: keyedList(ListItemSchema),
  costCategories: keyedList(ListItemSchema),
  /** Vehicle compliance document types (e.g. insurance, revenue licence). May be empty. */
  vehicleDocumentTypes: z.array(VehicleDocumentTypeSchema).superRefine(uniqueKeys).default([])
});

const RulesSchema = z.strictObject({
  defaultDepositAmount: z.number().nonnegative(),
  minRentalDays: z.number().int().min(1).default(1),
  /** A tourist must hold at least one of these document types (empty = no check). */
  touristPermitDocumentKeys: z.array(listKey).default([]),
  codePrefixes: z.strictObject({
    rental: codePrefix,
    booking: codePrefix,
    receipt: codePrefix,
    advance: codePrefix,
    renter: codePrefix,
    // Default so older published configs without a supplier prefix still validate.
    supplier: codePrefix.default('SUP'),
    // Payments to suppliers, e.g. SPAY-2026-0007. Defaulted like `supplier`.
    supplierPayment: codePrefix.default('SPAY')
  })
});

// Fields: every field of each kind of record. `builtIn` holds the settings of
// the fields in BUILT_IN_FIELDS (./fields.js), `custom` the tenant's own,
// whose values records keep in `customFields`, keyed by field key
// (src/tenant/fields.js).

const CUSTOM_FIELD_TYPES = ['text', 'longText', 'number', 'date', 'boolean', 'select', 'file'];
const CUSTOM_FIELD_KEY_PATTERN = /^[a-z][a-zA-Z0-9]{1,39}$/;
const MAX_CUSTOM_FIELDS = 20;
/** What a `file` field takes: `images` (stored as JPEGs), or `documents` (images or PDF). See src/tenant/files.js. */
const FILE_FIELD_ACCEPTS = ['images', 'documents'];

const customFieldKey = z
  .string()
  .regex(CUSTOM_FIELD_KEY_PATTERN, { error: 'Keys are camelCase letters and digits, e.g. insuranceExpiry' })
  // Responses drop these names for roles without financials:view (and booking prices when that setting is on).
  .refine((key) => !FINANCIAL_FIELDS.has(key) && !BOOKING_PRICING_FIELDS.has(key), { error: 'This key is reserved' });

const fieldLabel = z.string().trim().min(1).max(60);
const fieldHelpText = z.string().trim().max(200).default('');

const customFieldBase = {
  key: customFieldKey,
  label: fieldLabel,
  /** Needed when a record is created, and can't be cleared afterwards. A required yes/no field must be ticked. */
  required: z.boolean().default(false),
  /** An inactive field is hidden from forms and views; records keep its values. */
  active: z.boolean().default(true),
  /** Also shown as a column in the section's list. */
  showInList: z.boolean().default(false),
  helpText: fieldHelpText
};

const CustomFieldSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...customFieldBase, type: z.literal('text'), maxLength: z.number().int().min(1).max(500).default(200) }),
  z.strictObject({ ...customFieldBase, type: z.literal('longText'), maxLength: z.number().int().min(1).max(5000).default(2000) }),
  z
    .strictObject({ ...customFieldBase, type: z.literal('number'), min: z.number().nullable().default(null), max: z.number().nullable().default(null) })
    .refine((field) => field.min === null || field.max === null || field.min <= field.max, { error: 'Must be at least the minimum', path: ['max'] }),
  z.strictObject({ ...customFieldBase, type: z.literal('date') }),
  z.strictObject({ ...customFieldBase, type: z.literal('boolean') }),
  z.strictObject({ ...customFieldBase, type: z.literal('select'), options: keyedList(ListItemSchema).max(50) }),
  // One uploaded file per record. It counts towards limits.storageGb.
  z.strictObject({ ...customFieldBase, type: z.literal('file'), accept: z.enum(FILE_FIELD_ACCEPTS).default('images') })
]);

/** A built-in field's settings. A core field can be renamed and given help text, nothing else. */
function builtInFieldSchema(field) {
  const always = (what) => z.literal(true, { error: `${field.label} is a core field, so it's always ${what}` }).default(true);
  return z
    .strictObject({
      label: fieldLabel.default(field.label),
      helpText: fieldHelpText,
      active: field.core ? always('on') : z.boolean().default(true),
      required: field.core ? always('required') : z.boolean().default(field.required ?? false),
      showInList: field.core ? always('shown in lists') : z.boolean().default(field.showInList ?? false)
    })
    .prefault({});
}

function fieldSectionSchema(section) {
  const builtInKeys = new Set(BUILT_IN_FIELDS[section].map((field) => field.key));
  return z
    .strictObject({
      // Every built-in field is always listed; a missing one gets its defaults.
      builtIn: z.strictObject(Object.fromEntries(BUILT_IN_FIELDS[section].map((field) => [field.key, builtInFieldSchema(field)]))).prefault({}),
      custom: z
        .array(CustomFieldSchema)
        .max(MAX_CUSTOM_FIELDS)
        .superRefine(uniqueKeys)
        .superRefine((fields, ctx) =>
          fields.forEach((field, index) => {
            if (builtInKeys.has(field.key)) ctx.addIssue({ code: 'custom', message: `"${field.key}" is a built-in field`, path: [index, 'key'] });
          })
        )
        .default([])
    })
    .prefault({});
}

const FieldsSchema = z.strictObject(Object.fromEntries(FIELD_SECTIONS.map((section) => [section, fieldSectionSchema(section)]))).prefault({});

/** `fields` with every setting at its default. */
const DEFAULT_FIELDS = FieldsSchema.parse(undefined);

// Documents: what the PDFs the tenant app issues contain (./documents.js).

/** Text that may use `placeholders` (default: the return receipt's), and no other `{names}`. */
const placeholderText = (min, max, placeholders = RETURN_RECEIPT_PLACEHOLDERS) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .superRefine((text, ctx) => {
      for (const name of unknownPlaceholders(text, placeholders)) {
        const known = placeholders.map((p) => `{${p.key}}`).join(', ');
        ctx.addIssue({ code: 'custom', message: `{${name}} isn't a placeholder. Use ${known}` });
      }
    });

/** A full http(s) link, such as a Google review page. */
const isWebLink = (value) => {
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const ReturnReceiptSchema = z
  .strictObject({
    /** Completed rentals can be downloaded as a PDF bill for the renter, confirming the return. */
    enabled: z.boolean().default(true),
    title: z.string().trim().min(1).max(60).default(RETURN_RECEIPT_DEFAULTS.title),
    /** Lines printed under the business name: address, registration or tax number. */
    issuerDetails: z.array(z.string().trim().min(1).max(120)).max(6).default([]),
    /** Confirms the return, near the top of the receipt. */
    returnStatement: placeholderText(1, 400).default(RETURN_RECEIPT_DEFAULTS.returnStatement),
    showInspections: z.boolean().default(true),
    /** Embeds the inspection photos (needs showInspections). They make the PDF larger. */
    showInspectionPhotos: z.boolean().default(true),
    /** The rental's payments; only for members with payments:read, and the totals show either way. */
    showPayments: z.boolean().default(true),
    /** The rental's custom fields (fields.rentals.custom) and notes. */
    showCustomFields: z.boolean().default(true),
    /** Signature lines for the renter and the business. */
    showSignatures: z.boolean().default(true),
    /** Terms or a thank-you, at the end. */
    footer: placeholderText(0, 600).default(RETURN_RECEIPT_DEFAULTS.footer),
    /** The business's Google review page, linked at the end of the receipt. Null = no review link. */
    googleReviewUrl: z
      .string()
      .trim()
      .max(500)
      .refine(isWebLink, { error: 'Use the full link, starting with https://' })
      .nullable()
      .default(null),
    /** The line asking for a review, above the link. */
    googleReviewText: z.string().trim().min(1).max(160).default(RETURN_RECEIPT_DEFAULTS.googleReviewText),
    paperSize: z.enum(['A4', 'LETTER']).default('A4')
  })
  .prefault({});

const bookingInvoiceText = (min, max) => placeholderText(min, max, BOOKING_INVOICE_PLACEHOLDERS);

const BookingInvoiceSchema = z
  .strictObject({
    /**
     * Emails the booking invoice (PDF) to the renter when staff place a
     * booking. Needs the renter's email and the tenant's SMTP connection
     * (integrations); without either the booking goes ahead and nothing is sent.
     */
    autoEmail: z.boolean().default(false),
    title: z.string().trim().min(1).max(60).default(BOOKING_INVOICE_DEFAULTS.title),
    /** Lines printed under the business name: address, registration or tax number. */
    issuerDetails: z.array(z.string().trim().min(1).max(120)).max(6).default([]),
    emailSubject: bookingInvoiceText(1, 150).default(BOOKING_INVOICE_DEFAULTS.emailSubject),
    /** Plain text; the invoice is attached as a PDF. */
    emailBody: bookingInvoiceText(1, 2000).default(BOOKING_INVOICE_DEFAULTS.emailBody),
    /** Terms or a thank-you, at the end of the PDF. */
    footer: bookingInvoiceText(0, 600).default(BOOKING_INVOICE_DEFAULTS.footer),
    paperSize: z.enum(['A4', 'LETTER']).default('A4')
  })
  .prefault({});

const DocumentsSchema = z.strictObject({ returnReceipt: ReturnReceiptSchema, bookingInvoice: BookingInvoiceSchema }).prefault({});

/** `documents` with every setting at its default. */
const DEFAULT_DOCUMENTS = DocumentsSchema.parse(undefined);

const LimitsSchema = z.strictObject({
  maxVehicles: z.number().int().min(1).max(10_000),
  maxUsers: z.number().int().min(1).max(1_000),
  storageGb: z.number().positive().max(1_000)
});

// ---------------------------------------------------------------------------
// Tenant config
// ---------------------------------------------------------------------------

const TenantConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
    branding: BrandingSchema,
    locale: LocaleSchema,
    modules: ModulesSchema,
    navigation: z.array(NavigationItemSchema).min(1),
    lists: ListsSchema,
    rules: RulesSchema,
    fields: FieldsSchema,
    documents: DocumentsSchema,
    limits: LimitsSchema
  })
  .superRefine((config, ctx) => {
    for (const key of MODULE_KEYS) {
      if (!config.modules[key].enabled) continue;
      for (const required of MODULES[key].requires) {
        if (!config.modules[required].enabled) {
          ctx.addIssue({
            code: 'custom',
            message: `${MODULES[key].label} requires ${MODULES[required].label} to be enabled`,
            path: ['modules', key, 'enabled']
          });
        }
      }
    }

    const navModules = new Set();
    config.navigation.forEach((item, index) => {
      if (navModules.has(item.module)) {
        ctx.addIssue({ code: 'custom', message: `"${item.module}" appears more than once`, path: ['navigation', index, 'module'] });
      }
      navModules.add(item.module);
    });
    for (const key of TAB_MODULE_KEYS) {
      if (config.modules[key].enabled && !navModules.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `${MODULES[key].label} is enabled but missing from navigation`,
          path: ['navigation']
        });
      }
    }

    const documentKeys = new Set(config.lists.documentTypes.map((doc) => doc.key));
    config.rules.touristPermitDocumentKeys.forEach((key, index) => {
      if (!documentKeys.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `"${key}" is not a document type in lists.documentTypes`,
          path: ['rules', 'touristPermitDocumentKeys', index]
        });
      }
    });

    const vehicleFields = new Map(config.fields.vehicles.custom.map((field) => [field.key, field]));
    const filterKeys = new Set();
    config.modules.vehicles.filters.customFields.forEach((key, index) => {
      const path = ['modules', 'vehicles', 'filters', 'customFields', index];
      const field = vehicleFields.get(key);
      if (filterKeys.has(key)) ctx.addIssue({ code: 'custom', message: `"${key}" appears more than once`, path });
      else if (!field) ctx.addIssue({ code: 'custom', message: `"${key}" is not a custom field in fields.vehicles`, path });
      else if (field.type !== 'select' && field.type !== 'boolean') {
        ctx.addIssue({ code: 'custom', message: `"${field.label}" can't be a filter: only choice-list and yes/no fields can`, path });
      }
      filterKeys.add(key);
    });

    if (config.locale.secondaryCurrency === config.locale.currency) {
      ctx.addIssue({
        code: 'custom',
        message: 'Secondary currency must differ from the main currency',
        path: ['locale', 'secondaryCurrency']
      });
    }
  });

/**
 * Validates a config document and applies defaults.
 * Returns `{ success: true, data }` or `{ success: false, issues: [{ path, message }] }`,
 * where `path` is dotted, e.g. `modules.rentals.inspectionPoints[2]`.
 */
function parseTenantConfig(input) {
  const result = TenantConfigSchema.safeParse(input);
  if (result.success) return { success: true, data: result.data };
  return {
    success: false,
    issues: result.error.issues.map((issue) => ({ path: formatPath(issue.path), message: issue.message }))
  };
}

/**
 * A stored config with the defaults of sections added since it was published
 * (e.g. `fields`), so readers can rely on every section being there.
 * A config that no longer validates is returned as it is.
 */
function withConfigDefaults(config) {
  const result = TenantConfigSchema.safeParse(config);
  return result.success ? result.data : config;
}

/** JSON Schema of the config file, for editors (autocomplete and structural checks). */
function getTenantConfigJsonSchema() {
  return z.toJSONSchema(TenantConfigSchema, { io: 'input', target: 'draft-7' });
}

module.exports = {
  CONFIG_SCHEMA_VERSION,
  RESIDENT_TYPES,
  VEHICLE_FILTERS,
  EXTRA_DAYS_PRICING,
  RENTER_FILTERS,
  LIST_KEY_PATTERN,
  CUSTOM_FIELD_TYPES,
  CUSTOM_FIELD_KEY_PATTERN,
  FILE_FIELD_ACCEPTS,
  DEFAULT_FIELDS,
  DEFAULT_DOCUMENTS,
  MAX_CUSTOM_FIELDS,
  TenantConfigSchema,
  parseTenantConfig,
  withConfigDefaults,
  getTenantConfigJsonSchema
};
