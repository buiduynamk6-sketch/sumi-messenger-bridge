import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Tích điểm SUMI: app SUMI MANAGEMENT là nguồn chính (sổ điểm trong app).
// Cầu nối giữ bản sao để web tra điểm khi app quán tắt, và hàng đợi yêu cầu
// đổi điểm từ web để app kéo về duyệt. Mọi sự kiện chống trùng bằng
// idempotencyKey (mã hóa đơn + loại sự kiện) nên gửi lại không cộng hai lần.
//
// Lưu bền: ghi JSON nguyên tử (ghi file tạm rồi đổi tên) vào dataFile.
// Trên Render gói free, đĩa là tạm: khởi động lại có thể mất file này.
// Trước khi mở quán thật phải gắn Render Persistent Disk hoặc Postgres,
// hoặc coi app là nguồn chính và đồng bộ lại toàn bộ khi cầu nối trống.

export const DEFAULT_LOYALTY_CONFIG = {
  // DỰ KIẾN, chờ Nam duyệt: 10.000đ = 1 điểm, 1 điểm đổi được 500đ
  // (hoàn khoảng 5% giá trị bữa ăn). Chỉnh bằng biến môi trường.
  earnVndPerPoint: 10000,
  redeemPointValueVnd: 500,
  draft: true,
  tiers: [
    { name: "Than", minLifetimePoints: 0 },
    { name: "Than Hồng", minLifetimePoints: 500 },
    { name: "Than Vàng", minLifetimePoints: 1500 },
  ],
  rewards: [
    { id: "nuoc", name: "Một ly nước uống", points: 50 },
    { id: "mon-an-kem", name: "Một món ăn kèm", points: 100 },
    { id: "trang-mieng", name: "Một phần tráng miệng", points: 100 },
    { id: "giam-50k", name: "Giảm 50.000đ hóa đơn", points: 100 },
  ],
};

export function normalizePhone(raw) {
  let p = String(raw || "").replace(/[^0-9+]/g, "");
  if (p.startsWith("+84")) p = "0" + p.slice(3);
  if (p.startsWith("84") && p.length === 11) p = "0" + p.slice(2);
  return p;
}
export function validPhone(p) { return /^0\d{9}$/.test(p); }

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), salt, 32).toString("hex");
}

export class LoyaltyStore {
  constructor({ dataFile = "", config = {} } = {}) {
    this.dataFile = dataFile;
    this.config = { ...DEFAULT_LOYALTY_CONFIG, ...config };
    this.members = new Map(); // phone -> {phone,name,pinSalt,pinHash,balance,lifetime,createdAt}
    this.ledger = []; // {id,phone,type,points,invoiceId,reason,createdAt,reversedBy?}
    this.events = new Map(); // idempotencyKey -> ledger id
    this.redeemQueue = []; // {id,phone,rewardId,points,status,createdAt,decidedAt,reason}
    if (dataFile && fs.existsSync(dataFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(dataFile, "utf8"));
        for (const m of raw.members || []) this.members.set(m.phone, m);
        this.ledger = raw.ledger || [];
        this.events = new Map(raw.events || []);
        this.redeemQueue = raw.redeemQueue || [];
      } catch { /* file hỏng: bắt đầu trống, app đồng bộ lại */ }
    }
  }
  save() {
    if (!this.dataFile) return;
    fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
    const tmp = this.dataFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({
      members: [...this.members.values()],
      ledger: this.ledger,
      events: [...this.events.entries()],
      redeemQueue: this.redeemQueue,
    }));
    fs.renameSync(tmp, this.dataFile);
  }
  tierFor(lifetime) {
    let tier = this.config.tiers[0];
    for (const t of this.config.tiers) if (lifetime >= t.minLifetimePoints) tier = t;
    return tier.name;
  }
  // App tạo/cập nhật khách + đặt PIN tra điểm (khách đặt tại quán).
  upsertMember({ phone, name = "", pin = "" }) {
    phone = normalizePhone(phone);
    if (!validPhone(phone)) return { error: "invalid_phone" };
    if (pin && !/^\d{4,6}$/.test(String(pin))) return { error: "invalid_pin" };
    let m = this.members.get(phone);
    if (!m) {
      m = { phone, name: String(name).slice(0, 80), pinSalt: "", pinHash: "", balance: 0, lifetime: 0, createdAt: new Date().toISOString() };
      this.members.set(phone, m);
    }
    if (name) m.name = String(name).slice(0, 80);
    if (pin) { m.pinSalt = crypto.randomBytes(16).toString("hex"); m.pinHash = hashPin(pin, m.pinSalt); }
    this.save();
    return { ok: true, phone, hasPin: Boolean(m.pinHash) };
  }
  verifyPin(phone, pin) {
    const m = this.members.get(normalizePhone(phone));
    if (!m || !m.pinHash || !pin) return null;
    const got = Buffer.from(hashPin(pin, m.pinSalt), "hex");
    const want = Buffer.from(m.pinHash, "hex");
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    return m;
  }
  pendingHold(phone) {
    return this.redeemQueue.filter((r) => r.phone === phone && r.status === "pending")
      .reduce((s, r) => s + r.points, 0);
  }
  publicView(m) {
    const hold = this.pendingHold(m.phone);
    return {
      phone: m.phone, name: m.name, balance: m.balance,
      available: Math.max(0, m.balance - hold), pendingHold: hold,
      lifetime: m.lifetime, tier: this.tierFor(m.lifetime),
      rewards: this.config.rewards.map((r) => ({ ...r, affordable: m.balance - hold >= r.points })),
      history: this.ledger.filter((l) => l.phone === m.phone).slice(-30).reverse()
        .map(({ type, points, invoiceId, reason, createdAt }) => ({ type, points, invoiceId, reason, createdAt })),
      config: { earnVndPerPoint: this.config.earnVndPerPoint, redeemPointValueVnd: this.config.redeemPointValueVnd, draft: this.config.draft },
    };
  }
  // Sự kiện từ app: earn | redeem | reverse | adjust.
  // earn: amountVnd -> điểm theo cấu hình (hoặc points app đã tính).
  // redeem: points trừ. reverse: đảo sự kiện gốc theo invoiceId gốc.
  applyEvent(ev) {
    const phone = normalizePhone(ev?.phone);
    const type = String(ev?.type || "");
    const invoiceId = String(ev?.invoiceId || "").slice(0, 80);
    if (!validPhone(phone)) return { error: "invalid_phone" };
    if (!["earn", "redeem", "reverse", "adjust"].includes(type)) return { error: "invalid_type" };
    if (!invoiceId) return { error: "missing_invoice" };
    const key = String(ev.idempotencyKey || `${type}:${invoiceId}`);
    if (this.events.has(key)) return { ok: true, duplicate: true, balance: this.members.get(phone)?.balance ?? 0 };
    let m = this.members.get(phone);
    if (!m) { this.upsertMember({ phone, name: ev.name || "" }); m = this.members.get(phone); }

    let points = 0;
    if (type === "earn") {
      points = Number.isFinite(ev.points) ? Math.floor(ev.points)
        : Math.floor(Number(ev.amountVnd || 0) / this.config.earnVndPerPoint);
      if (points <= 0) return { error: "no_points" };
    } else if (type === "redeem") {
      points = -Math.abs(Math.floor(Number(ev.points || 0)));
      if (!points) return { error: "no_points" };
      if (m.balance + points < 0) return { error: "insufficient_points" };
    } else if (type === "adjust") {
      points = Math.floor(Number(ev.points || 0));
      if (!points) return { error: "no_points" };
      if (m.balance + points < 0) return { error: "insufficient_points" };
    } else { // reverse
      const orig = this.ledger.find((l) => l.invoiceId === invoiceId && l.phone === phone && l.type !== "reverse" && !l.reversedBy);
      if (!orig) return { error: "original_not_found" };
      points = -orig.points;
      orig.reversedBy = key;
      if (orig.type === "earn") m.lifetime = Math.max(0, m.lifetime - orig.points);
    }
    m.balance += points;
    if (type === "earn") m.lifetime += points;
    const entry = {
      id: crypto.randomUUID(), phone, type, points, invoiceId,
      reason: String(ev.reason || "").slice(0, 200), createdAt: new Date().toISOString(),
    };
    this.ledger.push(entry);
    this.events.set(key, entry.id);
    this.save();
    return { ok: true, duplicate: false, points, balance: m.balance, tier: this.tierFor(m.lifetime) };
  }
  // Khách trên web xin đổi điểm -> hàng đợi, giữ điểm tạm (hold),
  // app kéo về duyệt rồi ack mới trừ thật.
  requestRedeem(phone, rewardId) {
    const m = this.members.get(normalizePhone(phone));
    if (!m) return { error: "not_found" };
    const reward = this.config.rewards.find((r) => r.id === rewardId);
    if (!reward) return { error: "invalid_reward" };
    if (m.balance - this.pendingHold(m.phone) < reward.points) return { error: "insufficient_points" };
    const item = {
      id: crypto.randomUUID(), phone: m.phone, rewardId, rewardName: reward.name,
      points: reward.points, status: "pending", createdAt: new Date().toISOString(),
    };
    this.redeemQueue.push(item);
    this.save();
    return { ok: true, id: item.id, status: "pending" };
  }
  pullRedeemQueue(limit = 20) {
    return this.redeemQueue.filter((r) => r.status === "pending").slice(0, limit);
  }
  ackRedeem(id, { approved, reason = "" } = {}) {
    const item = this.redeemQueue.find((r) => r.id === id);
    if (!item) return { error: "not_found" };
    if (item.status !== "pending") return { ok: true, duplicate: true, status: item.status };
    item.decidedAt = new Date().toISOString();
    item.reason = String(reason).slice(0, 200);
    if (!approved) { item.status = "rejected"; this.save(); return { ok: true, status: "rejected" }; }
    const m = this.members.get(item.phone);
    if (!m || m.balance < item.points) { item.status = "rejected"; item.reason = "insufficient_points"; this.save(); return { ok: true, status: "rejected" }; }
    item.status = "approved";
    // Trừ qua applyEvent để chống trùng theo mã yêu cầu đổi.
    const r = this.applyEvent({
      type: "redeem", phone: item.phone, points: item.points,
      invoiceId: `web-redeem:${item.id}`, idempotencyKey: `redeem:${item.id}`,
      reason: `Đổi điểm trên web: ${item.rewardName}`,
    });
    this.save();
    return { ok: true, status: "approved", balance: r.balance };
  }
}

// Token phiên tra điểm 15 phút, ký HMAC bằng khóa ingest phía máy chủ.
export function signLookupToken(phone, secret, ttlMs = 15 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({ phone, exp: Date.now() + ttlMs })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}
export function verifyLookupToken(token, secret) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig || !secret) return null;
  const want = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.phone || data.exp < Date.now()) return null;
    return data.phone;
  } catch { return null; }
}
