import crypto from "node:crypto";
import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "./json-store.mjs";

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
  // Điểm tặng khi giới thiệu bạn thành công (cả người giới thiệu lẫn
  // người mới), cộng khi quán xác nhận đăng ký tại quầy.
  referralBonusPoints: 20,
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

// Mã thành viên / mã giới thiệu / mã voucher: bỏ ký tự dễ nhầm (0/O, 1/I/L).
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function randomCode(prefix, length = 6) {
  let out = prefix;
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
export function normalizeReferralCode(raw) {
  return String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
}

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), salt, 32).toString("hex");
}

export class LoyaltyStore {
  constructor({ dataFile = "", config = {} } = {}) {
    this.dataFile = dataFile;
    this.config = { ...DEFAULT_LOYALTY_CONFIG, ...config };
    this.members = new Map(); // phone -> {phone,name,pinSalt,pinHash,balance,lifetime,status,memberCode,referralCode,...}
    this.ledger = []; // {id,phone,type,points,invoiceId,reason,createdAt,reversedBy?,voucherCode?}
    this.events = new Map(); // idempotencyKey -> ledger id
    this.redeemQueue = []; // {id,phone,rewardId,points,status,voucherCode?,createdAt,decidedAt,reason}
    this.registerQueue = []; // đăng ký web chờ quán xác nhận tại quầy, không chứa PIN
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded) {
      const raw = loaded.data || {};
      for (const m of raw.members || []) this.members.set(m.phone, m);
      this.ledger = raw.ledger || [];
      this.events = new Map(raw.events || []);
      this.redeemQueue = raw.redeemQueue || [];
      this.registerQueue = raw.registerQueue || [];
      this.lastSavedAt = loaded.lastSavedAt;
      this.recoveredFromBackup = loaded.recoveredFromBackup;
    }
    // Thành viên cũ (trước khi có mã) được cấp mã thành viên + mã giới thiệu.
    let codesAdded = false;
    for (const m of this.members.values()) {
      if (!m.status) m.status = "active";
      if (this.ensureCodes(m)) codesAdded = true;
    }
    if (codesAdded) this.save();
  }
  save() {
    if (!this.dataFile) return;
    this.lastSavedAt = writeJsonWithBackup(this.dataFile, {
      members: [...this.members.values()],
      ledger: this.ledger,
      events: [...this.events.entries()],
      redeemQueue: this.redeemQueue,
      registerQueue: this.registerQueue,
    }) || this.lastSavedAt;
  }
  storageStatus() {
    return storageStatus({
      dataFile: this.dataFile,
      hasData: this.members.size > 0 || this.ledger.length > 0,
      lastSavedAt: this.lastSavedAt,
      recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  // Cấp mã thành viên + mã giới thiệu riêng, không trùng với thành viên khác.
  ensureCodes(m) {
    let changed = false;
    const taken = (field, code) => [...this.members.values()].some((x) => x !== m && x[field] === code);
    if (!m.memberCode) {
      do { m.memberCode = randomCode("SUMI-"); } while (taken("memberCode", m.memberCode));
      changed = true;
    }
    if (!m.referralCode) {
      do { m.referralCode = randomCode("SUMI-GT-"); } while (taken("referralCode", m.referralCode));
      changed = true;
    }
    return changed;
  }
  findByReferralCode(code) {
    const wanted = normalizeReferralCode(code);
    if (!wanted) return null;
    return [...this.members.values()].find((m) => m.referralCode === wanted) || null;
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
      m = { phone, name: String(name).slice(0, 80), pinSalt: "", pinHash: "", balance: 0, lifetime: 0, status: "active", createdAt: new Date().toISOString() };
      this.members.set(phone, m);
    }
    if (name) m.name = String(name).slice(0, 80);
    if (pin) { m.pinSalt = crypto.randomBytes(16).toString("hex"); m.pinHash = hashPin(pin, m.pinSalt); }
    // App quán đồng bộ thành viên này nghĩa là quán đã biết khách: thành
    // viên đang chờ xác nhận chuyển thành chính thức (điểm giới thiệu chỉ
    // cộng qua ack đăng ký, không cộng ở đây để tránh cộng hai đường).
    if (m.status === "pending") m.status = "active";
    this.ensureCodes(m);
    this.save();
    return { ok: true, phone, hasPin: Boolean(m.pinHash), status: m.status, memberCode: m.memberCode, referralCode: m.referralCode };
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
    if (m.phone && this.ensureCodes(m)) this.save();
    const myRedeems = this.redeemQueue.filter((r) => r.phone === m.phone).slice(-20).reverse();
    return {
      phone: m.phone, name: m.name, balance: m.balance,
      available: Math.max(0, m.balance - hold), pendingHold: hold,
      lifetime: m.lifetime, tier: this.tierFor(m.lifetime),
      status: m.status || "active",
      memberCode: m.memberCode || "", referralCode: m.referralCode || "",
      // Danh mục voucher đổi được bằng điểm (xin đổi -> quán duyệt -> mã voucher).
      rewards: this.config.rewards.map((r) => ({ ...r, affordable: m.balance - hold >= r.points })),
      // Voucher đã được duyệt, kèm mã để đưa nhân viên tại quán.
      vouchers: myRedeems.filter((r) => r.status === "approved" && r.voucherCode)
        .map((r) => ({ voucherCode: r.voucherCode, rewardId: r.rewardId, rewardName: r.rewardName, points: r.points, status: r.status, createdAt: r.createdAt, decidedAt: r.decidedAt || null })),
      // Trạng thái các yêu cầu đổi điểm gần nhất (chờ duyệt / đã duyệt / bị từ chối).
      redeemRequests: myRedeems
        .map((r) => ({ id: r.id, rewardId: r.rewardId, rewardName: r.rewardName, points: r.points, status: r.status, voucherCode: r.voucherCode || "", reason: r.reason || "", createdAt: r.createdAt, decidedAt: r.decidedAt || null })),
      history: this.ledger.filter((l) => l.phone === m.phone).slice(-30).reverse()
        .map(({ type, points, invoiceId, reason, createdAt, voucherCode }) => ({ type, points, invoiceId, reason, createdAt, voucherCode: voucherCode || "" })),
      config: { earnVndPerPoint: this.config.earnVndPerPoint, redeemPointValueVnd: this.config.redeemPointValueVnd, referralBonusPoints: this.config.referralBonusPoints, draft: this.config.draft },
    };
  }
  // Khách tự đăng ký trên web bằng số điện thoại + PIN tự đặt (quán chưa
  // dùng mã xác minh qua tin nhắn). Thành viên ở trạng thái pending, quán
  // xác nhận tại quầy lần đầu (exe kéo register-queue rồi ack) mới active
  // và mới cộng điểm giới thiệu. Trùng số đã có thì báo lỗi rõ ràng,
  // không lộ PIN hay thông tin của chủ số cũ.
  registerMember({ phone, name = "", pin = "", referralCode = "" } = {}) {
    phone = normalizePhone(phone);
    name = String(name || "").trim().slice(0, 80);
    if (!validPhone(phone)) return { error: "invalid_phone" };
    if (name.length < 2) return { error: "invalid_name" };
    if (!/^\d{4,6}$/.test(String(pin))) return { error: "invalid_pin" };
    if (this.members.has(phone)) return { error: "phone_already_registered" };
    const refCode = normalizeReferralCode(referralCode);
    let referrer = null;
    if (refCode) {
      referrer = this.findByReferralCode(refCode);
      if (!referrer || (referrer.status || "active") !== "active") return { error: "invalid_referral_code" };
    }
    const m = {
      phone, name, pinSalt: crypto.randomBytes(16).toString("hex"), pinHash: "",
      balance: 0, lifetime: 0, status: "pending", registeredVia: "web",
      referredByCode: referrer ? referrer.referralCode : "",
      createdAt: new Date().toISOString(),
    };
    m.pinHash = hashPin(pin, m.pinSalt);
    this.members.set(phone, m);
    this.ensureCodes(m);
    const item = {
      id: crypto.randomUUID(), phone, name, memberCode: m.memberCode,
      referralCode: m.referralCode, referredByCode: m.referredByCode,
      status: "pending", createdAt: m.createdAt,
    };
    this.registerQueue.push(item);
    this.save();
    return {
      ok: true, id: item.id, status: "pending", phone, name,
      memberCode: m.memberCode, referralCode: m.referralCode,
      referralBonusPoints: referrer ? this.config.referralBonusPoints : 0,
    };
  }
  pullRegisterQueue(limit = 20) {
    return this.registerQueue.filter((r) => r.status === "pending").slice(0, limit);
  }
  // Exe xác nhận đăng ký tại quầy. Duyệt: thành viên active; có mã giới
  // thiệu hợp lệ thì người giới thiệu +20 và người mới +20, ghi lịch sử,
  // chống cộng trùng theo mã đăng ký (ack lại không cộng lần hai).
  ackRegister(id, { approved = true, reason = "" } = {}) {
    const item = this.registerQueue.find((r) => r.id === String(id ?? ""));
    if (!item) return { error: "not_found" };
    if (item.status !== "pending") return { ok: true, duplicate: true, status: item.status, id: item.id };
    const m = this.members.get(item.phone);
    item.decidedAt = new Date().toISOString();
    item.reason = String(reason).slice(0, 200);
    if (!approved) {
      item.status = "rejected";
      if (m && m.status === "pending") m.status = "rejected";
      this.save();
      return { ok: true, duplicate: false, status: "rejected", id: item.id };
    }
    const bonus = this.config.referralBonusPoints;
    let referral = null;
    const referrer = item.referredByCode ? this.findByReferralCode(item.referredByCode) : null;
    if (m && referrer && referrer.phone !== m.phone && bonus > 0) {
      const forNew = this.applyEvent({
        type: "adjust", phone: m.phone, points: bonus,
        invoiceId: `register:${item.id}:new`, idempotencyKey: `referral:${item.id}:new`,
        reason: "Điểm tặng đăng ký qua mã giới thiệu của bạn",
      });
      const forReferrer = this.applyEvent({
        type: "adjust", phone: referrer.phone, points: bonus,
        invoiceId: `register:${item.id}:referrer`, idempotencyKey: `referral:${item.id}:referrer`,
        reason: "Điểm tặng giới thiệu bạn tới SUMI",
      });
      referral = { bonusPoints: bonus, newMemberBalance: forNew.balance, referrerBalance: forReferrer.balance };
    }
    item.status = "approved";
    if (m) m.status = "active";
    this.save();
    return { ok: true, duplicate: false, status: "approved", id: item.id, phone: item.phone, memberCode: item.memberCode, referral };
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
      ...(ev.voucherCode ? { voucherCode: String(ev.voucherCode).slice(0, 40) } : {}),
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
    if ((m.status || "active") !== "active") return { error: "member_pending" };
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
  ackRedeem(id, { approved, reason = "", voucherCode = "" } = {}) {
    const item = this.redeemQueue.find((r) => r.id === id);
    if (!item) return { error: "not_found" };
    if (item.status !== "pending") return { ok: true, duplicate: true, status: item.status, voucherCode: item.voucherCode || "" };
    item.decidedAt = new Date().toISOString();
    item.reason = String(reason).slice(0, 200);
    if (!approved) { item.status = "rejected"; this.save(); return { ok: true, status: "rejected" }; }
    const m = this.members.get(item.phone);
    if (!m || m.balance < item.points) { item.status = "rejected"; item.reason = "insufficient_points"; this.save(); return { ok: true, status: "rejected" }; }
    item.status = "approved";
    // Voucher có mã riêng để khách đưa nhân viên tại quán; mã nằm trong
    // lịch sử điểm và trạng thái yêu cầu đổi.
    if (!item.voucherCode) {
      // Ưu tiên mã voucher exe cấp (quầy tra đúng mã khách đưa), chưa có
      // mới tự sinh phía cầu nối.
      const fromExe = String(voucherCode || "").trim().slice(0, 40);
      const taken = new Set(this.redeemQueue.map((r) => r.voucherCode).filter(Boolean));
      if (fromExe && !taken.has(fromExe)) item.voucherCode = fromExe;
      else do { item.voucherCode = randomCode("SUMI-VC-"); } while (taken.has(item.voucherCode));
    }
    // Trừ qua applyEvent để chống trùng theo mã yêu cầu đổi.
    const r = this.applyEvent({
      type: "redeem", phone: item.phone, points: item.points,
      invoiceId: `web-redeem:${item.id}`, idempotencyKey: `redeem:${item.id}`,
      reason: `Đổi điểm trên web: ${item.rewardName}`, voucherCode: item.voucherCode,
    });
    this.save();
    return { ok: true, status: "approved", balance: r.balance, voucherCode: item.voucherCode };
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
