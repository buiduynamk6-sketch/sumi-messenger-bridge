import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LoyaltyStore, signLookupToken, verifyLookupToken } from "../src/loyalty.mjs";
import { LoyaltyOutbox } from "../src/app-loyalty-client.mjs";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sumi-loyalty-")), "loyalty.json");
const PHONE = "0912345678";

test("cộng điểm theo hóa đơn, chống trùng gửi lại", () => {
  const s = new LoyaltyStore({});
  s.upsertMember({ phone: PHONE, name: "Lan", pin: "1234" });
  const a = s.applyEvent({ type: "earn", phone: PHONE, invoiceId: "HD1", amountVnd: 398000 });
  assert.equal(a.points, 39); // dự kiến 10.000đ = 1 điểm
  assert.equal(a.balance, 39);
  const b = s.applyEvent({ type: "earn", phone: PHONE, invoiceId: "HD1", amountVnd: 398000 });
  assert.equal(b.duplicate, true);
  assert.equal(s.members.get(PHONE).balance, 39);
});

test("tra điểm sai PIN bị chặn, đúng PIN mới xem được", () => {
  const s = new LoyaltyStore({});
  s.upsertMember({ phone: PHONE, pin: "1234" });
  assert.equal(s.verifyPin(PHONE, "9999"), null);
  assert.equal(s.verifyPin("0900000000", "1234"), null);
  assert.ok(s.verifyPin(PHONE, "1234"));
  const token = signLookupToken(PHONE, "secret");
  assert.equal(verifyLookupToken(token, "secret"), PHONE);
  assert.equal(verifyLookupToken(token, "sai"), null);
  assert.equal(verifyLookupToken(token + "x", "secret"), null);
});

test("đổi điểm qua hàng đợi: giữ điểm, app duyệt mới trừ, ack lại không trừ hai lần", () => {
  const s = new LoyaltyStore({});
  s.upsertMember({ phone: PHONE, pin: "1234" });
  s.applyEvent({ type: "earn", phone: PHONE, invoiceId: "HD2", points: 120 });
  const req = s.requestRedeem(PHONE, "mon-an-kem"); // 100 điểm
  assert.equal(req.ok, true);
  assert.equal(s.publicView(s.members.get(PHONE)).available, 20);
  assert.equal(s.requestRedeem(PHONE, "mon-an-kem").error, "insufficient_points");
  assert.equal(s.pullRedeemQueue().length, 1);
  const ack = s.ackRedeem(req.id, { approved: true });
  assert.equal(ack.balance, 20);
  assert.equal(s.ackRedeem(req.id, { approved: true }).duplicate, true);
  assert.equal(s.members.get(PHONE).balance, 20);
});

test("hủy thanh toán / hoàn tiền đảo điểm đã cộng và điểm đã đổi", () => {
  const s = new LoyaltyStore({});
  s.upsertMember({ phone: PHONE, pin: "1234" });
  s.applyEvent({ type: "earn", phone: PHONE, invoiceId: "HD3", points: 100 });
  s.applyEvent({ type: "redeem", phone: PHONE, invoiceId: "HD4", points: 40 });
  assert.equal(s.members.get(PHONE).balance, 60);
  const r1 = s.applyEvent({ type: "reverse", phone: PHONE, invoiceId: "HD3", idempotencyKey: "reverse:HD3", reason: "hủy thanh toán" });
  assert.equal(r1.points, -100);
  assert.equal(s.members.get(PHONE).balance, -40);
  const r2 = s.applyEvent({ type: "reverse", phone: PHONE, invoiceId: "HD4", idempotencyKey: "reverse:HD4", reason: "hoàn tiền" });
  assert.equal(r2.points, 40);
  assert.equal(s.members.get(PHONE).balance, 0);
  assert.equal(s.applyEvent({ type: "reverse", phone: PHONE, invoiceId: "HD3", idempotencyKey: "reverse:HD3b" }).error, "original_not_found");
});

test("hàng đợi và sổ điểm bền qua khởi động lại (đọc lại file)", () => {
  const file = tmp();
  const s1 = new LoyaltyStore({ dataFile: file });
  s1.upsertMember({ phone: PHONE, pin: "1234" });
  s1.applyEvent({ type: "earn", phone: PHONE, invoiceId: "HD5", points: 150 });
  const req = s1.requestRedeem(PHONE, "nuoc");
  const s2 = new LoyaltyStore({ dataFile: file }); // như Render khởi động lại
  assert.equal(s2.members.get(PHONE).balance, 150);
  assert.equal(s2.pullRedeemQueue().length, 1);
  assert.equal(s2.pullRedeemQueue()[0].id, req.id);
  assert.ok(s2.verifyPin(PHONE, "1234"));
});

test("hộp thư đi phía app: mất mạng không mất sự kiện, có mạng gửi tiếp", async () => {
  const file = tmp();
  let online = false; const received = [];
  const fetchImpl = async (url, opts) => {
    if (!online) throw new Error("offline");
    received.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const out = new LoyaltyOutbox({ file, baseUrl: "https://bridge.example", ingestKey: "k", fetchImpl });
  out.enqueue({ type: "earn", phone: PHONE, invoiceId: "HD6", amountVnd: 200000 });
  out.enqueue({ type: "earn", phone: PHONE, invoiceId: "HD6", amountVnd: 200000 }); // trùng
  assert.deepEqual(await out.flush(), { sent: 0, pending: 1 });
  const out2 = new LoyaltyOutbox({ file, baseUrl: "https://bridge.example", ingestKey: "k", fetchImpl });
  assert.equal(out2.items.length, 1); // app khởi động lại vẫn còn
  online = true;
  assert.deepEqual(await out2.flush(), { sent: 1, pending: 0 });
  assert.equal(received[0].invoiceId, "HD6");
});

test("tự đăng ký: pending + mã riêng, trùng số bị chặn không lộ PIN, mã giới thiệu sai bị chặn", () => {
  const s = new LoyaltyStore({});
  const a = s.registerMember({ phone: PHONE, name: "Lan", pin: "1234" });
  assert.equal(a.ok, true);
  assert.equal(a.status, "pending");
  assert.match(a.memberCode, /^SUMI-[A-Z2-9]{6}$/);
  assert.match(a.referralCode, /^SUMI-GT-[A-Z2-9]{6}$/);
  assert.notEqual(a.memberCode, a.referralCode);
  // Trùng số: lỗi rõ ràng, không kèm PIN/thông tin chủ số cũ.
  const dup = s.registerMember({ phone: PHONE, name: "Người khác", pin: "9999" });
  assert.deepEqual(dup, { error: "phone_already_registered" });
  assert.equal(s.registerMember({ phone: "0987654321", name: "Mai", pin: "1234", referralCode: "SUMI-GT-KHONGCO" }).error, "invalid_referral_code");
  assert.equal(s.registerMember({ phone: "123", name: "Mai", pin: "1234" }).error, "invalid_phone");
  assert.equal(s.registerMember({ phone: "0987654321", name: "Mai", pin: "12" }).error, "invalid_pin");
  // Hàng đợi cho exe không chứa PIN/hash.
  const queue = s.pullRegisterQueue();
  assert.equal(queue.length, 1);
  assert.equal(JSON.stringify(queue).includes("pin"), false);
  // Đang chờ xác nhận: tra điểm được nhưng chưa đổi điểm được.
  const view = s.publicView(s.verifyPin(PHONE, "1234"));
  assert.equal(view.status, "pending");
  assert.equal(view.memberCode, a.memberCode);
  assert.equal(view.referralCode, a.referralCode);
  s.applyEvent({ type: "earn", phone: PHONE, invoiceId: "HD-PENDING", points: 100 });
  assert.equal(s.requestRedeem(PHONE, "nuoc").error, "member_pending");
});

test("ack đăng ký: active, giới thiệu +20/+20 ghi lịch sử, ack lại không cộng trùng", () => {
  const file = tmp();
  const s = new LoyaltyStore({ dataFile: file });
  const a = s.registerMember({ phone: PHONE, name: "Lan", pin: "1234" });
  assert.equal(s.ackRegister(a.id, { approved: true }).status, "approved");
  assert.equal(s.members.get(PHONE).status, "active");
  const b = s.registerMember({ phone: "0987654321", name: "Mai", pin: "5678", referralCode: a.referralCode.toLowerCase() });
  assert.equal(b.ok, true);
  assert.equal(b.referralBonusPoints, 20);
  // Chưa ack thì chưa ai được điểm.
  assert.equal(s.members.get(PHONE).balance, 0);
  assert.equal(s.members.get("0987654321").balance, 0);
  const ack = s.ackRegister(b.id, { approved: true });
  assert.equal(ack.referral.bonusPoints, 20);
  assert.equal(s.members.get(PHONE).balance, 20);
  assert.equal(s.members.get("0987654321").balance, 20);
  assert.ok(s.publicView(s.members.get(PHONE)).history.some((h) => h.points === 20 && /giới thiệu/.test(h.reason)));
  assert.ok(s.publicView(s.members.get("0987654321")).history.some((h) => h.points === 20 && /giới thiệu/.test(h.reason)));
  // Ack lại + khởi động lại đọc file: không cộng lần hai, hàng đợi trống.
  assert.equal(s.ackRegister(b.id, { approved: true }).duplicate, true);
  const s2 = new LoyaltyStore({ dataFile: file });
  assert.equal(s2.members.get(PHONE).balance, 20);
  assert.equal(s2.pullRegisterQueue().length, 0);
  assert.equal(s2.ackRegister(b.id, { approved: true }).duplicate, true);
  assert.equal(s2.members.get("0987654321").balance, 20);
});

test("ack đăng ký từ chối: không active, không cộng điểm giới thiệu", () => {
  const s = new LoyaltyStore({});
  const a = s.registerMember({ phone: PHONE, name: "Lan", pin: "1234" });
  s.ackRegister(a.id, { approved: true });
  const b = s.registerMember({ phone: "0987654321", name: "Mai", pin: "5678", referralCode: a.referralCode });
  assert.equal(s.ackRegister(b.id, { approved: false, reason: "số không phải của khách" }).status, "rejected");
  assert.equal(s.members.get("0987654321").status, "rejected");
  assert.equal(s.members.get(PHONE).balance, 0);
  assert.equal(s.ackRegister("khong-co", { approved: true }).error, "not_found");
});

test("voucher: duyệt đổi điểm cấp mã voucher, hiện trong voucher/lịch sử/trạng thái yêu cầu", () => {
  const s = new LoyaltyStore({});
  s.upsertMember({ phone: PHONE, name: "Lan", pin: "1234" });
  s.applyEvent({ type: "earn", phone: PHONE, invoiceId: "HD-VC", points: 120 });
  const req = s.requestRedeem(PHONE, "nuoc"); // 50 điểm
  let view = s.publicView(s.members.get(PHONE));
  assert.equal(view.redeemRequests[0].status, "pending");
  assert.equal(view.vouchers.length, 0);
  const ack = s.ackRedeem(req.id, { approved: true });
  assert.match(ack.voucherCode, /^SUMI-VC-[A-Z2-9]{6}$/);
  assert.equal(s.ackRedeem(req.id, { approved: true }).voucherCode, ack.voucherCode);
  view = s.publicView(s.members.get(PHONE));
  assert.equal(view.vouchers.length, 1);
  assert.equal(view.vouchers[0].voucherCode, ack.voucherCode);
  assert.equal(view.vouchers[0].rewardName, "Một ly nước uống");
  assert.equal(view.redeemRequests[0].voucherCode, ack.voucherCode);
  assert.ok(view.history.some((h) => h.type === "redeem" && h.voucherCode === ack.voucherCode));
  assert.ok(view.memberCode && view.referralCode && view.status === "active");
});
