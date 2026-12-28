import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bridge, MessengerClient, MessengerInbox, SumiAppClient, extractMessengerEvents, parseBookingText, verifyMetaSignature, verifyWebhookChallenge } from "../src/bridge.mjs";
import { BookingQueue } from "../src/booking.mjs";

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

test("webhook verify: token đúng trả challenge, sai/chưa cấu hình bị chặn", () => {
  assert.deepEqual(
    verifyWebhookChallenge({ mode: "subscribe", token: "bi-mat", challenge: "12345" }, "bi-mat"),
    { ok: true, challenge: "12345" });
  assert.equal(verifyWebhookChallenge({ mode: "subscribe", token: "sai", challenge: "12345" }, "bi-mat").ok, false);
  assert.equal(verifyWebhookChallenge({ mode: "subscribe", token: "", challenge: "12345" }, "").ok, false);
  assert.equal(verifyWebhookChallenge({ mode: "unsubscribe", token: "bi-mat", challenge: "1" }, "bi-mat").ok, false);
});

test("chữ ký Meta: thiếu header, chưa có secret, sửa nội dung đều bị chặn", () => {
  const raw = Buffer.from(JSON.stringify(payload));
  const sig = "sha256=" + crypto.createHmac("sha256", "secret").update(raw).digest("hex");
  assert.equal(verifyMetaSignature(raw, undefined, "secret"), false);
  assert.equal(verifyMetaSignature(raw, sig, ""), false);
  assert.equal(verifyMetaSignature(Buffer.from(raw.toString() + " "), sig, "secret"), false);
  assert.equal(verifyMetaSignature(raw, "sha1=" + sig.slice(7), "secret"), false);
});

test("đọc tin đặt bàn: đủ thông tin, thiếu thông tin, ngày tương đối, bàn mong muốn", () => {
  const at = "2026-12-28T12:00:00.000Z"; // 19:00 giờ Việt Nam 28/12
  const full = parseBookingText("Em tên Lan, tối mai 19h, 4 người, 0912345678, gần cửa sổ", { receivedAt: at });
  assert.equal(full.complete, true);
  assert.deepEqual(
    [full.booking.date, full.booking.time, full.booking.people, full.booking.name, full.booking.phone, full.booking.tablePreference],
    ["2026-12-29", "19:00", "4", "Lan", "0912345678", "Gần cửa sổ"]);
  const newYear = parseBookingText("Đặt bàn 2/1 lúc 7 giờ tối, 12 người, 0912 345 678, tên Minh Anh", { receivedAt: at });
  assert.equal(newYear.booking.date, "2027-01-02");
  assert.equal(newYear.booking.time, "19:00");
  assert.equal(newYear.booking.people, "10+");
  assert.equal(newYear.booking.tablePreference, ""); // 2/1 là ngày, không phải Bàn 2
  const missing = parseBookingText("Quán ơi cho em đặt bàn tối nay với ạ", { receivedAt: at });
  assert.equal(missing.bookingIntent, true);
  assert.deepEqual(missing.missing.sort(), ["name", "people", "phone", "time"]);
  const chat = parseBookingText("Quán sắp khai trương chưa ạ?", { receivedAt: at });
  assert.equal(chat.bookingIntent, false);
});

function queuedBridge({ messengerConfigured = false, sent = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-messenger-"));
  const bookingQueue = new BookingQueue({ dataFile: path.join(dir, "booking.json") });
  const inbox = new MessengerInbox({ dataFile: path.join(dir, "messenger.json") });
  const messengerClient = {
    async senderName() { return "Lan Nguyễn"; },
    async sendText(psid, text) { sent.push([psid, text]); },
  };
  const bridge = new Bridge({ messengerClient, pageId, logger: {}, bookingQueue, inbox, messengerConfigured });
  return { dir, bookingQueue, inbox, bridge };
}
const msgPayload = (mid, text) => ({
  object: "page",
  entry: [{ id: pageId, messaging: [{
    sender: { id: "psid-9" }, recipient: { id: pageId }, timestamp: 1798210000000,
    message: { mid, text },
  }] }],
});

test("tin đủ thông tin tạo booking queue, chưa có token thì không gửi trả lời", async () => {
  const sent = [];
  const { bookingQueue, inbox, bridge } = queuedBridge({ sent });
  const p = msgPayload("mid-du", "Em tên Lan, tối mai 19h, 4 người, 0912345678, bàn 3");
  assert.deepEqual(await bridge.handlePayload(p), { accepted: 1, duplicates: 0, bookings: 1, awaitingInfo: 0 });
  assert.equal(bookingQueue.pull().length, 1);
  assert.equal(bookingQueue.pull()[0].source, "messenger");
  assert.equal(bookingQueue.pull()[0].tablePreference, "Bàn 3");
  assert.equal(sent.length, 0); // chưa có PAGE_ACCESS_TOKEN: không gửi thật
  const item = inbox.queue()[0];
  assert.equal(item.status, "booking_created");
  assert.equal(item.replyStatus, "queued_no_token");
  assert.match(item.replyDraft, /chưa có xác nhận thì bàn chưa được giữ/);
  // Tin trùng (Meta gửi lại) không xử lý hai lần.
  assert.deepEqual(await bridge.handlePayload(p), { accepted: 0, duplicates: 1, bookings: 0, awaitingInfo: 0 });
  assert.equal(bookingQueue.pull().length, 1);
  assert.equal(inbox.items.length, 1);
});

test("tin thiếu thông tin xếp hàng chờ hỏi thêm, tin thường chờ nhân viên", async () => {
  const sent = [];
  const { bookingQueue, inbox, bridge } = queuedBridge({ sent });
  const r1 = await bridge.handlePayload(msgPayload("mid-thieu", "Cho em đặt bàn tối mai với ạ"));
  assert.equal(r1.awaitingInfo, 1);
  assert.equal(bookingQueue.pull().length, 0);
  const item = inbox.queue()[0];
  assert.equal(item.status, "awaiting_info");
  assert.ok(item.missing.includes("phone") && item.missing.includes("people"));
  assert.match(item.replyDraft, /cho quán xin thêm/);
  assert.equal(item.replyStatus, "queued_no_token");
  await bridge.handlePayload(msgPayload("mid-thuong", "Quán sắp khai trương chưa ạ?"));
  const chat = inbox.queue().find((i) => i.externalMessageId === "mid-thuong");
  assert.equal(chat.status, "awaiting_staff");
  assert.equal(chat.replyDraft, "");
  assert.equal(sent.length, 0);
  // Exe ack xong rời hàng đợi.
  assert.equal(inbox.ack(item.id).status, "handled");
  assert.equal(inbox.queue().some((i) => i.id === item.id), false);
});

test("đã cấu hình Messenger thì gửi trả lời soạn sẵn; hộp thư bền + chống trùng qua khởi động lại", async () => {
  const sent = [];
  const { dir, inbox, bridge } = queuedBridge({ messengerConfigured: true, sent });
  await bridge.handlePayload(msgPayload("mid-gui", "Em tên Lan, tối mai 19h, 4 người, 0912345678"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "psid-9");
  assert.equal(inbox.queue()[0].replyStatus, "sent");
  // Khởi động lại trên cùng đĩa: tin cũ vẫn bị coi là trùng.
  const inbox2 = new MessengerInbox({ dataFile: path.join(dir, "messenger.json") });
  assert.equal(inbox2.has("mid-gui"), true);
  assert.equal(inbox2.counts().bookingCreated, 1);
  const bridge2 = new Bridge({
    messengerClient: { async senderName() { return ""; }, async sendText() { sent.push(["x", "y"]); } },
    pageId, logger: {}, bookingQueue: new BookingQueue(), inbox: inbox2, messengerConfigured: true,
  });
  assert.equal((await bridge2.handlePayload(msgPayload("mid-gui", "Em tên Lan, tối mai 19h, 4 người, 0912345678"))).duplicates, 1);
  assert.equal(sent.length, 1);
});
