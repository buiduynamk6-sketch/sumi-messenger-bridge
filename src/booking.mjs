import crypto from "node:crypto";
import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "./json-store.mjs";

// Hàng đợi đặt bàn từ web SUMI và từ Messenger. App quán (exe POS) chủ
// động kéo về (outbound HTTPS) rồi ack, nên không cần mở app/exe ra
// Internet. tablePreference là khu vực/bàn khách mong muốn (ví dụ "Gần
// cửa sổ", "Bàn 3") — chỉ là mong muốn, quán xác nhận mới giữ được.
//
// Lưu bền JSON nguyên tử + .bak vào dataFile (BOOKING_DATA_FILE): hàng đợi
// chưa ack không mất khi tiến trình khởi động lại trên cùng một đĩa.
// Render gói free đĩa là tạm, triển khai lại vẫn có thể mất — xem README.
export function validateBooking(input) {
  const errors = [];
  const b = {
    date: String(input?.date || "").trim(),
    time: String(input?.time || "").trim(),
    people: String(input?.people || "").trim(),
    peopleExact: input?.peopleExact == null ? null : Math.floor(Number(input.peopleExact)),
    name: String(input?.name || "").trim().slice(0, 80),
    phone: String(input?.phone || "").trim().slice(0, 24),
    // Gmail/email tùy chọn: để trống được, điền thì phải đúng định dạng.
    email: String(input?.email || "").trim().toLowerCase().slice(0, 120),
    course: String(input?.course || "").trim().slice(0, 120),
    // Khu vực/bàn mong muốn: tùy chọn, tối đa 60 ký tự, bỏ ký tự điều khiển.
    tablePreference: String(input?.tablePreference || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 60),
    note: String(input?.note || "").trim().slice(0, 500),
    idempotencyKey: String(input?.idempotencyKey || "").trim().slice(0, 80),
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date)) errors.push("date");
  if (!/^\d{2}:\d{2}$/.test(b.time)) errors.push("time");
  if (!/^([1-9]|10|10\+)$/.test(b.people)) errors.push("people");
  // Nhóm hơn 10 bắt buộc số người chính xác 11–60 để quán ghép bàn.
  if (b.people === "10+" && !(b.peopleExact >= 11 && b.peopleExact <= 60)) errors.push("peopleExact");
  if (b.people !== "10+") b.peopleExact = null;
  if (b.name.length < 2) errors.push("name");
  if (!/^[+0-9][0-9 .()-]{7,}$/.test(b.phone)) errors.push("phone");
  // Ô này là Gmail: chỉ nhận @gmail.com, yahoo/khác bị chặn rõ ràng.
  if (b.email && !/^[^\s@]+@gmail\.com$/.test(b.email)) errors.push("email");
  return { booking: b, errors };
}

export class BookingQueue {
  constructor({ maxSize = 200, dataFile = "" } = {}) {
    this.items = [];
    this.maxSize = maxSize;
    this.dataFile = dataFile;
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded && Array.isArray(loaded.data?.items)) {
      this.items = loaded.data.items;
      this.lastSavedAt = loaded.lastSavedAt;
      this.recoveredFromBackup = loaded.recoveredFromBackup;
    }
  }
  save() {
    if (!this.dataFile) return;
    this.lastSavedAt = writeJsonWithBackup(this.dataFile, { items: this.items }) || this.lastSavedAt;
  }
  storageStatus() {
    return storageStatus({
      dataFile: this.dataFile,
      hasData: this.items.length > 0,
      lastSavedAt: this.lastSavedAt,
      recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  add(booking) {
    if (booking.idempotencyKey) {
      const existing = this.items.find((i) => i.idempotencyKey === booking.idempotencyKey);
      if (existing) return { item: existing, duplicate: true };
    }
    if (this.items.filter((i) => i.status === "pending").length >= this.maxSize) return { full: true };
    const { source, ...rest } = booking;
    const item = {
      id: crypto.randomUUID(),
      source: source === "messenger" ? "messenger" : "web",
      status: "pending",
      createdAt: new Date().toISOString(),
      tablePreference: "",
      email: "",
      ...rest,
    };
    this.items.push(item);
    this.save();
    return { item, duplicate: false };
  }
  findById(id) {
    return this.items.find((i) => i.id === id) || null;
  }
  // Ghi quyết định nhận/từ chối của quán + trạng thái gửi mail cho khách.
  recordDecision(id, { decision, reason = "", tableName = "", emailStatus = "", emailId = "" } = {}) {
    const item = this.findById(id);
    if (!item) return null;
    item.decision = decision;
    item.decisionReason = String(reason || "").slice(0, 200);
    item.decisionTableName = String(tableName || "").slice(0, 60);
    item.decisionAt = new Date().toISOString();
    if (emailStatus) item.emailStatus = emailStatus;
    if (emailId) item.emailId = emailId;
    this.save();
    return item;
  }
  pull(limit = 20) {
    return this.items.filter((i) => i.status === "pending").slice(0, limit);
  }
  ack(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return false;
    if (item.status !== "acked") {
      item.status = "acked";
      item.ackedAt = new Date().toISOString();
      // Giữ tối đa 200 mục đã ack để chống trùng idempotency, bỏ mục cũ nhất.
      const acked = this.items.filter((i) => i.status === "acked");
      if (acked.length > 200) {
        const drop = new Set(acked.slice(0, acked.length - 200).map((i) => i.id));
        this.items = this.items.filter((i) => !drop.has(i.id));
      }
      this.save();
    }
    return true;
  }
}
