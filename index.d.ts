export type EmailStatus =
  | "queued" | "processing" | "sent" | "delivered" | "delivery_delayed"
  | "bounced" | "complained" | "failed" | "cancelled";

export interface Attachment {
  filename: string;
  /** The file's bytes, or a base64 string. */
  content: Uint8Array | string;
  content_type?: string;
}

interface Common {
  /** An address, or "Name <address>", on one of your verified domains. */
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  reply_to?: string | string[];
  headers?: Record<string, string>;
  attachments?: Attachment[];
  scheduled_at?: Date | string;
}

/** A template, or a subject with html, text or both. */
export type Email = Common &
  (
    | { template: { id: string; variables?: Record<string, unknown> }; subject?: never; html?: never; text?: never }
    | ({ subject: string; template?: never } & ({ html: string; text?: string } | { text: string; html?: string }))
  );

export interface SentEmail {
  id: string;
  from: string;
  to: string[];
  createdAt: string;
}

export interface ListedEmail {
  id: string;
  from: string;
  to: string[];
  subject: string;
  status: EmailStatus;
  created_at: string;
}

export interface StoredEmail extends ListedEmail {
  html: string | null;
  text: string | null;
}

export interface BatchResult {
  index: number;
  /** 200 when accepted. */
  status: number;
  id?: string;
  error?: { name: string; message: string };
}

export interface WebhookEvent {
  /** The same on every delivery of one event, so use it to skip repeats. */
  id: string;
  type: "email.sent" | "email.delivered" | "email.delivery_delayed" | "email.bounced" | "email.complained";
  created_at: string;
  data: { email_id: string; recipient: string; bounceType?: string; bounceSubType?: string };
}

export class MailzoError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  /** Mailzo's error name, such as "suppression_rejected". */
  code?: string;
  /** The whole answer, for example with `errors` or `missing`. */
  details?: any;
  /** Seconds. */
  retryAfter?: number;
}

export class Mailzo {
  constructor(apiKey: string, options?: { baseUrl?: string; timeout?: number; maxRetries?: number });
  send(email: Email, options?: { idempotencyKey?: string }): Promise<SentEmail>;
  sendBatch(emails: (Email & { idempotency_key?: string })[]): Promise<BatchResult[]>;
  get(id: string): Promise<StoredEmail>;
  cancel(id: string): Promise<{ id: string; status: "cancelled" }>;
  list(filter?: { status?: EmailStatus; limit?: number }): AsyncGenerator<ListedEmail, void, undefined>;
}

export function verifyWebhook(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
): WebhookEvent;
