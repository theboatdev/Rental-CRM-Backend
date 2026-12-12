const { isObjectIdOrHexString } = require('mongoose');
const { z } = require('zod');
const { zodIssues } = require('./config/path');
const { invalid, notFound, PlatformError } = require('./errors');
const { secretsNotConfigured } = require('./secrets');

/**
 * A tenant's integrations, set by super admins from the admin dashboard.
 * Each is one TenantSecret, encrypted with the secret box (secrets.js), and
 * its credential never leaves the backend.
 * - WhatsApp Cloud API (/api/platform/tenants/:id/integrations/whatsapp):
 *   sends the digest from the tenant's own business number. Responses show
 *   the access token's last 4 characters.
 * - SMTP (/api/platform/tenants/:id/integrations/smtp): the tenant's own mail
 *   server, which emails the booking invoice (src/tenant/bookingInvoice.js).
 *   Responses never show the password.
 */

const SECRET_NAME = 'whatsapp.connection';
const SMTP_SECRET_NAME = 'email.smtp';

const emailAddress = z.string().trim().toLowerCase().max(254).pipe(z.email({ error: 'Enter a valid email address' }));

const SmtpInputSchema = z.strictObject({
  host: z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/, { error: 'A host name such as smtp.gmail.com' }),
  port: z.number().int().min(1).max(65535).default(587),
  /** true = TLS from the start (port 465); false = STARTTLS (port 587). */
  secure: z.boolean().default(false),
  username: z.string().trim().max(320).default(''),
  // Leave it out to keep the current password.
  password: z.string().max(1000).optional(),
  fromName: z.string().trim().min(1).max(120),
  fromEmail: emailAddress,
  replyTo: emailAddress.nullable().default(null)
});

const SmtpTestSchema = z.strictObject({ to: emailAddress });

const ConnectionInputSchema = z.strictObject({
  phoneNumberId: z.string().trim().regex(/^\d{5,25}$/, { error: "The phone number ID from WhatsApp Manager: digits only, not the phone number" }),
  // Leave it out to keep the current token.
  accessToken: z.string().trim().min(20).max(2000).optional(),
  // An approved template for messages outside WhatsApp's 24-hour window; without one the digest goes as plain text.
  templateName: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, { error: 'Lowercase letters, digits and underscores, as in WhatsApp Manager' }).nullable().default(null),
  templateLanguage: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, { error: 'A language code such as en or en_US' }).default('en')
});

const actorOf = (actor) => ({ id: actor.id, name: actor.name });

function createIntegrations({ platformDb, secretBox }) {
  const { Tenant, TenantSecret, AuditLog } = platformDb.models;

  async function requireTenant(tenantId) {
    const tenant = isObjectIdOrHexString(tenantId) ? await Tenant.findById(tenantId).lean() : null;
    if (!tenant) throw notFound('Tenant not found');
    return tenant;
  }

  const binding = (tenantId, name = SECRET_NAME) => ({ tenantId: String(tenantId), name });

  /** The stored connection, decrypted, or null. A record that no longer decrypts (another key) counts as none. */
  async function read(tenantId, name = SECRET_NAME) {
    const stored = await TenantSecret.findOne({ tenantId, name }).lean();
    if (!stored || !secretBox.configured) return null;
    try {
      return { stored, connection: JSON.parse(secretBox.decrypt(stored, binding(tenantId, name))) };
    } catch (error) {
      console.error(`[integrations] The ${name} secret of tenant ${tenantId} doesn't decrypt: ${error.message}`);
      return null;
    }
  }

  async function write(tenant, name, connection, actor) {
    const encrypted = secretBox.encrypt(JSON.stringify(connection), binding(tenant._id, name));
    await TenantSecret.updateOne({ tenantId: tenant._id, name }, { $set: { ...encrypted, updatedBy: actorOf(actor) } }, { upsert: true });
  }

  function presentSmtp(found) {
    const base = { available: secretBox.configured };
    if (!found) return { ...base, connected: false };
    const { stored, connection } = found;
    return {
      ...base,
      connected: true,
      host: connection.host,
      port: connection.port,
      secure: connection.secure,
      username: connection.username,
      hasPassword: Boolean(connection.password),
      fromName: connection.fromName,
      fromEmail: connection.fromEmail,
      replyTo: connection.replyTo,
      updatedAt: stored.updatedAt ? new Date(stored.updatedAt).toISOString() : null,
      updatedBy: stored.updatedBy ? actorOf(stored.updatedBy) : null
    };
  }

  function present(found) {
    const base = { available: secretBox.configured };
    if (!found) return { ...base, connected: false };
    const { stored, connection } = found;
    return {
      ...base,
      connected: true,
      phoneNumberId: connection.phoneNumberId,
      templateName: connection.templateName,
      templateLanguage: connection.templateLanguage,
      mode: connection.templateName ? 'template' : 'text',
      tokenEnding: connection.accessToken.slice(-4),
      updatedAt: stored.updatedAt ? new Date(stored.updatedAt).toISOString() : null,
      updatedBy: stored.updatedBy ? actorOf(stored.updatedBy) : null
    };
  }

  const record = (tenant, actor, action, summary) => AuditLog.create({ at: new Date(), actor: actorOf(actor), action, tenantId: tenant._id, tenantName: tenant.name, summary });

  return {
    async getWhatsApp(tenantId) {
      const tenant = await requireTenant(tenantId);
      return present(await read(tenant._id));
    },

    async setWhatsApp(tenantId, input, actor) {
      const tenant = await requireTenant(tenantId);
      if (!secretBox.configured) throw secretsNotConfigured();
      const parsed = ConnectionInputSchema.safeParse(input ?? {});
      if (!parsed.success) throw invalid('Check the highlighted fields', zodIssues(parsed.error));
      const current = await read(tenant._id);
      const accessToken = parsed.data.accessToken ?? current?.connection.accessToken;
      if (!accessToken) throw invalid('Enter the access token', [{ path: 'accessToken', message: 'Required' }]);

      const connection = { ...parsed.data, accessToken };
      await write(tenant, SECRET_NAME, connection, actor);
      const how = connection.templateName ? `template ${connection.templateName} (${connection.templateLanguage})` : 'plain text';
      await record(tenant, actor, 'integration.whatsapp_updated', `${current ? 'Updated' : 'Connected'} WhatsApp: phone number ID ${connection.phoneNumberId}, digests as ${how}`);
      return present(await read(tenant._id));
    },

    async removeWhatsApp(tenantId, actor) {
      const tenant = await requireTenant(tenantId);
      const { deletedCount } = await TenantSecret.deleteOne({ tenantId: tenant._id, name: SECRET_NAME });
      if (deletedCount) await record(tenant, actor, 'integration.whatsapp_removed', 'Disconnected WhatsApp');
      return present(null);
    },

    /** The decrypted connection, for sending, or null. */
    async connectionFor(tenantId) {
      return (await read(tenantId))?.connection ?? null;
    },

    async getSmtp(tenantId) {
      const tenant = await requireTenant(tenantId);
      return presentSmtp(await read(tenant._id, SMTP_SECRET_NAME));
    },

    async setSmtp(tenantId, input, actor) {
      const tenant = await requireTenant(tenantId);
      if (!secretBox.configured) throw secretsNotConfigured();
      const parsed = SmtpInputSchema.safeParse(input ?? {});
      if (!parsed.success) throw invalid('Check the highlighted fields', zodIssues(parsed.error));
      const current = await read(tenant._id, SMTP_SECRET_NAME);
      const password = parsed.data.password ?? current?.connection.password ?? '';
      if (parsed.data.username && !password) throw invalid('Enter the password', [{ path: 'password', message: 'Required with a username' }]);

      const connection = { ...parsed.data, password };
      await write(tenant, SMTP_SECRET_NAME, connection, actor);
      await record(tenant, actor, 'integration.smtp_updated', `${current ? 'Updated' : 'Connected'} SMTP: ${connection.host}:${connection.port}, from ${connection.fromEmail}`);
      return presentSmtp(await read(tenant._id, SMTP_SECRET_NAME));
    },

    async removeSmtp(tenantId, actor) {
      const tenant = await requireTenant(tenantId);
      const { deletedCount } = await TenantSecret.deleteOne({ tenantId: tenant._id, name: SMTP_SECRET_NAME });
      if (deletedCount) await record(tenant, actor, 'integration.smtp_removed', 'Disconnected SMTP');
      return presentSmtp(null);
    },

    /** Checks the saved SMTP connection and sends a test email to `input.to`. */
    async testSmtp(tenantId, input, mailer) {
      const tenant = await requireTenant(tenantId);
      const parsed = SmtpTestSchema.safeParse(input ?? {});
      if (!parsed.success) throw invalid('Check the highlighted fields', zodIssues(parsed.error));
      const found = await read(tenant._id, SMTP_SECRET_NAME);
      if (!found) throw invalid('Save the SMTP connection first');
      try {
        await mailer.verify(found.connection);
        await mailer.send(found.connection, {
          to: parsed.data.to,
          subject: `Test email from ${tenant.name}`,
          text: `This is a test email from ${tenant.name}'s Rental CRM workspace. The SMTP connection works.`
        });
      } catch (error) {
        throw new PlatformError(`The SMTP server refused the test email: ${error.message}`, { status: 502, code: 'smtp_failed' });
      }
      return { sent: true, to: parsed.data.to };
    },

    /** The decrypted SMTP connection, for sending, or null. */
    async smtpFor(tenantId) {
      return (await read(tenantId, SMTP_SECRET_NAME))?.connection ?? null;
    }
  };
}

module.exports = { createIntegrations };
