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
