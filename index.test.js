import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Mailzo, MailzoError, verifyWebhook } from "./index.js";

const EMAIL = { from: "a@shop.test", to: "b@example.com", subject: "Hi", text: "Hello" };

// A stand-in that follows Mailzo's docs: a key that was already accepted gets its first answer again.
let calls, sent, answers, server, mailzo;
before(async () => {
  server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text && JSON.parse(text);
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    const planned = answers.shift();
    const accept = (key, email) => {
      if (!sent.has(key)) sent.set(key, { id: `em_${sent.size + 1}`, from: email.from, to: [email.to].flat(), createdAt: "now" });
      return sent.get(key);
    };
    if (planned === "lost") {
      accept(req.headers["idempotency-key"], body);
      return req.socket.destroy();
    }
    const [status, answer, headers] = planned ?? [200, accept(req.headers["idempotency-key"], body)];
    res.writeHead(status, headers).end(typeof answer === "string" ? answer : JSON.stringify(answer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  mailzo = new Mailzo("ez_live_test", { baseUrl: `http://127.0.0.1:${server.address().port}`, timeout: 2000 });
});
after(() => server.close());
beforeEach(() => {
  calls = [];
  sent = new Map();
  answers = [];
});

test("a lost answer is retried with the same key, so one email goes out", async () => {
  answers = ["lost", [502, "<html>"]];
  assert.equal((await mailzo.send(EMAIL)).id, "em_1");
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(({ headers }) => headers["idempotency-key"])).size, 1);
  assert.equal(sent.size, 1);
  assert.equal(calls[0].headers.authorization, "Bearer ez_live_test");
  await mailzo.send(EMAIL, { idempotencyKey: "order-1" });
  assert.equal(calls[3].headers["idempotency-key"], "order-1");
});

test("a rate limit is waited out, but a used-up quota and a bad email are not repeated", async () => {
  answers = [[429, { statusCode: 429, name: "rate_limit_exceeded", message: "Slow down" }, { "retry-after": "1" }]];
  const start = Date.now();
  await mailzo.send(EMAIL);
  assert(Date.now() - start >= 990);
  for (const [status, name] of [[429, "quota_exceeded"], [422, "missing_template_variables"], [403, "domain_not_verified"]]) {
    calls = [];
    answers = [[status, { statusCode: status, name, message: "No", missing: ["code"] }]];
    await assert.rejects(mailzo.send(EMAIL), (error) => {
      assert(error instanceof MailzoError);
      assert.deepEqual([error.status, error.code, error.message, error.details.missing], [status, name, "No", ["code"]]);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test("a long Retry-After is handed back instead of waiting", async () => {
  answers = [[429, { name: "rate_limit_exceeded", message: "Slow down" }, { "retry-after": "600" }]];
  await assert.rejects(mailzo.send(EMAIL), { retryAfter: 600 });
});

test("files and dates are encoded", async () => {
  await mailzo.send({
    ...EMAIL,
    scheduled_at: new Date(0),
    attachments: [{ filename: "a.txt", content: new TextEncoder().encode("héllo") }, { filename: "b.txt", content: "aGk=" }],
  });
  assert.equal(calls[0].body.scheduled_at, "1970-01-01T00:00:00.000Z");
  assert.deepEqual(calls[0].body.attachments.map(({ content }) => Buffer.from(content, "base64").toString()), ["héllo", "hi"]);
});

test("a batch resends only the emails the queue could not take, with the same keys", async () => {
  answers = [
    [200, { data: [{ index: 0, status: 200, id: "em_a" }, { index: 1, status: 422, error: { name: "validation_error" } }, { index: 2, status: 503 }, { index: 3, status: 503 }] }],
    [200, { data: [{ index: 0, status: 200, id: "em_c" }, { index: 1, status: 503 }] }],
    [200, { data: [{ index: 0, status: 200, id: "em_d" }] }],
  ];
  const results = await mailzo.sendBatch([EMAIL, EMAIL, EMAIL, { ...EMAIL, idempotency_key: "order-4" }]);
  assert.deepEqual(results.map(({ index, status, id }) => [index, status, id]), [
    [0, 200, "em_a"], [1, 422, undefined], [2, 200, "em_c"], [3, 200, "em_d"],
  ]);
  const keys = calls.map(({ body }) => body.map((item) => item.idempotency_key));
  assert.equal(new Set(keys[0]).size, 4);
  assert.deepEqual(keys[1], keys[0].slice(2));
  assert.deepEqual(keys[2], ["order-4"]);
});

test("accepted ids are kept when a batch retry fails", async () => {
  answers = [[200, { data: [{ index: 0, status: 200, id: "em_a" }, { index: 1, status: 503 }] }], [401, { name: "invalid_api_key", message: "No" }]];
  assert.deepEqual((await mailzo.sendBatch([EMAIL, EMAIL])).map(({ status }) => status), [200, 503]);
  answers = [[401, { name: "invalid_api_key", message: "No" }]];
  await assert.rejects(mailzo.sendBatch([EMAIL]), { code: "invalid_api_key" });
});

test("list follows the cursor to the end", async () => {
  answers = [[200, { data: [{ id: 1 }, { id: 2 }], has_more: true, next_cursor: "a+b=" }], [200, { data: [{ id: 3 }], has_more: false, next_cursor: null }]];
  const ids = [];
  for await (const { id } of mailzo.list({ status: "bounced" })) ids.push(id);
  assert.deepEqual(ids, [1, 2, 3]);
  assert.deepEqual(calls.map(({ url }) => url), ["/emails?status=bounced&limit=100", "/emails?status=bounced&limit=100&cursor=a%2Bb%3D"]);
});

test("a cancel is not repeated after an unclear failure", async () => {
  answers = [[500, {}]];
  await assert.rejects(mailzo.cancel("em_1"), { status: 500 });
  assert.equal(calls.length, 1);
  answers = [[200, { id: "em_1" }]];
  await mailzo.get("em/1");
  assert.equal(calls[1].url, "/emails/em%2F1");
});

test("webhooks: only a fresh, untouched body with the right secret passes", () => {
  const body = '{"id":"evt_1","type":"email.bounced","data":{"recipient":"é@example.com"}}';
  const now = Math.floor(Date.now() / 1000);
  const sign = (t, secret = "whsec_x") => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  assert.equal(verifyWebhook(body, sign(now), "whsec_x").type, "email.bounced");
  assert.equal(verifyWebhook(new TextEncoder().encode(body), sign(now), "whsec_x").id, "evt_1");
  for (const [text, header] of [[body, sign(now, "other")], [`${body} `, sign(now)], [body, sign(now - 301)], [body, sign("abc")], [body, ""], [body, undefined], [body, `t=${now}`]]) {
    assert.throws(() => verifyWebhook(text, header, "whsec_x"), { code: "invalid_signature" });
  }
});
