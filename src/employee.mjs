import crypto from "node:crypto";
import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "./json-store.mjs";

// Web nhân viên SUMI: exe POS LAN là nguồn chính (nhân viên, ca, chấm công,
// lương). Exe đẩy ảnh chụp nhân viên lên cầu nối bằng khóa ingest; nhân viên
// đăng nhập web bằng đúng tài khoản app SUMI (passwordHash pbkdf2 như app,
// chỉ lưu phía máy chủ, không bao giờ trả ra). Yêu cầu từ web (đăng ký rảnh,
// xin nghỉ, đổi ca, báo hết nguyên liệu) vào hàng đợi cho exe kéo về nhập,
// exe ack kèm kiboId. Nhân viên chỉ xem dữ liệu của chính mình: không doanh
// thu, không giá vốn, không lương người khác.
//
// Lưu bền JSON nguyên tử vào dataFile (EMPLOYEE_DATA_FILE). Render gói free
// đĩa là tạm: khởi động lại có thể mất ảnh chụp + yêu cầu chưa kéo; exe đồng
// bộ lại ảnh chụp ở lần đẩy sau, nhưng yêu cầu web chưa ack thì mất. Mở quán
// thật cần Persistent Disk (/var/data) hoặc Postgres.

const str = (v, n) => String(v ?? "").slice(0, n);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const int = (v) => Math.round(num(v));
const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);

export const REQUEST_KINDS = ["off", "available", "swap", "report_stock"];
export const REQUEST_SCOPES = ["full", "lunch", "evening"];

export function validWorkDate(v) {
  const s = String(v ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
const timeOrEmpty = (v) => (/^\d{2}:\d{2}$/.test(String(v ?? "")) ? String(v) : "");
const isoOrNull = (v) => {
  const s = str(v, 40).trim();
  return s && !Number.isNaN(Date.parse(s)) ? s : null;
};

// passwordHash dạng app SUMI: pbkdf2$iterations$saltBase64$hashBase64
// (PBKDF2-HMAC-SHA256). Kiểm tra đúng như app: iterations 10.000–1.000.000.
export function validPasswordHash(v) {
  const parts = String(v ?? "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 1000000) return false;
  try {
    const salt = Buffer.from(parts[2], "base64");
    const hash = Buffer.from(parts[3], "base64");
    return salt.length >= 8 && salt.length <= 64 && hash.length >= 16 && hash.length <= 64;
  } catch { return false; }
}
export function verifyPassword(password, passwordHash) {
  if (!validPasswordHash(passwordHash)) return false;
  const [, iterText, saltB64, hashB64] = String(passwordHash).split("$");
  try {
    const want = Buffer.from(hashB64, "base64");
    const got = crypto.pbkdf2Sync(String(password ?? ""), Buffer.from(saltB64, "base64"),
      Number(iterText), want.length, "sha256");
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { return false; }
}
// Băm giả khi không có tài khoản để thời gian trả lời không lộ tài khoản có tồn tại hay không.
const DUMMY_HASH = "pbkdf2$100000$" +
  Buffer.alloc(16, 7).toString("base64") + "$" + Buffer.alloc(32, 9).toString("base64");

function sanitizeEmployee(e) {
  const staffId = str(e?.staffId, 80).trim();
  const username = str(e?.username, 80).trim();
  if (!staffId || !username) return null;
  return {
    staffId,
    username,
    displayName: str(e.displayName, 120).trim() || username,
    position: str(e.position, 80).trim(),
    employmentType: str(e.employmentType, 40).trim(),
    hourlyRate: Math.max(0, int(e.hourlyRate)),
    // Chỉ lưu phía máy chủ để kiểm tra đăng nhập, không bao giờ trả ra API.
    passwordHash: validPasswordHash(e.passwordHash) ? String(e.passwordHash) : "",
    schedules: arr(e.schedules, 400).map((s) => ({
      id: str(s?.id, 80),
      date: validWorkDate(s?.date) ? String(s.date) : "",
      start: timeOrEmpty(s?.start),
      end: timeOrEmpty(s?.end),
      breakMinutes: Math.min(1440, Math.max(0, int(s?.breakMinutes))),
      status: str(s?.status, 40),
      positionLabel: str(s?.positionLabel, 80),
      note: str(s?.note, 500),
    })).filter((s) => s.date),
    attendance: arr(e.attendance, 1000).map((a) => ({
      id: str(a?.id, 80),
      checkInAt: isoOrNull(a?.checkInAt),
      checkOutAt: isoOrNull(a?.checkOutAt),
      otMinutes: Math.max(0, int(a?.otMinutes)),
    })).filter((a) => a.checkInAt),
    payroll: arr(e.payroll, 60).map((p) => ({
      periodMonth: /^\d{4}-\d{2}$/.test(String(p?.periodMonth ?? "")) ? String(p.periodMonth) : "",
      status: str(p?.status, 40),
      workedMinutes: Math.max(0, int(p?.workedMinutes)),
      regularMinutes: Math.max(0, int(p?.regularMinutes)),
      nightMinutes: Math.max(0, int(p?.nightMinutes)),
      hourlyRate: Math.max(0, int(p?.hourlyRate)),
      additions: int(p?.additions),
      deductions: int(p?.deductions),
      advancesDeducted: int(p?.advancesDeducted),
      netSalary: int(p?.netSalary),
      paidAt: isoOrNull(p?.paidAt),
    })).filter((p) => p.periodMonth),
    advances: arr(e.advances, 200).map((a) => ({
      amount: int(a?.amount),
      advanceDate: validWorkDate(a?.advanceDate) ? String(a.advanceDate) : str(a?.advanceDate, 40),
      note: str(a?.note, 500),
    })).filter((a) => a.amount !== 0 || a.advanceDate),
    requests: arr(e.requests, 400).map((r) => ({
      id: str(r?.id, 80),
      externalId: str(r?.externalId, 80),
      kind: str(r?.kind, 40),
      workDate: validWorkDate(r?.workDate) ? String(r.workDate) : "",
      scope: REQUEST_SCOPES.includes(r?.scope) ? r.scope : str(r?.scope, 20),
      note: str(r?.note, 500),
      status: str(r?.status, 40) || "pending",
      decidedBy: str(r?.decidedBy, 80),
    })).filter((r) => r.id || r.externalId),
  };
}

export function sanitizeEmployeeSnapshot(input, now = () => Date.now()) {
  if (!input || typeof input !== "object" || !Array.isArray(input.employees)) {
    return { error: "invalid_snapshot" };
  }
  const seenStaff = new Set();
  const seenUser = new Set();
  const employees = [];
  for (const raw of input.employees.slice(0, 200)) {
    const e = sanitizeEmployee(raw);
    if (!e) continue;
    const userKey = e.username.toLowerCase();
    if (seenStaff.has(e.staffId) || seenUser.has(userKey)) continue;
    seenStaff.add(e.staffId); seenUser.add(userKey);
    employees.push(e);
  }
  const soldOut = [...new Set(arr(input.soldOut, 200).map((n) => str(n, 160).trim()).filter(Boolean))];
  return {
    snapshot: {
      syncedAt: isoOrNull(input.syncedAt) || new Date(now()).toISOString(),
      soldOut,
      employees,
    },
  };
}

export class EmployeeStore {
  constructor({ dataFile = "", now = () => Date.now() } = {}) {
    this.dataFile = dataFile;
    this.now = now;
    this.snapshot = null; // {syncedAt, soldOut, employees[] kèm passwordHash}
    this.webRequests = []; // {id,staffId,kind,workDate,scope,note,idempotencyKey,status,kiboId,createdAt,importedAt}
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded) {
      this.snapshot = loaded.data?.snapshot || null;
      this.webRequests = Array.isArray(loaded.data?.webRequests) ? loaded.data.webRequests : [];
      this.lastSavedAt = loaded.lastSavedAt;
      this.recoveredFromBackup = loaded.recoveredFromBackup;
    }
  }
  save() {
    if (!this.dataFile) return;
    this.lastSavedAt = writeJsonWithBackup(this.dataFile,
      { snapshot: this.snapshot, webRequests: this.webRequests }) || this.lastSavedAt;
  }
  storageStatus() {
    return storageStatus({
      dataFile: this.dataFile,
      hasData: Boolean(this.snapshot?.employees?.length || this.webRequests.length),
      lastSavedAt: this.lastSavedAt, recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  // Exe đẩy ảnh chụp mới thay ảnh cũ. Ảnh chụp rỗng nhân viên trong khi đang
  // có dữ liệu thì bỏ qua (exe lỗi/DB trống không được xóa sạch đăng nhập),
  // giống cách thực đơn rỗng bị bỏ qua.
  setSnapshot(input) {
    const { snapshot, error } = sanitizeEmployeeSnapshot(input, this.now);
    if (error) return { error };
    if (!snapshot.employees.length && this.snapshot?.employees?.length) {
      return {
        ok: true, ignored: true, reason: "empty_employees", unchanged: true,
        employeeCount: this.snapshot.employees.length, syncedAt: this.snapshot.syncedAt,
      };
    }
    this.snapshot = snapshot;
    this.save();
    return { ok: true, employeeCount: snapshot.employees.length, syncedAt: snapshot.syncedAt };
  }
  findByUsername(username) {
    const key = String(username ?? "").trim().toLowerCase();
    if (!key) return null;
    return this.snapshot?.employees.find((e) => e.username.toLowerCase() === key) || null;
  }
  findByStaffId(staffId) {
    return this.snapshot?.employees.find((e) => e.staffId === String(staffId ?? "")) || null;
  }
  // Đăng nhập bằng tài khoản app SUMI. Sai tài khoản/mật khẩu/chưa đồng bộ
  // đều trả null để máy chủ đáp lỗi chung, không lộ tài khoản nào tồn tại.
  login(username, password) {
    const e = this.findByUsername(username);
    const ok = verifyPassword(password, e?.passwordHash || DUMMY_HASH);
    if (!e || !e.passwordHash || !ok) return null;
    return { staffId: e.staffId, username: e.username, displayName: e.displayName, position: e.position };
  }
  // Dữ liệu của chính nhân viên đó. Yêu cầu gộp: bản trong ảnh chụp exe
  // (đã có quyết định duyệt) + yêu cầu web chưa được exe nhập; chống trùng
  // theo externalId/id/kiboId để một yêu cầu không hiện hai lần.
  me(staffId) {
    const e = this.findByStaffId(staffId);
    if (!e) return null;
    const snapshotRequests = e.requests.map((r) => ({ ...r, source: "app" }));
    const covered = new Set();
    for (const r of snapshotRequests) {
      if (r.id) covered.add(r.id);
      if (r.externalId) covered.add(r.externalId);
    }
    const webRequests = this.webRequests
      .filter((r) => r.staffId === e.staffId && !covered.has(r.id) && !(r.kiboId && covered.has(r.kiboId)))
      .map((r) => ({
        id: r.id, externalId: r.id, kind: r.kind, workDate: r.workDate, scope: r.scope,
        note: r.note, status: r.status, decidedBy: "", createdAt: r.createdAt, source: "web",
      }));
    const employee = JSON.parse(JSON.stringify({
      staffId: e.staffId, username: e.username, displayName: e.displayName,
      position: e.position, employmentType: e.employmentType, hourlyRate: e.hourlyRate,
      schedules: e.schedules, attendance: e.attendance, payroll: e.payroll,
      advances: e.advances, requests: [...snapshotRequests, ...webRequests],
    }));
    return {
      syncedAt: this.snapshot.syncedAt,
      soldOut: [...this.snapshot.soldOut],
      employee,
    };
  }
  createRequest(staffId, payload) {
    const e = this.findByStaffId(staffId);
    if (!e) return { error: "not_found" };
    const kind = String(payload?.kind ?? "");
    if (!REQUEST_KINDS.includes(kind)) return { error: "invalid_kind" };
    if (!validWorkDate(payload?.workDate)) return { error: "invalid_work_date" };
    const scope = payload?.scope == null || payload.scope === "" ? "full" : String(payload.scope);
    if (!REQUEST_SCOPES.includes(scope)) return { error: "invalid_scope" };
    const note = String(payload?.note ?? "").trim();
    if (note.length > 500) return { error: "note_too_long" };
    const idempotencyKey = str(payload?.idempotencyKey, 128).trim();
    if (!idempotencyKey) return { error: "missing_idempotency_key" };
    const dup = this.webRequests.find((r) => r.staffId === e.staffId && r.idempotencyKey === idempotencyKey);
    if (dup) return { ok: true, duplicate: true, id: dup.id, status: dup.status };
    const pending = this.webRequests.filter((r) => r.staffId === e.staffId && r.status === "pending").length;
    if (pending >= 50) return { error: "too_many_pending" };
    const item = {
      id: crypto.randomUUID(), staffId: e.staffId, kind, workDate: String(payload.workDate),
      scope, note, idempotencyKey, status: "pending", kiboId: "",
      createdAt: new Date(this.now()).toISOString(), importedAt: null,
    };
    this.webRequests.push(item);
    if (this.webRequests.length > 2000) {
      // Giữ mọi yêu cầu chưa nhập; cắt yêu cầu cũ nhất đã nhập trước.
      const keep = this.webRequests.filter((r) => r.status === "pending");
      const done = this.webRequests.filter((r) => r.status !== "pending").slice(-(2000 - keep.length));
      this.webRequests = [...done, ...keep].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    this.save();
    return { ok: true, duplicate: false, id: item.id, status: "pending" };
  }
  queue(limit = 100) {
    return this.webRequests.filter((r) => r.status === "pending").slice(0, limit)
      .map(({ id, staffId, kind, workDate, scope, note, createdAt }) =>
        ({ id, staffId, kind, workDate, scope, note, createdAt }));
  }
  // Exe đã nhập yêu cầu vào app (kiboId là mã trong exe). Yêu cầu rời hàng
  // đợi nhưng vẫn hiện trong me.requests với trạng thái imported cho tới khi
  // ảnh chụp exe mang bản đã duyệt về thay thế.
  ack(id, kiboId = "") {
    const item = this.webRequests.find((r) => r.id === String(id ?? ""));
    if (!item) return { error: "not_found" };
    if (item.status !== "pending") {
      return { ok: true, duplicate: true, id: item.id, status: item.status, kiboId: item.kiboId };
    }
    item.status = "imported";
    item.kiboId = str(kiboId, 80).trim();
    item.importedAt = new Date(this.now()).toISOString();
    this.save();
    return { ok: true, duplicate: false, id: item.id, status: "imported", kiboId: item.kiboId };
  }
}

// Token phiên nhân viên 12 giờ, ký HMAC bằng khóa ingest phía máy chủ.
export function signEmployeeToken(employee, secret, ttlMs = 12 * 60 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({
    staffId: employee.staffId, username: employee.username, exp: Date.now() + ttlMs,
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}
export function verifyEmployeeToken(token, secret) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig || !secret) return null;
  const want = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.staffId || !data.username || data.exp < Date.now()) return null;
    return { staffId: String(data.staffId), username: String(data.username), exp: data.exp };
  } catch { return null; }
}
