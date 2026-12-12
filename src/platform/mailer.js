const nodemailer = require('nodemailer');

/**
 * Sends email through a tenant's own SMTP server (the `email.smtp`
 * integration, src/platform/integrations.js). `transportFactory` is
 * nodemailer's createTransport; tests pass a fake.
 *
 * smtp = { host, port, secure, username, password, fromName, fromEmail, replyTo }
 */

/** Gives up on an unresponsive SMTP server after this long, so a send can't hang. */
const TIMEOUT_MS = 20_000;

const transportOptions = (smtp) => ({
  host: smtp.host,
  port: smtp.port,
  secure: smtp.secure,
  auth: smtp.username ? { user: smtp.username, pass: smtp.password } : undefined,
  connectionTimeout: TIMEOUT_MS,
  greetingTimeout: TIMEOUT_MS,
  socketTimeout: TIMEOUT_MS
});

function createMailer({ transportFactory = nodemailer.createTransport } = {}) {
  return {
    /** Sends one message. Resolves with the server's message id, or throws. */
    async send(smtp, { to, subject, text, attachments = [] }) {
      const transport = transportFactory(transportOptions(smtp));
      try {
        const info = await transport.sendMail({
          from: { name: smtp.fromName, address: smtp.fromEmail },
          ...(smtp.replyTo ? { replyTo: smtp.replyTo } : {}),
          to,
          subject,
          text,
          attachments
        });
        return { messageId: info?.messageId ?? null };
      } finally {
        transport.close?.();
      }
    },

    /** Checks the server accepts the connection and the login. */
    async verify(smtp) {
      const transport = transportFactory(transportOptions(smtp));
      try {
        await transport.verify();
      } finally {
        transport.close?.();
      }
    }
  };
}

module.exports = { createMailer };
