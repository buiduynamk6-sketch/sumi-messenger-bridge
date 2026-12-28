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
