import assert from "node:assert/strict";
import test from "node:test";
import { guardBooking, normalizePhone } from "../src/booking-guard.mjs";

const now = new Date("2026-12-29T05:00:00Z"); // 12:00 VN
const booking = { date: "2026-12-30", time: "19:00", phone: "0912345678" };

test("khách thật qua được", () => {
  assert.equal(guardBooking({ payload: { formAgeMs: 60000 }, booking, items: [], now }).action, "accept");
});
test("honeypot bot bị bỏ lặng", () => {
  assert.equal(guardBooking({ payload: { website: "http://spam" }, booking, items: [], now }).action, "drop");
});
test("điền quá nhanh bị chặn", () => {
  assert.equal(guardBooking({ payload: { formAgeMs: 300 }, booking, items: [], now }).error, "too_fast");
});
test("ngày quá khứ và quá xa bị chặn", () => {
  assert.equal(guardBooking({ payload: {}, booking: { ...booking, date: "2026-12-01" }, items: [], now }).error, "date_out_of_range");
  assert.equal(guardBooking({ payload: {}, booking: { ...booking, date: "2027-06-01" }, items: [], now }).error, "date_out_of_range");
});
test("giờ hôm nay đã qua bị chặn", () => {
  assert.equal(guardBooking({ payload: {}, booking: { ...booking, date: "2026-12-29", time: "11:00" }, items: [], now }).error, "time_passed");
});
test("cùng số cùng ngày không đặt thêm, kể cả dạng +84", () => {
  const items = [{ date: "2026-12-30", time: "18:00", phone: "+84912345678" }];
  assert.equal(guardBooking({ payload: {}, booking, items, now }).status, 409);
});
test("cùng số tối đa 2 yêu cầu chờ duyệt", () => {
  const items = [
    { date: "2026-12-30", time: "18:00", phone: "0912345678" },
    { date: "2026-12-31", time: "18:00", phone: "0912345678" },
  ];
  assert.equal(guardBooking({ payload: {}, booking: { ...booking, date: "2027-01-02" }, items, now }).error, "phone_limit");
});
test("khung giờ ngập 12 yêu cầu chờ duyệt thì chặn", () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ date: "2026-12-30", time: "19:00", phone: `09000000${String(i).padStart(2, "0")}` }));
  assert.equal(guardBooking({ payload: {}, booking, items, now }).error, "slot_pending_full");
});
test("đã quyết định thì không tính vào giới hạn", () => {
  const items = [{ date: "2026-12-30", time: "18:00", phone: "0912345678", decision: "rejected" }];
  assert.equal(guardBooking({ payload: {}, booking, items, now }).action, "accept");
});
test("chuẩn hóa số", () => {
  assert.equal(normalizePhone("+84 912 345 678"), "0912345678");
});
