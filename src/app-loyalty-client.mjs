import fs from "node:fs";
import path from "node:path";

// Phía app quán (SUMI MANAGEMENT / bản exe): hộp thư đi bền trên đĩa.
// Thanh toán xong ghi sự kiện vào hộp thư đi trước, gửi sau; mất mạng thì
// sự kiện nằm chờ, có mạng gửi tiếp. Cầu nối chống trùng theo
// idempotencyKey nên gửi lại không cộng điểm hai lần.
export class LoyaltyOutbox {
  constructor({ file, baseUrl, ingestKey, fetchImpl = fetch }) {
    this.file = file; this.baseUrl = String(baseUrl || "").replace(/\/$/, "");
    this.ingestKey = ingestKey; this.fetch = fetchImpl;
    this.items = [];
    if (file && fs.existsSync(file)) {
      try { this.items = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.items = []; }
    }
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.items));
    fs.renameSync(tmp, this.file);
  }
  enqueue(event) {
    const key = event.idempotencyKey || `${event.type}:${event.invoiceId}`;
    if (this.items.some((i) => i.idempotencyKey === key)) return { duplicate: true };
    this.items.push({ ...event, idempotencyKey: key, queuedAt: new Date().toISOString() });
    this.save();
    return { queued: true, pending: this.items.length };
  }
  async flush() {
    let sent = 0;
    while (this.items.length) {
      const item = this.items[0];
      let res;
      try {
        res = await this.fetch(`${this.baseUrl}/loyalty/events`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-sumi-ingest-key": this.ingestKey },
          body: JSON.stringify(item),
        });
      } catch { break; } // mất mạng: giữ nguyên hàng đợi
      if (!res.ok) break; // cầu nối từ chối: giữ lại để xem, không mất sự kiện
      this.items.shift(); sent++; this.save();
    }
    return { sent, pending: this.items.length };
  }
  async pullRedeemQueue() {
    const res = await this.fetch(`${this.baseUrl}/loyalty/queue`, {
      headers: { "x-sumi-ingest-key": this.ingestKey },
    });
    if (!res.ok) throw new Error(`queue_${res.status}`);
    return (await res.json()).items || [];
  }
  async ackRedeem(id, approved, reason = "") {
    const res = await this.fetch(`${this.baseUrl}/loyalty/ack`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-sumi-ingest-key": this.ingestKey },
      body: JSON.stringify({ id, approved, reason }),
    });
    if (!res.ok) throw new Error(`ack_${res.status}`);
    return res.json();
  }
}
