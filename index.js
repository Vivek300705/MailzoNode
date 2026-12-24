import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT_MS = 60_000;

export class MailzoError extends Error {
  constructor(message, { status, name, details, retryAfter, cause } = {}) {
    super(message, { cause });
    this.name = "MailzoError";
    this.status = status; // undefined when there was no answer
    this.code = name; // Mailzo's error name, such as "suppression_rejected"
    this.details = details; // the whole answer
    this.retryAfter = retryAfter; // seconds
  }
}

// Files can be given as bytes. JSON would otherwise turn a Buffer into a list of numbers.
const withFiles = (email) =>
  email.attachments
    ? {
        ...email,
        attachments: email.attachments.map((file) =>
          file.content instanceof Uint8Array ? { ...file, content: Buffer.from(file.content).toString("base64") } : file,
        ),
      }
    : email;

export class Mailzo {
  #key;
  #options;

  constructor(apiKey, options = {}) {
    if (!apiKey) throw new TypeError("Mailzo needs an API key (ez_live_…).");
    this.#key = apiKey;
    this.#options = { baseUrl: "https://mailzo.co.in/v1", timeout: 30_000, maxRetries: 3, ...options };
  }

  /** Every try carries the same key, so a retry cannot send twice. Pass your own to be safe across restarts too. */
  send(email, { idempotencyKey = randomUUID() } = {}) {
    return this.#request("POST", "/emails", { body: withFiles(email), idempotencyKey });
  }

  /** 1 to 100 emails. Resolves with one result per email, in order. Read each status: one bad email does not stop the rest. */
  async sendBatch(emails) {
    const items = emails.map((email) => ({ idempotency_key: randomUUID(), ...withFiles(email) }));
    let results;
    let waiting = items.map((_, index) => index);
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await this.#request("POST", "/emails/batch", { body: waiting.map((index) => items[index]) });
        results ??= [];
        for (const result of data) results[waiting[result.index]] = { ...result, index: waiting[result.index] };
      } catch (error) {
        // Once some emails are accepted, their ids matter more than this error.
        if (!results) throw error;
        return results;
      }
      waiting = results.filter(({ status }) => status >= 500).map(({ index }) => index);
      if (!waiting.length || attempt >= this.#options.maxRetries) return results;
      await sleep(this.#backoff(attempt));
    }
  }

  get(id) {
    return this.#request("GET", `/emails/${encodeURIComponent(id)}`);
  }

  /** Cancels an email made with scheduled_at that has not started sending. */
  cancel(id) {
    return this.#request("DELETE", `/emails/${encodeURIComponent(id)}`);
  }

  /** Every email, newest first: for await (const email of mailzo.list({ status: "bounced" })) … */
  async *list({ status, limit = 100 } = {}) {
    let cursor;
    do {
      const given = Object.entries({ status, limit, cursor }).filter(([, value]) => value != null);
      const page = await this.#request("GET", `/emails?${new URLSearchParams(given)}`);
      yield* page.data;
      cursor = page.has_more ? page.next_cursor : undefined;
    } while (cursor);
  }

  #backoff(attempt) {
    return Math.min(30_000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
  }

  async #request(method, path, { body, idempotencyKey } = {}) {
    const json = body && JSON.stringify(body);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(method, path, json, idempotencyKey);
      } catch (error) {
        // A cancel that got through but lost its answer would come back as "not_cancellable" if repeated.
        const unclear = method !== "DELETE" && (!error.status || error.status >= 500);
        const wait = Math.max(this.#backoff(attempt), (error.retryAfter ?? 0) * 1000);
        const retryable = unclear || (error.status === 429 && error.code !== "quota_exceeded");
        if (!retryable || attempt >= this.#options.maxRetries || wait > MAX_WAIT_MS) throw error;
        await sleep(wait);
      }
    }
  }

  async #once(method, path, body, idempotencyKey) {
    let response, text;
    try {
      response = await fetch(this.#options.baseUrl + path, {
        method,
        body,
        headers: {
          authorization: `Bearer ${this.#key}`,
          ...(body && { "content-type": "application/json" }),
          ...(idempotencyKey && { "idempotency-key": idempotencyKey }),
        },
        signal: AbortSignal.timeout(this.#options.timeout),
      });
      text = await response.text();
    } catch (cause) {
      throw new MailzoError(`No answer from Mailzo: ${cause.message}`, { cause });
    }
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      // A proxy can answer with something other than JSON; the status still counts.
    }
    if (response.ok && answer) return answer;
    throw new MailzoError(answer?.message ?? `Mailzo answered ${response.status} without JSON`, {
      status: response.status,
      name: answer?.name,
      details: answer,
      retryAfter: Number(response.headers.get("retry-after")) || undefined,
    });
  }
}

/**
 * Checks a webhook and returns its event. Throws when it is not from Mailzo or is over 5 minutes old.
 * rawBody must be the body exactly as received, before any JSON parsing.
 */
export function verifyWebhook(rawBody, signatureHeader, secret) {
  const parts = Object.fromEntries((signatureHeader ?? "").split(",").map((part) => part.trim().split("=")));
  const expected = createHmac("sha256", secret).update(`${parts.t}.`).update(rawBody).digest("hex");
  const given = Buffer.from(parts.v1 ?? "");
  const genuine = given.length === expected.length && timingSafeEqual(given, Buffer.from(expected));
  if (!genuine || !(Math.abs(Date.now() / 1000 - parts.t) <= 300)) {
    throw new MailzoError("Not a valid Mailzo webhook", { name: "invalid_signature" });
  }
  return JSON.parse(Buffer.from(rawBody).toString());
}
