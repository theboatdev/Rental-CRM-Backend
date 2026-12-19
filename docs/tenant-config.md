# Tenant config

Each tenant has a JSON config document that controls what its app shows and how it behaves. It covers branding, locale and currency, which feature modules are on, tab order and labels, dropdown lists, business rules, and plan limits.

Super admins edit it in the admin dashboard, under **Tenants → (tenant) → Edit config**. They can:

- edit it through the form tabs or the **Raw JSON** tab;
- **upload a `.json` file** for the tenant (**Upload JSON**);
- download the current draft as `<slug>.config.json`.

The backend owns the schema and does all validation:

- **Schema and validation:** [`src/platform/config/schema.js`](../src/platform/config/schema.js) (`TenantConfigSchema`, `parseTenantConfig`)
- **Templates:** [`src/platform/config/templates/`](../src/platform/config/templates/) (`base.json`, `sri-lanka.json`)
- **Editor JSON Schema:** `getTenantConfigJsonSchema()`, served as `configJsonSchema` by `GET /api/platform/meta`. It drives autocomplete and structural checks in the Raw JSON tab.

## Lifecycle

1. **Draft or upload.** Edits stay in the browser until published.
   - The editor sends the draft to `POST /api/platform/tenants/:id/config/validate` about 400 ms after each change.
   - An uploaded file goes the same way, as raw text (`configText`), so JSON syntax errors come back as issues too.
   - The backend returns the issues (shown per tab), the diff against the active version, and any removed list keys.
   - **Review & publish** stays disabled until the latest draft has been checked.
2. **Publish.** You have to write a change note. The backend validates again on publish and creates a new **immutable version** and an audit entry.
3. **Concurrency.** A publish carries `baseVersion`. If someone else published in the meantime, it's rejected with a conflict, so nobody overwrites changes they never saw.
4. **Restore.** Republishes an old version as the newest one. History is never rewritten.

How each app uses it:

- **Backend:** loads the active version into `req.config` for every tenant request, which drives `requireModule`, permission filtering, list validation and limits.
- **Tenant app:** fetches it once at sign-in from `GET /api/v1/config` (with an ETag). It drives the tabs, CSS branding variables, `Intl` currency and date formatting, and dropdowns.

## Sections

| Section | Fields | Notes |
|---|---|---|
| `schemaVersion` | `1` | Bumped only with a migration (see below) |
| `branding` | `displayName`, `shortName`, `tagline`, `logoUrl` (https), `primaryColor` (`#RRGGBB`), `supportEmail`, `supportPhone`, `whatsappNumber` (E.164) | `whatsappNumber` is where guests send their booking voucher |
| `locale` | `country` (ISO 3166 alpha-2), `currency` and `secondaryCurrency` (ISO 4217), `timezone` (IANA), `dateLocale` (BCP 47), `distanceUnit` (`km`/`mi`) | The timezone also schedules the WhatsApp digest |
| `modules` | `{ enabled }` for each of `dashboard`, `vehicles`, `renters`, `rentals`, `calendar`, `payments`, `costs`, `fuelLogs`, `whatsappDigest`, `guestPortal`, plus per-module settings | See below |
| `navigation` | Ordered `{ module, label }` for tab modules | Tabs of disabled modules are hidden, not removed |
| `lists` | `documentTypes` (with `requiredFor: local/tourist`), `paymentMethods`, `costCategories`: each item is `{ key, label, active }` | See "List keys" |
| `rules` | `defaultDepositAmount`, `minRentalDays`, `touristPermitDocumentKeys`, `codePrefixes` (`rental`, `booking`, `receipt`, `advance`, `renter`, `supplier`, `supplierPayment`) | Prefixes produce codes like `RNT-2026-0042` |
| `fields` | `vehicles`, `renters`, `rentals`, `payments`, `costs`: each `{ builtIn, custom }` | Every field of each record type. Optional; filled in with defaults. See "Fields" |
| `documents` | `returnReceipt` | The PDFs the tenant app issues. Optional; filled in with defaults. See "Documents" |
| `limits` | `maxVehicles`, `maxUsers`, `storageGb` | Enforced by the API; usage is shown next to each limit |

Module settings:

| Module | Settings |
|---|---|
| `vehicles` | `serviceIntervalKm`: drives service-due warnings; `thirdPartyVehicles` (default off): mark vehicles as owned or supplier-sourced, record what the tenant pays the supplier on each third-party vehicle, capture a supplier rental cost on those bookings, and break profit into gross and net; `supplierCostBases` (default all of `DAILY`, `MONTHLY`, `FIXED`): which supplier cost bases staff may pick — DAILY = amount × billable days per booking, FIXED = flat amount per booking (both pre-fill the booking's supplier cost, which staff may override), MONTHLY = a lease accrued over the contract dates (pro-rated by days in each month) in supplier costs whether rented or not; `supplierCostDefaultBasis` (default `DAILY`, must be in `supplierCostBases`); `filters`: the fleet tab's filters (its search bar, by plate or make and model, is always there) — `builtIn` (default all, in this order: `status`, `transmission`, `fuelType`, `ownership`, `make`, `documentAlerts`) lists the filters shown and their order, `customFields` (default none) lists vehicle custom fields of type `select` or `boolean` to filter by. The tenant app hides a filter that can't apply: transmission or fuel when that field is off, ownership unless `thirdPartyVehicles` is on, make when the fleet has one make, document alerts without `lists.vehicleDocumentTypes`, and inactive custom fields |
| `rentals` | `inspectionPoints` (the checklist, with a photo per point), `requirePickupInspection`, `requireDropInspection` (every point checked; photos stay optional), `reservationMode` (`specificVehicle` = registration required at booking; `vehicleClass` = hold by make/model and assign a plate later; `both` = staff choose per booking). Default `specificVehicle`. Check-in always needs a concrete vehicle. `hideBookingPricingWithoutFinancials` (default off): roles without `financials:view` no longer see booking prices (rate, total, deposit, supplier cost, outstanding balance) or vehicle rates; payment ledger amounts stay visible. `extraDaysPricing`: how days added after booking (extending an active rental, returning late) are charged — `customRate` (default) at a rate staff choose, pre-filled with the daily rate; `dailyRatePlusLateFee` always at the daily rate, and a late return can also carry a one-off late fee, pre-filled with `defaultLateFee` (default 0, no fee). |
| `costs` | `requireBillUpload`: a cost can't be logged without its scanned bill |
| `whatsappDigest` | `cron` (5 fields, in the tenant's timezone), `recipients` (E.164). Sending also needs the tenant's WhatsApp connection, set on its page in the admin dashboard |
| `guestPortal` | `residentTypes` (who can self-register), `requireDocumentUpload` (online bookings need a scan of every document, and the ones the renter type requires) |

Every object is **strict**, so unknown keys such as a misspelled module are rejected rather than ignored.

## Cross-field rules

The schema rejects a config that is internally inconsistent:

- **Module dependencies.** An enabled module needs the modules it depends on, e.g. `calendar` and `payments` need `rentals`, which needs `vehicles` and `renters`. Dependencies live in `MODULES[key].requires` (`src/platform/config/modules.js`).
- **Navigation.** Every enabled tab module must appear in `navigation` exactly once. The form adds a tab automatically when you enable a module.
- **Tourist permit keys.** `rules.touristPermitDocumentKeys` must reference keys that exist in `lists.documentTypes`.
- **Unique keys.** Keys in each list must be unique.
- **Currencies.** `locale.secondaryCurrency` must differ from `locale.currency`.
- **Fleet filters.** Each key in `modules.vehicles.filters.customFields` must be a `select` or `boolean` field in `fields.vehicles.custom`, listed once. Turn the filter off before removing the field or changing its type.

## List keys

Tenant records store the list **key** (`BANK_TRANSFER`), never the label, so labels can change freely.

Removing or renaming a key that published records use leaves those records pointing at nothing. Set `active: false` instead. The editor marks published keys with a lock, and the publish dialog warns when keys are removed (`removedListKeys`).

## Fields

`fields` lists every field of vehicles, renters, rentals, payments and costs, so the config shows exactly what the tenant app's forms, detail views and lists show. Each record type has two parts:

- `builtIn`: settings for the fields the platform has, one entry per field.
- `custom`: the tenant's own fields, such as an insurance expiry date on vehicles or a flight number on rentals.

```json
"fields": {
  "vehicles": {
    "builtIn": {
      "year": { "label": "Year", "required": false },
      "thumbnail": { "label": "Photo", "active": false }
    },
    "custom": [
      { "key": "insuranceExpiry", "label": "Insurance expiry", "type": "date", "required": true },
      { "key": "colour", "label": "Colour", "type": "select", "showInList": true,
        "options": [{ "key": "WHITE", "label": "White" }, { "key": "BLACK", "label": "Black" }] }
    ]
  }
}
```

### Built-in fields

The list of built-in fields, with their default labels and types, is `BUILT_IN_FIELDS` in `src/platform/config/fields.js`; `GET /api/platform/meta` serves it as `builtInFields`. Each entry in `builtIn` takes these settings, all optional:

| Setting | Default | Meaning |
|---|---|---|
| `label` | The field's default label | Shown in forms, views and list headers |
| `helpText` | `""` | Shown under the input |
| `active` | `true` | Off: the field disappears from forms, views and lists, and the API ignores values for it. Records keep what they have |
| `required` | Varies, e.g. `true` for a vehicle's year | Needed when a record is created, and can't be cleared afterwards |
| `showInList` | Matches the lists before fields were configurable | Shown in the record type's list |

A field left out of `builtIn` gets its defaults. So "removing" a built-in field means turning it off with `active: false`.

**Core fields** are ones the rules depend on, such as a vehicle's plate and daily rate, a renter's name, phone and documents, a rental's vehicle, renter and dates, and a payment's or cost's amount. They can be renamed and given help text, but `active`, `required` and `showInList` must stay `true`.

What happens when some fields are off:

- A vehicle without a year is fine; transmission and fuel default to automatic and petrol; the deposit defaults to `rules.defaultDepositAmount`.
- With the renter type off, every renter is a resident.
- With a booking's rate or deposit off, the booking takes the vehicle's. The rental still shows both, since they're part of what's owed.
- With a cost's date off, costs are dated the day they're logged.
- The second-currency rate is only used when `locale.secondaryCurrency` is set.

A booking's advance follows the payment fields: a required transaction reference is also required for the advance.

In the tenant app, built-in fields keep their place in each form. Custom fields follow them, in config order.

### Custom fields

Every custom field has these settings:

| Setting | Default | Meaning |
|---|---|---|
| `key` | | camelCase letters and digits, e.g. `insuranceExpiry`. Records store values in their `customFields` object under it. It can't be a built-in field's key, and the profit and margin names (`profit`, `revenue`, …) are reserved |
| `label` | | Shown in forms, views and list headers |
| `type` | | `text`, `longText`, `number`, `date`, `boolean` (yes/no), `select` (a choice list) or `file` (an uploaded file) |
| `required` | `false` | Needed when a record is created, and can't be cleared afterwards. A required yes/no field must be ticked |
| `active` | `true` | Off: the field is hidden and the API ignores values for it; records keep what they have |
| `showInList` | `false` | Also a column in the section's list |
| `helpText` | `""` | Shown under the input |

Some types have settings of their own, and settings of another type are rejected:

| Type | Settings | Values stored |
|---|---|---|
| `text`, `longText` | `maxLength` (defaults: 200, 2,000) | Strings |
| `number` | `min`, `max` (default `null`, no limit) | Numbers |
| `date` | | `YYYY-MM-DD` strings |
| `boolean` | | `true` or `false` |
| `select` | `options`: list items (`{ key, label, active }`, at least one) | The option key |
| `file` | `accept`: `images` (default; JPG, PNG, WebP or HEIC, stored as a JPEG at most 2000 px on a side) or `documents` (JPG, PNG, WebP or PDF, stored as uploaded) | One stored file, `{ publicId, resourceType, format, bytes, uploadedAt }`. Responses show it as a file with a link that expires after 10 minutes |

The rules:

- **At most 20 custom fields per record type**, with unique keys.
- **The backend validates values** against the active config (`src/tenant/fields.js`). It rejects keys that aren't fields of the record type, values of the wrong type, and inactive options.
- **Edits merge.** An edit changes only the fields it sends; `null` or `""` clears a field. So a field that became required later doesn't block edits to older records.
- **File fields.** Any record type can have them, e.g. an insurance card photo on vehicles or a payment slip on payments. The app signs an upload for the field (`POST /api/v1/uploads { kind: "customField", section, field }`), sends the file to Cloudinary, and puts Cloudinary's response in `customFields` under the field's key. The upload needs a permission that writes the record type, and the link needs its read permission (see [platform-architecture.md](platform-architecture.md#files)). Replacing or clearing a file deletes the old one, and so does deleting the vehicle or cost. Files count towards `limits.storageGb`.
- **Where they can be edited.** Vehicles and renters through their usual edits. Rentals through `PATCH /api/v1/rentals/:id`, which also edits the notes (permission `rentals:create`). Payments and costs only take values when they're recorded, like the rest of those entries. A booking's advance takes the payment fields under `advance.customFields`.

Records keep their values by key, so the same caution as list keys applies. Deactivate a field or an option instead of removing it, and add a new field rather than changing a field's type. The editor locks published keys, and the publish dialog warns about removed fields, type changes and removed options (`customFieldChanges`).

Configs published before fields were configurable have no `fields`. The backend adds the defaults when it reads them (`withConfigDefaults`), so readers can rely on the section being there.

## Documents

`documents.returnReceipt` sets up the **return receipt**: the PDF bill a completed rental downloads as, from the rental's details in the tenant app (`GET /api/v1/rentals/:id/return-receipt`). The rental service issues it to the renter. It confirms that the vehicle came back, and shows what the rental's details show: the renter and vehicle, the dates and odometer, the charges and what was paid, the payments, custom fields and notes, and both inspections with their photos.

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Off: the download button is hidden and the API responds 404 |
| `title` | `Rental invoice & return receipt` | The document's title |
| `issuerDetails` | `[]` | Up to 6 lines under the business name: address, registration or tax number |
| `returnStatement` | `This confirms that {renterName} returned the {vehicle} ({plateNumber}) on {returnDate}, and that rental {rentalCode} is complete.` | The confirmation near the top |
| `showInspections` | `true` | Both inspections: when, by whom, the odometer, the checked points and notes |
| `showInspectionPhotos` | `true` | Each inspection's photos. They make the file larger (one JPEG of up to 2000 px per point) |
| `showPayments` | `true` | The rental's payments, voided ones left out. Only for members with `payments:read`; the totals show either way |
| `showCustomFields` | `true` | The rental's custom fields and notes. File fields show as "Attached" |
| `showSignatures` | `true` | Signature lines for the renter and the business |
| `footer` | `Thank you for renting with {businessName}.` | Terms or a thank-you at the end; `""` for none |
| `googleReviewUrl` | `null` | The business's Google review page, a full `https://` link. When set, the receipt ends with `googleReviewText` and the link, clickable in the PDF |
| `googleReviewText` | `Enjoyed your rental? Please leave us a Google review.` | The request printed above the review link |
| `paperSize` | `A4` (the base template: `LETTER`) | `A4` or `LETTER` |

`returnStatement` and `footer` can use these placeholders, and no other `{names}`: `{businessName}`, `{renterName}`, `{vehicle}` (make and model), `{plateNumber}`, `{rentalCode}` and `{returnDate}`. `GET /api/platform/meta` lists them as `documentPlaceholders`.

The receipt also uses `branding` (name, tagline, logo, colour, support phone and email), `locale` (currency, dates, time zone, distance unit), the field labels in `fields`, and `lists.paymentMethods`. Notes on what it shows:

- **Only once returned.** The receipt is for `COMPLETED` rentals; before the return the API responds 409.
- **Settlement.** Total is the rental plus the deposit, less the deposit once it's refunded. The balance is what's still owed, "Paid in full", or a credit to the renter. A rental confirmed as paid in full says when and by whom.
- **Text.** The PDF uses the standard Helvetica font. Characters outside Western European scripts (Sinhala, Tamil, Cyrillic, CJK…) print as "?", and accents it lacks are dropped.
- **Logo.** A Cloudinary logo is fetched as a PNG. Other logos must be PNG or JPEG, or the receipt goes without one.

The config editor's **Documents** tab edits these settings and previews the receipt of a sample rental (`POST /api/platform/documents/return-receipt/preview`).

### Booking invoice

`documents.bookingInvoice` sets up the **booking invoice**: a PDF emailed to the renter when staff place a booking (`POST /api/v1/rentals`). It shows the booking, the full booking amount (rental plus deposit), any advance paid, and the amount still to be paid. It names the vehicle by make and model only, **never by plate**. It is off by default, and configs published before it existed read as off.

| Setting | Default | Meaning |
|---|---|---|
| `autoEmail` | `false` | On: email the invoice when staff place a booking |
| `title` | `Booking invoice` | The PDF's title |
| `issuerDetails` | `[]` | Up to 6 lines under the business name |
| `emailSubject` | `Your booking {bookingCode} with {businessName}` | The email's subject |
| `emailBody` | A short greeting with the dates and amounts | The email's plain-text message; the PDF is attached |
| `footer` | `Thank you for booking with {businessName}.` | Text at the end of the PDF; `""` for none |
| `paperSize` | `A4` | `A4` or `LETTER` |

`emailSubject`, `emailBody` and `footer` can use `{businessName}`, `{renterName}`, `{vehicle}`, `{bookingCode}`, `{startDate}`, `{endDate}`, `{totalAmount}` (the full booking amount) and `{amountDue}` (what's left to pay). There is no `{plateNumber}`, and the config is rejected if a text uses it.

- **Sending.** Mail goes through the tenant's own SMTP server, which a super admin sets on the tenant's page in the admin dashboard (`email.smtp` in `tenant_secrets`, see [platform-architecture.md](platform-architecture.md)).
- **When it's skipped.** No email is sent when `autoEmail` is off, SMTP isn't connected, or the renter has no email. Online portal bookings are never emailed.
- **Never fails a booking.** After the booking is saved, the API waits up to 8 seconds for the email and returns the outcome as `invoiceEmail` in the `POST /api/v1/rentals` response: `sent`, `skipped` (with the reason), `failed` (with the server's error), or `sending` if it's still going (it then finishes in the background). It is `null` when `autoEmail` is off. The tenant app shows it as a notification after booking.
- **Audit.** The tenant's audit log records `rental.invoice_emailed`, `rental.invoice_email_skipped` or `rental.invoice_email_failed`.

The **Documents** tab edits these settings and previews a sample booking's invoice (`POST /api/platform/documents/booking-invoice/preview`).

## What does not belong in config

- **Secrets.** API tokens and passwords, such as for the WhatsApp Cloud API or SMTP, go in `tenant_secrets` in the platform DB, encrypted. Config is visible to the tenant app and to every super admin.
- **Per-record data.** Vehicle rates and deposits live on the records; config only holds defaults such as `defaultDepositAmount`.
- **Permissions.** Roles live in the tenant DB and are managed by the tenant admin. See [rbac.md](rbac.md).

## Templates

New tenants start from a template plus overrides (name and limits from the create form):

| Template | Use for |
|---|---|
| `base` | Generic international setup: USD, UTC, generic ID and licence documents. WhatsApp digest and guest portal off |
| `sri-lanka` | LKR (USD secondary), Asia/Colombo, NIC / Sri Lanka DL / Passport / AA Ceylon IDP / DMT permit, tourist permit check on, all modules on |

To add a template:

1. Add a JSON file in `src/platform/config/templates/`.
2. Register it in `CONFIG_TEMPLATES` (`templates.js`).

The backend fails to start, and the tests fail, if a template doesn't validate. The admin dashboard picks new templates up from `GET /api/platform/meta` without a change.

## Changing the schema

- **Adding an optional field with a `.default()`** is backward compatible. Stored configs parse, and the default fills in.
- **Breaking changes** need three things:
  1. Bump `CONFIG_SCHEMA_VERSION`.
  2. Add a `migrateConfig(fromVersion)` step in `src/platform/config/`.
  3. Run the per-tenant migration (Phase 6), which publishes a migrated version for every tenant with the note "Schema migration vN".

After any schema change, run `npm test` in the backend, and update the matching types in the admin dashboard's `src/lib/contract.ts`.
