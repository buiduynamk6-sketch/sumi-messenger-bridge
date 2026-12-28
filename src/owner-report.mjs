import crypto from "node:crypto";
import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "./json-store.mjs";

// Khu web riêng chủ quán: POS LAN kết ca mỗi ngày đóng gói báo cáo đẩy lên
// cầu nối, ở nhà mở /owner đăng nhập bằng mã riêng mới xem được. Không link
// trên web khách, không công khai: mọi đường đọc báo cáo bắt buộc token
// phiên chủ quán, đăng nhập sai bị giới hạn lượt thử.
//
// Dữ liệu nhạy cảm (doanh thu, hóa đơn, lương/giờ công) chỉ Chủ quán + Vợ
// chủ quán: phía app chỉ hai vai đó kết ca/đẩy được; phía cầu nối chỉ ai có
// mã riêng chủ quán (OWNER_ACCESS_CODE, đặt trên Render, không nằm trong mã
// nguồn/chat) mới xem được. Mã riêng chưa đặt thì khu chủ quán khóa hẳn.
//
// Lưu bền JSON nguyên tử vào dataFile. Render gói free đĩa là tạm: khởi
// động lại có thể mất báo cáo đã đẩy (app còn bản gốc và hộp thư đi, đẩy lại
// chống trùng theo reportId). Mở quán thật cần Persistent Disk/Postgres.
const str = (v, n) => String(v ?? "").slice(0, n);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);

export function sanitizeOwnerReport(input) {
  const reportId = str(input?.reportId, 80).trim();
  const bizDate = str(input?.bizDate, 10).trim();
  if (!reportId) return { error: "missing_report_id" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bizDate)) return { error: "invalid_biz_date" };
  const s = input?.summary && typeof input.summary === "object" ? input.summary : {};
  const summary = {};
  for (const k of ["revenue", "invoiceCount", "cash", "transfer", "card",
    "voidCount", "voidAmount", "refundCount", "refundAmount",
    "guestCount", "tableTurns", "pointsEarned", "pointsRedeemed"]) {
    summary[k] = Math.round(num(s[k]));
  }
  const inv = input?.inventory && typeof input.inventory === "object" ? input.inventory : {};
  const res = input?.reservations && typeof input.reservations === "object" ? input.reservations : {};
  return {
    report: {
      reportId,
      bizDate,
      shiftLabel: str(input.shiftLabel, 80),
      closedBy: str(input.closedBy, 80),
      closedAt: str(input.closedAt, 40),
      note: str(input.note, 1000),
      summary,
      topItems: arr(input.topItems, 50).map((i) => ({
        name: str(i?.name, 160), qty: num(i?.qty), amount: Math.round(num(i?.amount)),
      })).filter((i) => i.name),
      invoices: arr(input.invoices, 500).map((i) => ({
        code: str(i?.code, 40),
        tableNames: arr(i?.tableNames, 10).map((n) => str(n, 60)),
        total: Math.round(num(i?.total)),
        paymentMethod: str(i?.paymentMethod, 40),
        status: str(i?.status, 40),
        closedAt: str(i?.closedAt, 40),
      })),
      inventory: {
        lowStock: arr(inv.lowStock, 100).map((i) => ({
          name: str(i?.name, 160), qty: num(i?.qty), unit: str(i?.unit, 40),
        })).filter((i) => i.name),
        soldOut: arr(inv.soldOut, 100).map((n) => str(n, 160)).filter(Boolean),
      },
      reservations: {
        total: Math.round(num(res.total)), confirmed: Math.round(num(res.confirmed)),
        cancelled: Math.round(num(res.cancelled)), noShow: Math.round(num(res.noShow)),
      },
      staff: arr(input.staff, 100).map((i) => ({
        name: str(i?.name, 80), hours: num(i?.hours), shifts: Math.round(num(i?.shifts)),
      })).filter((i) => i.name),
    },
  };
}

export class OwnerReportStore {
  constructor({ dataFile = "", now = () => Date.now() } = {}) {
    this.dataFile = dataFile;
    this.now = now;
    this.reports = new Map(); // reportId -> {...report, receivedAt}
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded) {
      for (const r of loaded.data?.reports || []) this.reports.set(r.reportId, r);
      this.lastSavedAt = loaded.lastSavedAt;
      this.recoveredFromBackup = loaded.recoveredFromBackup;
    }
  }
  save() {
    if (!this.dataFile) return;
    this.lastSavedAt = writeJsonWithBackup(this.dataFile,
      { reports: [...this.reports.values()] }) || this.lastSavedAt;
  }
  storageStatus() {
    return storageStatus({
      dataFile: this.dataFile, hasData: this.reports.size > 0,
      lastSavedAt: this.lastSavedAt, recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  // App đẩy báo cáo kết ca; đẩy lại cùng reportId là trùng, không nhân đôi.
  // Cùng ngày kết ca lại (reportId mới) thì giữ cả hai, bản mới nhất là bản
  // hiện hành của ngày đó khi liệt kê.
  add(input) {
    const { report, error } = sanitizeOwnerReport(input);
    if (error) return { error };
    if (this.reports.has(report.reportId)) {
      return { ok: true, duplicate: true, reportId: report.reportId, bizDate: report.bizDate };
    }
    const stored = { ...report, receivedAt: new Date(this.now()).toISOString() };
    this.reports.set(report.reportId, stored);
    // Giữ tối đa 400 báo cáo gần nhất (hơn một năm kết ca hằng ngày).
    if (this.reports.size > 400) {
      const sorted = [...this.reports.values()].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      for (const old of sorted.slice(0, this.reports.size - 400)) this.reports.delete(old.reportId);
    }
    this.save();
    return { ok: true, duplicate: false, reportId: report.reportId, bizDate: report.bizDate };
  }
  list() {
    return [...this.reports.values()]
      .sort((a, b) => b.bizDate.localeCompare(a.bizDate) || b.receivedAt.localeCompare(a.receivedAt))
      .map(({ reportId, bizDate, shiftLabel, closedBy, closedAt, receivedAt, summary }) =>
        ({ reportId, bizDate, shiftLabel, closedBy, closedAt, receivedAt, summary }));
  }
  get(reportId) {
    return this.reports.get(String(reportId)) || null;
  }
}

// Token phiên chủ quán 12 giờ, ký HMAC bằng khóa ingest phía máy chủ.
export function signOwnerToken(secret, ttlMs = 12 * 60 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({ role: "owner", exp: Date.now() + ttlMs })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}
export function verifyOwnerToken(token, secret) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig || !secret) return false;
  const want = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return data.role === "owner" && data.exp >= Date.now();
  } catch { return false; }
}
export function ownerCodeMatches(given, expected) {
  if (!expected || !given) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
