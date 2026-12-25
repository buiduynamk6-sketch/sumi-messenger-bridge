import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Bridge, MessengerClient, SumiAppClient, extractMessengerEvents, verifyMetaSignature } from "../src/bridge.mjs";

const pageId = "1485452681324442";
const payload = {
  object: "page",
  entry: [{ id: pageId, messaging: [{
    sender: { id: "psid-1" }, recipient: { id: pageId }, timestamp: 1798210000000,
    message: { mid: "mid-1", text: "Em tên Lan, tối mai 19h, 4 người, 0912345678" },
  }] }],
};

test("xác minh chữ ký Meta đúng/sai", () => {
  const raw = Buffer.from(JSON.stringify(payload));
  const sig = "sha256=" + crypto.createHmac("sha256", "secret").update(raw).digest("hex");
  assert.equal(verifyMetaSignature(raw, sig, "secret"), true);
  assert.equal(verifyMetaSignature(raw, sig, "wrong"), false);
});

test("chuẩn hóa sự kiện và bỏ echo", () => {
  const events = extractMessengerEvents(payload, pageId);
  assert.equal(events.length, 1);
  assert.equal(events[0].conversationId, `messenger:${pageId}:psid-1`);
  const echo = structuredClone(payload);
  echo.entry[0].messaging[0].message.is_echo = true;
  assert.equal(extractMessengerEvents(echo, pageId).length, 0);
});

test("chống trùng, gửi vào app giả lập và gửi trả lời giả lập", async () => {
  const ingested = [], sent = [], marked = [];
  const appClient = {
    async ingest(event) { ingested.push(event); },
    async outbox() { return [{ messageId: 9, senderId: "psid-1", text: "SUMI đã nhận đặt bàn." }]; },
    async mark(id, status) { marked.push([id, status]); },
  };
  const messengerClient = {
    async senderName() { return "Lan"; },
    async sendText(psid, text) { sent.push([psid, text]); },
  };
  const bridge = new Bridge({ appClient, messengerClient, pageId, logger: {} });
  assert.deepEqual(await bridge.handlePayload(payload), { accepted: 1, duplicates: 0 });
  assert.deepEqual(await bridge.handlePayload(payload), { accepted: 0, duplicates: 1 });
  assert.equal(ingested.length, 1);
  assert.equal(ingested[0].senderName, "Lan");
  assert.deepEqual(sent, [["psid-1", "SUMI đã nhận đặt bàn."]]);
  assert.deepEqual(marked, [[9, "sent"]]);
});

test("client app gọi đúng /actions kèm khóa trong args", async () => {
  let request;
  const client = new SumiAppClient({
    baseUrl: "https://sumi.example", ingestKey: "ingest-secret",
    fetchImpl: async (url, options) => { request = { url, options }; return { ok: true, json: async () => ({ data: { ok: true } }) }; },
  });
  await client.ingest({ text: "đặt bàn" });
  assert.equal(request.url, "https://sumi.example/actions");
  const body = JSON.parse(request.options.body);
  assert.equal(body.action, "ingestMessengerMessage");
  assert.equal(body.args.ingestKey, "ingest-secret");
});

test("client Messenger gửi RESPONSE bằng bearer token, không để token trong URL", async () => {
  let request;
  const client = new MessengerClient({
    pageId, pageAccessToken: "page-secret",
    fetchImpl: async (url, options) => { request = { url, options }; return { ok: true, json: async () => ({ message_id: "m1" }) }; },
  });
  await client.sendText("psid-1", "Xin chào");
  assert.match(request.url, new RegExp(`/${pageId}/messages$`));
  assert.equal(request.url.includes("page-secret"), false);
  assert.equal(request.options.headers.authorization, "Bearer page-secret");
  assert.equal(JSON.parse(request.options.body).messaging_type, "RESPONSE");
});
