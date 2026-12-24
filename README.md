# Mailzo for Node (unofficial sample)

Send email with [Mailzo](https://mailzo.co.in) from Node. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with Mailzo.

One file, no dependencies, TypeScript types included. Node 18 or later.

```
npm install github:Vivek300705/MailzoNode
```

```js
import { readFile } from "node:fs/promises";
import { Mailzo } from "mailzo-node";

const mailzo = new Mailzo(process.env.MAILZO_API_KEY);

const { id } = await mailzo.send(
  {
    from: "Acme Billing <billing@your-verified-domain.com>",
    to: "customer@example.com",
    subject: "Your receipt",
    html: "<p>Thanks for your order!</p>",
    attachments: [{ filename: "receipt.pdf", content: await readFile("receipt.pdf") }],
  },
  { idempotencyKey: "order-1042-receipt" },
);
```

Fields have the same names as in the HTTP API. Files can be bytes or base64, and `scheduled_at` can be a `Date`.

## What it handles for you

- **No double sends.** No answer, 5xx and rate limits are retried up to 3 times, always with the same `Idempotency-Key`. One is made for you; pass your own to stay safe across a restart too.
- **The two kinds of 429.** `rate_limit_exceeded` waits for `Retry-After`. `quota_exceeded` is thrown at once, because waiting does not help.
- **Batches.** `sendBatch(emails)` takes 1 to 100 emails and returns one result per email, in order. Emails the queue could not take (503) are sent again; bad ones come back with their error.
- **Cancelling.** `cancel(id)` is not repeated after an unclear failure, since the second answer would be a misleading `not_cancellable`. Use `get(id)` to see what happened.

```js
for await (const email of mailzo.list({ status: "bounced" })) console.log(email.to, email.subject);
```

A refusal throws a `MailzoError` with `status`, `code` (such as `suppression_rejected`), `details` and `retryAfter`.

## Webhooks

```js
import { verifyWebhook } from "mailzo-node";

app.post("/webhooks/mailzo", express.raw({ type: "application/json" }), (req, res) => {
  const event = verifyWebhook(req.body, req.headers["mailzo-signature"], process.env.MAILZO_WEBHOOK_SECRET);
  if (event.type === "email.bounced") console.log(event.data.recipient);
  res.sendStatus(200);
});
```

It throws when the signature is wrong or over 5 minutes old. Events can arrive twice, so skip an `event.id` you have seen.

## Tests

`npm test` runs against a local stand-in for Mailzo, so it needs no key. It has not been run against a real account yet.
