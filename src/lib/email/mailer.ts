import nodemailer from 'nodemailer';
import fs from 'fs/promises';
import path from 'path';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';

const log = createLogger('email');

type HandlebarsInstance = typeof import('handlebars');

let handlebarsPromise: Promise<HandlebarsInstance> | null = null;

async function getHandlebars(): Promise<HandlebarsInstance> {
  if (!handlebarsPromise) {
    // With the extension: Node's ESM resolver (the server runs as `node --import tsx`)
    // reads the bare path as the `dist/cjs/handlebars/` directory and refuses it.
    handlebarsPromise = import('handlebars/dist/cjs/handlebars.js').then((module) => module.default);
  }

  return handlebarsPromise;
}

export interface EmailTemplate {
  subject: string;
  html: string;
}

/** Optional parts of a message beside the template's HTML. */
export interface EmailSendOptions {
  /** A plain-text alternative of the HTML. */
  text?: string;
  /** Extra headers (e.g. List-Unsubscribe). Values must not carry line breaks. */
  headers?: Record<string, string>;
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/** Headers whose name is a plain token and whose value has no line break (no header injection). */
function safeHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HEADER_NAME.test(name) && typeof value === 'string' && !/[\r\n]/.test(value)) out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

class EmailService {
  private transporter: nodemailer.Transporter | null = null;

  private async getTransporter() {
    if (this.transporter) {
      return this.transporter;
    }

    const cfg = getConfig();
    const smtpConfig = {
      host: cfg.smtp.host,
      port: cfg.smtp.port,
      secure: cfg.smtp.secure,
      auth: {
        user: cfg.smtp.user,
        pass: cfg.smtp.pass,
      },
    };

    if (!smtpConfig.auth.user || !smtpConfig.auth.pass) {
      log.warn('SMTP credentials not configured. Emails will not be sent.');
      return null;
    }

    if (!cfg.smtp.from) {
      log.warn('SMTP sender not configured. Emails will not be sent.');
      return null;
    }

    this.transporter = nodemailer.createTransport(smtpConfig);
    return this.transporter;
  }

  async loadTemplate(
    templateName: string,
    data: Record<string, unknown>,
  ): Promise<EmailTemplate> {
    const templatePath = path.join(
      process.cwd(),
      'mail-templates',
      `${templateName}.html`,
    );

    try {
      const templateContent = await fs.readFile(templatePath, 'utf-8');
      const handlebars = await getHandlebars();
      // noEscape: false (default) keeps {{var}} HTML-escaped, mitigating XSS
      // when user-controlled data flows into the template. Templates with
      // {{{var}}} (triple-brace) must not be used with untrusted data.
      const compileOpts = { noEscape: false } as const;
      // runtimeOpts disables prototype property/method lookup on the data
      // object, preventing prototype-pollution-style template tricks.
      const runtimeOpts = {
        allowProtoPropertiesByDefault: false,
        allowProtoMethodsByDefault: false,
      } as const;
      const template = handlebars.compile(templateContent, compileOpts);
      const html = template(
        { currentYear: new Date().getFullYear(), ...data },
        runtimeOpts,
      );

      // Extract subject from template (first line should be: <!-- subject: Your Subject -->)
      const subjectMatch = templateContent.match(
        /<!--\s*subject:\s*(.+?)\s*-->/i,
      );
      const rawSubject = subjectMatch
        ? subjectMatch[1]
        : 'Notification from Cognipeer';
      const subject = handlebars
        .compile(rawSubject, compileOpts)(data, runtimeOpts);

      return { subject, html };
    } catch (error) {
      log.error(`Failed to load email template ${templateName}`, { error });
      throw new Error(`Email template ${templateName} not found`);
    }
  }

  async send(
    to: string,
    templateName: string,
    data: Record<string, unknown>,
    options: EmailSendOptions = {},
  ): Promise<boolean> {
    try {
      const transporter = await this.getTransporter();

      if (!transporter) {
        log.info(`Email simulation: would send ${templateName} to ${to}`);
        return false;
      }

      const { subject, html } = await this.loadTemplate(templateName, data);
      const cfg = getConfig();
      const headers = safeHeaders(options.headers);

      await transporter.sendMail({
        from: cfg.smtp.from,
        to,
        subject,
        html,
        ...(options.text ? { text: options.text } : {}),
        ...(headers ? { headers } : {}),
      });

      log.info(`Email sent to ${to}`, { template: templateName });
      return true;
    } catch (error) {
      log.error('Failed to send email', { error, to, template: templateName });
      return false;
    }
  }
}

const emailService = new EmailService();

export async function sendEmail(
  to: string,
  templateName: string,
  data: Record<string, unknown>,
  options?: EmailSendOptions,
): Promise<boolean> {
  return emailService.send(to, templateName, data, options);
}

/** Render a template without sending it (previews and tests). */
export async function renderEmailTemplate(
  templateName: string,
  data: Record<string, unknown>,
): Promise<EmailTemplate> {
  return emailService.loadTemplate(templateName, data);
}
