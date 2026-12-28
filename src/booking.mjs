import crypto from "node:crypto";

// Hàng đợi đặt bàn từ web SUMI. App quán chủ động kéo về (outbound HTTPS)
// rồi ack, nên không cần mở app/exe ra Internet.
// LƯU Ý: hàng đợi trong bộ nhớ — Render khởi động lại là mất yêu cầu chưa kéo.
// Trước khi dùng thật phải thay bằng kho bền (DB) và nối app kéo/ack thật.
export function validateBooking(input) {
  const errors = [];
  const b = {
    date: String(input?.date || "").trim(),
    time: String(input?.time || "").trim(),
    people: String(input?.people || "").trim(),
    name: String(input?.name || "").trim().slice(0, 80),
    phone: String(input?.phone || "").trim().slice(0, 24),
    course: String(input?.course || "").trim().slice(0, 120),
    note: String(input?.note || "").trim().slice(0, 500),
    idempotencyKey: String(input?.idempotencyKey || "").trim().slice(0, 80),
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date)) errors.push("date");
  if (!/^\d{2}:\d{2}$/.test(b.time)) errors.push("time");
  if (!/^([1-9]|10|10\+)$/.test(b.people)) errors.push("people");
  if (b.name.length < 2) errors.push("name");
  if (!/^[+0-9][0-9 .()-]{7,}$/.test(b.phone)) errors.push("phone");
  return { booking: b, errors };
}

export class BookingQueue {
  constructor({ maxSize = 200 } = {}) {
    this.items = [];
    this.maxSize = maxSize;
  }
  add(booking) {
    if (booking.idempotencyKey) {
      const existing = this.items.find((i) => i.idempotencyKey === booking.idempotencyKey);
      if (existing) return { item: existing, duplicate: true };
    }
    if (this.items.length >= this.maxSize) return { full: true };
    const item = {
      id: crypto.randomUUID(),
      source: "web",
      status: "pending",
      createdAt: new Date().toISOString(),
      ...booking,
    };
    this.items.push(item);
    return { item, duplicate: false };
  }
  pull(limit = 20) {
    return this.items.filter((i) => i.status === "pending").slice(0, limit);
  }
  ack(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return false;
    item.status = "acked";
    item.ackedAt = new Date().toISOString();
    // Giữ tối đa 200 mục đã ack để chống trùng idempotency, bỏ mục cũ nhất.
    const acked = this.items.filter((i) => i.status === "acked");
    if (acked.length > 200) {
      const drop = new Set(acked.slice(0, acked.length - 200).map((i) => i.id));
      this.items = this.items.filter((i) => !drop.has(i.id));
    }
    return true;
  }
}
