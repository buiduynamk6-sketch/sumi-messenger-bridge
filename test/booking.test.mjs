import test from "node:test";
import assert from "node:assert/strict";
import { BookingQueue, validateBooking } from "../src/booking.mjs";

const good = { date: "2027-01-10", time: "19:00", people: "4", name: "Lan", phone: "0912345678", course: "", note: "ít cay", idempotencyKey: "k1" };

test("validateBooking nhận dữ liệu đúng, chặn dữ liệu trống/sai", () => {
  assert.deepEqual(validateBooking(good).errors, []);
  assert.ok(validateBooking({}).errors.length >= 5);
  assert.ok(validateBooking({ ...good, phone: "abc" }).errors.includes("phone"));
  assert.ok(validateBooking({ ...good, people: "99" }).errors.includes("people"));
});

test("hàng đợi chống trùng idempotency, kéo và ack", () => {
  const q = new BookingQueue();
  const a = q.add(validateBooking(good).booking);
  const b = q.add(validateBooking(good).booking);
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(q.pull().length, 1);
  assert.equal(q.ack(a.item.id), true);
  assert.equal(q.pull().length, 0);
  assert.equal(q.ack("khong-co"), false);
});

test("tablePreference tùy chọn, cắt tối đa 60 ký tự, vào hàng đợi", () => {
  const withPref = validateBooking({ ...good, tablePreference: "  Gần bếp than  " });
  assert.deepEqual(withPref.errors, []);
  assert.equal(withPref.booking.tablePreference, "Gần bếp than");
  const long = validateBooking({ ...good, tablePreference: "Bàn ".repeat(30) });
  assert.equal(long.booking.tablePreference.length, 60);
  assert.equal(validateBooking(good).booking.tablePreference, "");
  const q = new BookingQueue();
  const { item } = q.add(validateBooking({ ...good, tablePreference: "Bàn 3", idempotencyKey: "k-ban3" }).booking);
  assert.equal(q.pull()[0].id, item.id);
  assert.equal(q.pull()[0].tablePreference, "Bàn 3");
  assert.equal(q.pull()[0].source, "web");
});

test("email/Gmail tùy chọn: trống được, đúng vào hàng đợi, sai bị chặn", () => {
  assert.deepEqual(validateBooking(good).errors, []);
  assert.equal(validateBooking(good).booking.email, "");
  const withEmail = validateBooking({ ...good, email: "  Khach@Gmail.com ", idempotencyKey: "k-email" });
  assert.deepEqual(withEmail.errors, []);
  assert.equal(withEmail.booking.email, "khach@gmail.com");
  assert.ok(validateBooking({ ...good, email: "khong-phai-email" }).errors.includes("email"));
  assert.ok(validateBooking({ ...good, email: "a@b" }).errors.includes("email"));
  const q = new BookingQueue();
  q.add(withEmail.booking);
  assert.equal(q.pull()[0].email, "khach@gmail.com");
  // Gmail chỉ nhận @gmail.com: yahoo bị chặn
  assert.ok(validateBooking({ ...good, email: "khach@yahoo.com" }).errors.includes("email"));
  // Nhóm hơn 10 bắt buộc số người chính xác 11–60
  assert.ok(validateBooking({ ...good, people: "10+" }).errors.includes("peopleExact"));
  assert.ok(validateBooking({ ...good, people: "10+", peopleExact: 10 }).errors.includes("peopleExact"));
  const large = validateBooking({ ...good, people: "10+", peopleExact: 14 });
  assert.deepEqual(large.errors, []);
  assert.equal(large.booking.peopleExact, 14);
});

import { bookingEmailConfigured, composeBookingDecisionEmail, parseFromAddress, sendBookingDecisionEmail } from "../src/booking-email.mjs";

test("mail quyết định đặt bàn: chưa cấu hình/không Gmail thì không bịa đã gửi", async () => {
  const booking = { ...good, people: "10+", email: "khach@gmail.com" };
  assert.equal(bookingEmailConfigured({}), false);
  assert.equal((await sendBookingDecisionEmail({ booking, decision: "accepted", config: {} })).emailStatus, "not_configured");
  assert.equal((await sendBookingDecisionEmail({ booking: { ...booking, email: "" }, decision: "rejected", config: { resendApiKey: "k", from: "SUMI <a@b.vn>" } })).emailStatus, "no_email");
  const okMail = composeBookingDecisionEmail(booking, "accepted", { tableName: "Bàn 3" });
  assert.match(okMail.subject, /đã nhận bàn/);
  assert.match(okMail.text, /Bàn 3/);
  assert.match(okMail.text, /hơn 10 người/);
  const noMail = composeBookingDecisionEmail(booking, "rejected", {});
  assert.match(noMail.subject, /chưa nhận được bàn/);
  assert.match(noMail.text, /hết bàn/);
  let sentBody = null;
  const sent = await sendBookingDecisionEmail({
    booking, decision: "rejected", config: { resendApiKey: "k", from: "SUMI <datban@sumi.vn>" },
    fetchImpl: async (url, opts) => { sentBody = JSON.parse(opts.body); return { ok: true, json: async () => ({ id: "mail-1" }) }; },
  });
  assert.equal(sent.emailStatus, "sent");
  assert.equal(sent.emailId, "mail-1");
  assert.deepEqual(sentBody.to, ["khach@gmail.com"]);
  const failed = await sendBookingDecisionEmail({
    booking, decision: "accepted", config: { resendApiKey: "k", from: "SUMI <datban@sumi.vn>" },
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.emailStatus, "failed");
});

test("ghi quyết định nhận/từ chối + trạng thái mail vào hàng đợi", () => {
  const q = new BookingQueue();
  const { item } = q.add(validateBooking({ ...good, email: "khach@gmail.com", idempotencyKey: "k-decision" }).booking);
  const updated = q.recordDecision(item.id, { decision: "rejected", reason: "hết bàn", emailStatus: "not_configured" });
  assert.equal(updated.decision, "rejected");
  assert.equal(updated.emailStatus, "not_configured");
  assert.equal(q.findById(item.id).email, "khach@gmail.com");
  assert.equal(q.recordDecision("khong-co", { decision: "accepted" }), null);
});

test("mail Brevo không cần tên miền: địa chỉ gửi Gmail đã xác minh", async () => {
  const booking = { ...good, email: "khach@gmail.com" };
  assert.deepEqual(parseFromAddress("SUMI YAKINIKU <buiduynamk6@gmail.com>"), { name: "SUMI YAKINIKU", email: "buiduynamk6@gmail.com" });
  assert.equal(bookingEmailConfigured({ brevoApiKey: "k", from: "buiduynamk6@gmail.com" }), true);
  let url = "", headers = null, body = null;
  const sent = await sendBookingDecisionEmail({
    booking, decision: "accepted",
    config: { brevoApiKey: "k", resendApiKey: "r", from: "SUMI YAKINIKU <buiduynamk6@gmail.com>" },
    fetchImpl: async (u, opts) => { url = u; headers = opts.headers; body = JSON.parse(opts.body); return { ok: true, status: 201, json: async () => ({ messageId: "brevo-1" }) }; },
  });
  assert.equal(sent.emailStatus, "sent");
  assert.equal(sent.provider, "brevo");
  assert.equal(sent.emailId, "brevo-1");
  assert.equal(url, "https://api.brevo.com/v3/smtp/email");
  assert.equal(headers["api-key"], "k");
  assert.deepEqual(body.sender, { name: "SUMI YAKINIKU", email: "buiduynamk6@gmail.com" });
  assert.deepEqual(body.to, [{ email: "khach@gmail.com" }]);
  assert.deepEqual(body.replyTo, { email: "buiduynamk6@gmail.com" });
  assert.match(body.textContent, /đã nhận bàn/);
});

import { normalizeDecisionBooking } from "../src/booking.mjs";

test("khôi phục đặt bàn từ dữ liệu app khi cầu nối mất hàng đợi sau deploy", async () => {
  // Dạng phẳng exe 3.12.0 gửi: reservedFor ISO UTC, people là số.
  const flat = normalizeDecisionBooking({
    id: "bk-lost", decision: "rejected",
    email: "Khach@Gmail.com", name: "Ngô Khánh Linh", phone: "+817094538368",
    people: 10, reservedFor: "2026-12-29T12:00:00.000Z",
  });
  assert.deepEqual(flat.errors, []);
  assert.equal(flat.booking.date, "2026-12-29");
  assert.equal(flat.booking.time, "19:00");
  assert.equal(flat.booking.people, "10");
  assert.equal(flat.booking.email, "khach@gmail.com");

  const q = new BookingQueue(); // cầu nối vừa deploy: hàng đợi trống
  const restored = q.restore("bk-lost", flat.booking);
  assert.equal(restored.duplicate, false);
  assert.equal(restored.item.id, "bk-lost");
  assert.equal(restored.item.status, "acked");
  assert.equal(q.pull().length, 0);
  assert.equal(q.restore("bk-lost", flat.booking).duplicate, true);
  assert.equal(q.items.length, 1);

  // Mail từ chối gửi được từ bản khôi phục, ghi đúng giờ Việt Nam.
  let body = null;
  const sent = await sendBookingDecisionEmail({
    booking: restored.item, decision: "rejected", extra: { reason: "Hết bàn" },
    config: { brevoApiKey: "k", from: "SUMI YAKINIKU <buiduynamk6@gmail.com>" },
    fetchImpl: async (u, opts) => { body = JSON.parse(opts.body); return { ok: true, status: 201, json: async () => ({ messageId: "m1" }) }; },
  });
  assert.equal(sent.emailStatus, "sent");
  assert.match(body.subject, /29\/12\/2026 lúc 19:00/);
  assert.match(body.textContent, /10 người/);

  // Nhóm đông: số người chính xác từ app vào mail, không mất thành 10.
  const big = normalizeDecisionBooking({
    email: "khach@gmail.com", name: "Nhóm đông", phone: "0912345678",
    people: 14, reservedFor: "2026-12-29T12:00:00.000Z",
  });
  assert.deepEqual(big.errors, []);
  assert.equal(big.booking.people, "10+");
  assert.equal(big.booking.peopleExact, 14);
  assert.match(composeBookingDecisionEmail(big.booking, "accepted", {}).text, /14 người \(nhóm đông\)/);

  // Dạng lồng nhau vẫn nhận; dữ liệu thiếu thì báo lỗi rõ, không khôi phục bừa.
  assert.deepEqual(normalizeDecisionBooking({ booking: { ...good, email: "a@gmail.com" } }).errors, []);
  assert.ok(normalizeDecisionBooking({ id: "x" }).errors.length > 0);

  // Dữ liệu app lệch chuẩn biểu mẫu web (số điện thoại ngắn, email không
  // phải Gmail) vẫn khôi phục được để ghi quyết định; email sai bị bỏ
  // thành no_email thay vì 404 làm mất mail.
  const lax = normalizeDecisionBooking({
    email: "khach@yahoo.com", name: "A", phone: "123",
    people: 2, reservedFor: "2026-12-29T11:30:00.000Z",
  });
  assert.deepEqual(lax.errors, []);
  assert.equal(lax.booking.email, "");
  assert.equal(lax.booking.time, "18:30");

  // Lồng nhau thiếu trường thì lấy dạng phẳng bù vào.
  const merged = normalizeDecisionBooking({
    email: "khach@gmail.com", name: "Nam", phone: "0912345678", people: 2,
    reservedFor: "2026-12-29T11:30:00.000Z",
    booking: { course: "SET SUMI" },
  });
  assert.deepEqual(merged.errors, []);
  assert.equal(merged.booking.email, "khach@gmail.com");
  assert.equal(merged.booking.course, "SET SUMI");
});
