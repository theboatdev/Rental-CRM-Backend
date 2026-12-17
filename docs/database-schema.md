# Database schema

One `platform` database plus one `tenant_<tenantId>` database per tenant, on the same MongoDB cluster. Why, and how requests reach them, is in [platform-architecture.md](platform-architecture.md#data).

The schemas are in `src/models/`. Every model file exports a schema, never a model:

- `connectPlatformDb` (`src/db/platform.js`) registers the platform models on the platform connection.
- `getTenantDb` (`src/db/tenantDb.js`) registers the tenant models on each tenant's connection.

Nothing is registered on mongoose's global connection.

Conventions:

- **Actors.** `{ id, name }`: the Clerk user id and their name at the time. It's stored on the record, so history keeps the name after a member is removed.
- **Money** is in the tenant's `locale.currency`; distances are in `locale.distanceUnit`.
- **Fixed vocabularies** are uppercase keys (`AVAILABLE`), listed in `src/models/tenant/enums.js`. The tenant app shows them with its own labels.
- **Per-tenant vocabularies** (document types, payment methods, cost categories) store the config **list key** (`BANK_TRANSFER`), never the label. See [tenant-config.md](tenant-config.md#list-keys).
- **Indexes** are never built implicitly. Tenant DBs get theirs from `initTenantDb` at provisioning (or `npm run seed` locally), the platform DB at server startup.

## Platform database

| Collection (model) | Fields | Indexes |
|---|---|---|
| `tenants` (`Tenant`) | `name`, `slug`, `status` (`provisioning` · `active` · `suspended` · `archived`), `template`, `adminEmail`, `adminName`, `clerkOrgId`, `dbName` (set from the id), `activeConfigVersion`, `currency`, `limits { maxVehicles, maxUsers, storageGb }`, `usage { vehicles, members, storageGb }` (`storageGb` adds up the tenant's file `bytes`), `createdBy` | `slug` unique; `clerkOrgId` unique when set |
| `tenant_configs` (`TenantConfig`) | `tenantId`, `version`, `config` (validated before insert), `note`, `createdBy`, `createdAt`. Immutable | `{ tenantId, version }` unique |
| `provisioning_jobs` (`ProvisioningJob`) | `tenantId`, `status` (`running` · `succeeded` · `failed`), `steps [{ key, label, status, error, attempts, finishedAt }]`, `startedAt`, `finishedAt`, `heartbeatAt` (refreshed at every step; a stale one means the run was cut off) | `tenantId` unique; `status` |
| `tenant_secrets` (`TenantSecret`) | `tenantId`, `name` (`whatsapp.connection`: the phone number ID, access token and template), `ciphertext`, `iv`, `authTag` (AES-256-GCM under `TENANT_SECRETS_KEY`, bound to the tenant and name), `keyVersion`, `updatedBy` | `{ tenantId, name }` unique |
| `digest_runs` (`DigestRun`) | `tenantId`, `trigger` (`schedule` · `manual`), `slot` (the scheduled minute), `status` (`sending` · `sent` · `partial` · `failed`), `mode` (`text` · `template`), `includesFinancials`, `results [{ to, ok, messageId, error }]`, `error`, `by` (manual runs), `startedAt`, `finishedAt` | `{ tenantId, slot }` unique for `schedule` runs (one backend instance claims each slot); `{ tenantId, startedAt }` |
| `platform_audit_logs` (`AuditLog`) | `at`, `actor`, `action`, `tenantId`, `tenantName`, `summary` | `at`; `{ tenantId, at }` |

## Tenant database

| Collection (model) | Fields | Indexes |
|---|---|---|
| `members` (`Member`) | `clerkUserId`, `email`, `name`, `roleKey`, `status` (`active` · `removed`), `removedAt`, `membershipSyncedAt` and `profileSyncedAt` (time of the last Clerk webhook event applied). No password: Clerk owns sign-in | `clerkUserId` unique; `{ roleKey, status }` |
| `roles` (`Role`) | `key`, `name`, `description`, `permissions [string]`, `system` | `key` unique |
| `vehicles` (`Vehicle`) | `plateNumber`, `make`, `model`, `year` (absent when the config turns it off), `transmission` (`AUTOMATIC` · `MANUAL`), `fuelType` (`PETROL` · `DIESEL` · `HYBRID` · `ELECTRIC`), `dailyRate`, `secondaryDailyRate`, `depositAmount`, `mileage`, `status` (`AVAILABLE` · `RENTED` · `MAINTENANCE`), `ownership` (`OWNED` · `THIRD_PARTY`), `supplierId`, `supplierCost` (third-party only: `{ basis: DAILY · MONTHLY · FIXED, amount, startDate, endDate }`, what the tenant pays the supplier; dates are the MONTHLY lease period), `thumbnail` (the photo's public URL), `photo`, `notes`, `customFields` | `plateNumber` unique; `status` |
| `renters` (`Renter`) | `profileId` (e.g. `SR-0146`), `fullName`, `phone`, `email`, `residentType` (`local` · `tourist`), `country`, `address`, `emergencyContact { name, phone, relation }`, `documents [{ type (list key), number, file, verified, verifiedBy, verifiedAt, uploadedAt }]`, `source` (`COUNTER` · `ONLINE`), `notes`, `customFields` | `profileId` unique; `phone` |
| `rentals` (`Rental`) | `code` (`RNT-…`, or `BK-…` while reserved), `bookingCode` (the `BK-…` code after check-in), `renter`, `vehicle`, `status` (`RESERVED` · `ACTIVE` · `COMPLETED` · `CANCELLED`), `source`, `startDate`, `endDate`, `actualReturnDate`, `totalDays` (the booked days), `dailyRate`, `totalAmount` (booked chargeable days × `dailyRate`, plus the extra periods' charges), `extraPeriods` (`[{ kind: EXTENSION · LATE_RETURN, from, to, days, dailyRate, extraCharge, lateFee, at, by }]`: days added by extending an active rental or returning it late, each at its own rate; a late return may carry a one-off `lateFee`, and has 0 days when only the fee is charged), `depositAmount`, `supplierRentalCost` (third-party vehicles: payable to the supplier for this booking), `supplierRentalCostManual` (false = worked out from the vehicle's `supplierCost`; true or absent = typed by staff), `paidAmount`, `depositRefunded`, `fullPayment` (`{ at, by }`: staff confirmed the renter paid the full amount, usually at pickup), `startMileage`, `endMileage`, `pickupInspection` and `dropInspection` (`{ at, by, odometer, photos [{ point, file }], notes }`: the checked points, each with its photo when one was taken), `cancelledAt`, `createdBy`, `notes`, `customFields` | `code` unique; `{ vehicle, status, startDate }`; `{ renter, startDate }` |
| `payments` (`Payment`) | `receiptNumber` (`RCPT-…` or `ADV-…`), `rental`, `renter`, `type` (`ADVANCE` · `RENTAL` · `DEPOSIT` · `DAMAGE` · `LATE_FEE` · `REFUND`), `method` (list key), `amount`, `transactionReference`, `paidAt`, `receivedBy`, `voidedAt`, `voidedBy`, `voidReason`, `notes`, `customFields` | `receiptNumber` unique; `rental`; `paidAt` |
| `supplier_payments` (`SupplierPayment`) | `paymentNumber` (`SPAY-…`, prefix `rules.codePrefixes.supplierPayment`), `supplier`, `amount` (a lump sum against what the supplier is owed), `method` (list key), `transactionReference`, `paidAt` (the day paid), `notes`, `recordedBy`, `voidedAt`, `voidedBy`, `voidReason`. Voided, never deleted. What a supplier is owed (completed bookings' `supplierRentalCost` plus MONTHLY leases accrued to today) is worked out live in src/tenant/supplierPayments.js | `paymentNumber` unique; `{ supplier, paidAt }` |
| `costs` (`VehicleCost`) | `vehicle`, `category` (list key), `title`, `amount`, `incurredAt`, `serviceCenter`, `invoiceNumber`, `billFile`, `odometer`, `createdBy`, `notes`, `customFields` | `{ vehicle, incurredAt }`; `incurredAt` |
| `fuel_logs` (`FuelLog`) | `vehicle`, `filledAt`, `liters`, `pricePerLiter`, `totalCost`, `station`, `odometer`, `createdBy`, `notes` | `{ vehicle, filledAt }` |
| `counters` (`Counter`) | `_id` (sequence key, e.g. `rental:2026`), `seq`. `Counter.next(key, { session })` takes the next number atomically | — |
| `audit_logs` (`AuditLog`) | `at`, `actor`, `action`, `entityType`, `entityId`, `summary` | `at`; `{ entityType, entityId, at }` |

Notes:

- **Derived values aren't stored.** Overdue is an `ACTIVE` rental past its `endDate`. Payment status compares `paidAmount` with `totalAmount + depositAmount`. A vehicle's current renter is its `ACTIVE` rental.
- **`paidAmount`** is kept in step with `payments` inside the transaction that records or voids a payment.
- **Ledger entries are voided, never deleted** (`payments:void`).
- **`file`, `billFile` and `photo`** (`src/models/tenant/file.js`) are `{ publicId, resourceType, format, bytes, uploadedAt }`: a Cloudinary asset under `tenants/<tenantId>/<documents|inspections|bills|vehicles>/`. `file` custom fields keep the same shape in `customFields.<key>`, under `tenants/<tenantId>/fields/<section>/<key>/`. Responses turn them into links that expire after 10 minutes, except a vehicle's `photo`, which is public: its link is the vehicle's `thumbnail`. See [platform-architecture.md](platform-architecture.md#files).
- **Online records.** Renters and rentals from the guest portal have `source: 'ONLINE'`, and `createdBy` is `{ id: 'guest-portal', name: 'Guest portal' }`.

## Changes from the single-tenant design

The original demo backend had one database with a `User` model and title-case enums. Phase 1 changed that:

- `User` (with `passwordHash` and `ADMIN`/`STAFF`) → `Member` plus `Role`. Clerk owns credentials; permissions come from roles ([rbac.md](rbac.md)).
- Enums → uppercase keys: `'Available'` → `AVAILABLE`, `'In Service / Maintenance'` → `MAINTENANCE`. Vehicles no longer have a `Reserved` status, since reservations are rentals. Rentals no longer store `Overdue` or `paymentStatus`.
- Hardcoded document types, payment methods and cost categories (`src/constants/`) → config list keys.
- `isTourist` → `residentType`. `fileUrl` / `billFileUrl` → storage keys, which Phase 5 made `file` / `billFile`. `receivedBy` is an actor rather than a `User` reference.
- New: `FuelLog`, `Counter`, `AuditLog`.
