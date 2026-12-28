import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

// Đầu-cuối qua HTTP tại máy: đặt bàn chọn bàn, đăng ký thành viên +
// giới thiệu + voucher, webhook Messenger (verify/chữ ký/chống trùng),
// /manage/status. Không có PAGE_ACCESS_TOKEN nên không gửi tin thật.
test("HTTP: booking tablePreference, loyalty register/referral/voucher, webhook, status", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-http-"));
  const port = 19200 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env, PORT: String(port), SUMI_INGEST_KEY: "khoa-ingest-thu",
      META_VERIFY_TOKEN: "verify-thu", META_APP_SECRET: "secret-thu", PAGE_ACCESS_TOKEN: "",
      WEB_ORIGIN: "https://sumi-yakiniku-son-la.onrender.com",
      LOYALTY_DATA_FILE: path.join(dir, "loyalty.json"),
      BOOKING_DATA_FILE: path.join(dir, "booking.json"),
      MESSENGER_DATA_FILE: path.join(dir, "messenger.json"),
      MENU_DATA_FILE: path.join(dir, "menu.json"),
      EMPLOYEE_DATA_FILE: path.join(dir, "employee.json"),
      OWNER_REPORT_DATA_FILE: path.join(dir, "owner.json"),
    },
    stdio: "ignore",
  });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, p, { body, headers = {}, rawBody } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* challenge dạng text */ }
    return { status: res.status, json, text };
  };
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/health")).ok) break; } catch { /* chờ máy chủ lên */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const ingest = { "x-sumi-ingest-key": "khoa-ingest-thu" };
  const origin = { origin: "https://sumi-yakiniku-son-la.onrender.com" };

  // 1) Đặt bàn web kèm khu vực/bàn mong muốn -> hàng đợi exe thấy đủ.
  const booking = await call("POST", "/booking", {
    headers: origin,
    body: {
      date: "2027-01-10", time: "19:00", people: "4", name: "Lan", phone: "0912345678",
      course: "", tablePreference: "Gần cửa sổ", note: "ít cay", idempotencyKey: "web-http-1",
    },
  });
  assert.equal(booking.status, 201);
  const dupBooking = await call("POST", "/booking", {
    headers: origin,
    body: { date: "2027-01-10", time: "19:00", people: "4", name: "Lan", phone: "0912345678", tablePreference: "Gần cửa sổ", idempotencyKey: "web-http-1" },
  });
  assert.equal(dupBooking.json.duplicate, true);
  assert.equal((await call("GET", "/booking/queue")).status, 403);
  const bq = await call("GET", "/booking/queue", { headers: ingest });
  assert.equal(bq.json.items.length, 1);
  assert.equal(bq.json.items[0].tablePreference, "Gần cửa sổ");

  // 2) Đăng ký thành viên + giới thiệu + voucher.
  const regA = await call("POST", "/loyalty/register", { headers: origin, body: { phone: "0912345678", name: "Lan", pin: "1234" } });
  assert.equal(regA.status, 201);
  assert.equal(regA.json.status, "pending");
  assert.match(regA.json.memberCode, /^SUMI-/);
  const regDup = await call("POST", "/loyalty/register", { headers: origin, body: { phone: "0912345678", name: "Khác", pin: "9999" } });
  assert.equal(regDup.status, 409);
  assert.equal(regDup.json.error, "phone_already_registered");
  assert.equal(JSON.stringify(regDup.json).includes("1234"), false);
  assert.equal((await call("GET", "/loyalty/register-queue")).status, 403);
  const rq = await call("GET", "/loyalty/register-queue", { headers: ingest });
  assert.equal(rq.json.items.length, 1);
  assert.equal(JSON.stringify(rq.json).includes("pinHash"), false);
  const ackA = await call("POST", "/loyalty/register-ack", { headers: ingest, body: { id: regA.json.id, approved: true } });
  assert.equal(ackA.json.status, "approved");

  const regB = await call("POST", "/loyalty/register", {
    headers: origin,
    body: { phone: "0987654321", name: "Mai", pin: "5678", referralCode: regA.json.referralCode },
  });
  assert.equal(regB.status, 201);
  const ackB = await call("POST", "/loyalty/register-ack", { headers: ingest, body: { id: regB.json.id, approved: true } });
  assert.equal(ackB.json.referral.bonusPoints, 20);
  const ackBagain = await call("POST", "/loyalty/register-ack", { headers: ingest, body: { id: regB.json.id, approved: true } });
  assert.equal(ackBagain.json.duplicate, true);

  const lookupB = await call("POST", "/loyalty/lookup", { headers: origin, body: { phone: "0987654321", pin: "5678" } });
  assert.equal(lookupB.status, 200);
  assert.equal(lookupB.json.member.balance, 20);
  assert.equal(lookupB.json.member.status, "active");
  assert.equal(lookupB.json.member.memberCode, regB.json.memberCode);
  assert.equal(lookupB.json.member.referralCode, regB.json.referralCode);
  assert.ok(Array.isArray(lookupB.json.member.vouchers));
  const lookupA = await call("POST", "/loyalty/lookup", { headers: origin, body: { phone: "0912345678", pin: "1234" } });
  assert.equal(lookupA.json.member.balance, 20);

  // Cộng điểm rồi xin đổi voucher: duyệt xong có mã voucher.
  await call("POST", "/loyalty/events", { headers: ingest, body: { type: "earn", phone: "0987654321", invoiceId: "HD-HTTP", points: 100 } });
  const lookupB2 = await call("POST", "/loyalty/lookup", { headers: origin, body: { phone: "0987654321", pin: "5678" } });
  const redeem = await call("POST", "/loyalty/redeem-request", {
    headers: { ...origin, authorization: `Bearer ${lookupB2.json.token}` }, body: { rewardId: "nuoc" },
  });
  assert.equal(redeem.status, 201);
  const lq = await call("GET", "/loyalty/queue", { headers: ingest });
  const ackRedeem = await call("POST", "/loyalty/ack", { headers: ingest, body: { id: lq.json.items[0].id, approved: true } });
  assert.match(ackRedeem.json.voucherCode, /^SUMI-VC-/);
  const lookupB3 = await call("POST", "/loyalty/lookup", { headers: origin, body: { phone: "0987654321", pin: "5678" } });
  assert.equal(lookupB3.json.member.vouchers[0].voucherCode, ackRedeem.json.voucherCode);
  assert.ok(lookupB3.json.member.history.some((h) => h.voucherCode === ackRedeem.json.voucherCode));

  // 3) Webhook: verify đúng/sai, chữ ký sai bị chặn, tin đủ/thiếu/trùng.
  const verifyOk = await call("GET", "/webhook/messenger?hub.mode=subscribe&hub.verify_token=verify-thu&hub.challenge=chal-1");
  assert.equal(verifyOk.status, 200);
  assert.equal(verifyOk.text, "chal-1");
  assert.equal((await call("GET", "/webhook/messenger?hub.mode=subscribe&hub.verify_token=sai&hub.challenge=chal-1")).status, 403);

  const pageId = "1485452681324442";
  const webhook = async (mid, text, secret = "secret-thu") => {
    const rawBody = JSON.stringify({
      object: "page",
      entry: [{ id: pageId, messaging: [{
        sender: { id: "psid-http" }, recipient: { id: pageId }, timestamp: Date.now(),
        message: { mid, text },
      }] }],
    });
    const sig = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    return call("POST", "/webhook/messenger", { rawBody, headers: { "x-hub-signature-256": sig } });
  };
  assert.equal((await webhook("mid-http-sai", "đặt bàn", "secret-sai")).status, 403);
  assert.equal((await webhook("mid-http-du", "Em tên Hoa, ngày mai 18h30, 2 người, 0901234567, gần bếp than")).status, 200);
  assert.equal((await webhook("mid-http-thieu", "Cho em đặt bàn tối mai ạ")).status, 200);
  assert.equal((await webhook("mid-http-du", "Em tên Hoa, ngày mai 18h30, 2 người, 0901234567, gần bếp than")).status, 200);
  // Xử lý nền: chờ hàng đợi có đủ 2 mục (1 đặt bàn Messenger + 1 chờ thông tin).
  let mq = null;
  for (let i = 0; i < 50; i++) {
    mq = await call("GET", "/messenger/queue", { headers: ingest });
    if (mq.json.items.length >= 2) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(mq.json.messengerConfigured, false);
  assert.equal(mq.json.items.length, 2); // tin trùng không tạo mục thứ ba
  const created = mq.json.items.find((i) => i.status === "booking_created");
  const awaiting = mq.json.items.find((i) => i.status === "awaiting_info");
  assert.ok(created && awaiting);
  assert.equal(created.replyStatus, "queued_no_token");
  assert.match(awaiting.replyDraft, /xin thêm/);
  const bq2 = await call("GET", "/booking/queue", { headers: ingest });
  const fromMessenger = bq2.json.items.find((i) => i.source === "messenger");
  assert.ok(fromMessenger);
  assert.equal(fromMessenger.tablePreference, "Gần bếp than");
  assert.equal(fromMessenger.phone, "0901234567");

  // 4) /manage/status: messengerConfigured + kho dữ liệu + hàng đợi.
  const status = await call("GET", "/manage/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.messengerConfigured, false);
  assert.equal(status.json.messenger.pageAccessTokenSet, false);
  assert.equal(status.json.messenger.verifyTokenSet, true);
  for (const store of ["loyalty", "employee", "menu", "owner", "booking", "messenger"]) {
    assert.ok(status.json.stores[store], store);
    assert.equal(typeof status.json.stores[store].hasData, "boolean", store);
  }
  assert.equal(status.json.stores.booking.hasData, true);
  assert.ok(status.json.stores.booking.lastSavedAt);
  assert.equal(status.json.stores.loyalty.hasData, true);
  assert.equal(status.json.queues.loyaltyRegisterPending, 0);
  assert.ok(status.json.queues.bookingPending >= 2);
});

test("HTTP: decision khôi phục đặt bàn app gửi kèm khi cầu nối mất dữ liệu", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-http-decision-"));
  const port = 19700 + Math.floor(Math.random() * 200);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env, PORT: String(port), SUMI_INGEST_KEY: "khoa-thu",
      BOOKING_DATA_FILE: path.join(dir, "booking.json"),
      BREVO_API_KEY: "", RESEND_API_KEY: "", BOOKING_EMAIL_FROM: "",
    },
    stdio: "ignore",
  });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/health")).ok) break; } catch { /* chờ */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const headers = { "content-type": "application/json", "x-sumi-ingest-key": "khoa-thu" };
  // Đúng dạng exe 3.12.0 gửi, id không tồn tại trên cầu nối (đã deploy lại).
  const res = await fetch(base + "/booking/decision", {
    method: "POST", headers,
    body: JSON.stringify({
      id: "bk-da-mat", decision: "rejected", reason: "Hết bàn",
      email: "khach@gmail.com", name: "Ngô Khánh Linh", phone: "+817094538368",
      people: 10, reservedFor: "2026-12-29T12:00:00.000Z",
    }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.id, "bk-da-mat");
  assert.equal(json.emailStatus, "not_configured"); // khôi phục được, chỉ thiếu cấu hình mail trong test
  const queue = await (await fetch(base + "/booking/queue", { headers })).json();
  assert.equal(queue.items.length, 0); // bản khôi phục không kéo lại thành đặt bàn mới
  // Quyết định trái chiều không ghi đè quyết định đã chốt.
  const conflict = await fetch(base + "/booking/decision", {
    method: "POST", headers,
    body: JSON.stringify({ id: "bk-da-mat", decision: "accepted" }),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "decision_conflict");
  // Cùng quyết định bấm lại (mail chưa sent) vẫn thử gửi lại được.
  const retry = await fetch(base + "/booking/decision", {
    method: "POST", headers,
    body: JSON.stringify({ id: "bk-da-mat", decision: "rejected" }),
  });
  assert.equal(retry.status, 200);
});
