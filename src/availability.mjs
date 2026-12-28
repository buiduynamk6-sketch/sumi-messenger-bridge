import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "./json-store.mjs";

// Lịch trống đặt bàn: app quán (exe POS) là nguồn sự thật duy nhất về
// bàn còn/hết. Exe đẩy ảnh chụp lịch trống lên đây mỗi lần đồng bộ
// (POST /booking/availability, khóa ingest), web khách đọc công khai
// (GET /booking/availability) để hiện khung giờ còn đặt được, giờ hết
// bàn thì mờ/khóa kiểu Tabelog.
//
// Chưa có ảnh chụp nào (exe chưa đẩy) thì GET trả synced:false,
// status:"not_synced" — web phải ghi rõ "chưa đồng bộ lịch trống thật,
// giờ dưới đây là giờ dự kiến, quán xác nhận lại", TUYỆT ĐỐI không bịa
// còn bàn. Ảnh chụp quá cũ (>12 giờ) trả stale:true để web cảnh báo.
//
// Đặt bàn qua web CHỈ buổi tối (Nam chốt 28/12/2026): buổi trưa quán
// chỉ nhận đặt qua điện thoại. Khung tối mặc định 17:00–21:00 là giờ
// nhận khách DỰ KIẾN trước khai trương; exe đẩy eveningStart/eveningEnd
// trong ảnh chụp thì khung đó thắng. POST /booking (web) ngoài khung
// tối bị từ chối 422 time_evening_only.

export const DEFAULT_EVENING = { start: "17:00", end: "21:00" };
export const STALE_AFTER_MS = 12 * 3600 * 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const STATUSES = new Set(["available", "full", "closed"]);

function validDate(s) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const clampInt = (v, lo, hi) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
};

export function sanitizeAvailabilitySnapshot(input) {
  const eveningStart = TIME_RE.test(String(input?.eveningStart || "")) ? String(input.eveningStart) : DEFAULT_EVENING.start;
  const eveningEnd = TIME_RE.test(String(input?.eveningEnd || "")) && String(input.eveningEnd) > eveningStart
    ? String(input.eveningEnd) : DEFAULT_EVENING.end;
  const daysIn = Array.isArray(input?.days) ? input.days.slice(0, 92) : [];
  const byDate = new Map();
  for (const d of daysIn) {
    const date = String(d?.date || "").trim();
    if (!validDate(date)) continue;
    const slotsIn = Array.isArray(d?.slots) ? d.slots.slice(0, 48) : [];
    const byTime = new Map();
    for (const s of slotsIn) {
      const time = String(s?.time || "").trim();
      if (!TIME_RE.test(time)) continue;
      const tablesLeft = s?.tablesLeft == null ? null : clampInt(s.tablesLeft, 0, 50);
      let status = STATUSES.has(s?.status) ? s.status : null;
      if (!status) status = tablesLeft != null ? (tablesLeft > 0 ? "available" : "full") : "available";
      if (status === "available" && tablesLeft === 0) status = "full";
      byTime.set(time, {
        time,
        status,
        tablesLeft,
        maxPeople: s?.maxPeople == null ? null : clampInt(s.maxPeople, 1, 200),
      });
    }
    byDate.set(date, {
      date,
      closed: Boolean(d?.closed),
      note: String(d?.note || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 160),
      slots: [...byTime.values()].sort((a, b) => a.time.localeCompare(b.time)),
    });
  }
  return {
    timezone: String(input?.timezone || "Asia/Ho_Chi_Minh").slice(0, 60),
    slotMinutes: clampInt(input?.slotMinutes, 5, 120) || 30,
    eveningStart,
    eveningEnd,
    days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export class AvailabilityStore {
  constructor({ dataFile = "", now = () => Date.now() } = {}) {
    this.dataFile = dataFile;
    this.now = now;
    this.snapshot = null; // {timezone, slotMinutes, eveningStart, eveningEnd, days, syncedAt, version}
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded?.data?.days) {
      this.snapshot = loaded.data;
      this.lastSavedAt = loaded.lastSavedAt;
      this.recoveredFromBackup = loaded.recoveredFromBackup;
    }
  }
  save() {
    if (!this.dataFile) return;
    this.lastSavedAt = writeJsonWithBackup(this.dataFile, this.snapshot) || this.lastSavedAt;
  }
  storageStatus() {
    return storageStatus({
      dataFile: this.dataFile, hasData: Boolean(this.snapshot?.days?.length),
      lastSavedAt: this.lastSavedAt, recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  eveningWindow() {
    return {
      start: this.snapshot?.eveningStart || DEFAULT_EVENING.start,
      end: this.snapshot?.eveningEnd || DEFAULT_EVENING.end,
    };
  }
  // Giờ web được nhận: trong khung tối (gồm hai đầu). Trưa luôn khóa.
  isWebBookableTime(time) {
    if (!TIME_RE.test(String(time || ""))) return false;
    const { start, end } = this.eveningWindow();
    return time >= start && time <= end;
  }
  set(input) {
    if (input?.clear === true) {
      this.snapshot = null;
      this.save();
      return { ok: true, cleared: true, synced: false };
    }
    const snap = sanitizeAvailabilitySnapshot(input);
    if (!snap.days.length) {
      // Ảnh chụp rỗng (exe cũ/lỗi): bỏ qua, giữ bản cũ, không kẹt retry.
      return {
        ok: true, ignored: true, reason: "empty_availability", unchanged: true,
        version: this.snapshot?.version || 0,
        syncedAt: this.snapshot?.syncedAt || null,
      };
    }
    const same = this.snapshot &&
      JSON.stringify({ ...this.snapshot, syncedAt: 0, version: 0 }) ===
      JSON.stringify({ ...snap, syncedAt: 0, version: 0 });
    this.snapshot = {
      ...snap,
      syncedAt: new Date(this.now()).toISOString(),
      version: (this.snapshot?.version || 0) + (same ? 0 : 1),
    };
    this.save();
    return {
      ok: true, unchanged: Boolean(same), version: this.snapshot.version,
      dayCount: snap.days.length, syncedAt: this.snapshot.syncedAt,
      eveningStart: snap.eveningStart, eveningEnd: snap.eveningEnd,
    };
  }
  // Bản công khai cho web. date/people tùy chọn: lọc 1 ngày, và khung
  // nào không đủ chỗ cho số người thì đánh dấu full kèm lý do.
  getPublic({ date = "", people = null } = {}) {
    const evening = this.eveningWindow();
    const base = {
      ok: true,
      evening,
      lunch: { webBooking: false, note: "Buổi trưa quán chỉ nhận đặt bàn qua điện thoại." },
    };
    if (!this.snapshot) {
      return { ...base, synced: false, status: "not_synced", stale: false, syncedAt: null, version: 0, days: [] };
    }
    const ageMs = this.now() - Date.parse(this.snapshot.syncedAt || 0);
    const stale = !(ageMs >= 0 && ageMs <= STALE_AFTER_MS);
    let days = this.snapshot.days;
    if (date) days = days.filter((d) => d.date === date);
    const n = people == null ? null : clampInt(people, 1, 200);
    days = days.map((d) => ({
      ...d,
      slots: d.slots.map((s) => {
        const slot = { ...s, webBookable: this.isWebBookableTime(s.time) && !d.closed };
        if (n != null && s.maxPeople != null && n > s.maxPeople && slot.status === "available") {
          // maxPeople là sức chứa bàn lớn nhất còn trống, không phải
          // sức chứa cả khung giờ: nhóm đông hơn một bàn (kể cả đúng
          // 10 người) vẫn đặt được bằng cách ghép bàn khi còn từ 2 bàn,
          // quán xác nhận lại cách ghép. Chỉ khi còn đúng 1 bàn mà bàn
          // đó không đủ chỗ mới là không đủ chỗ thật.
          if (s.tablesLeft != null && s.tablesLeft < 2) {
            slot.status = "full";
            slot.reason = "not_enough_seats";
          } else {
            slot.joinTables = true;
            if (n > 10) slot.largeGroup = true;
            slot.reason = n > 10 ? "large_group_contact" : "join_tables_contact";
          }
        } else if (n != null && n > 10 && slot.status === "available") {
          slot.largeGroup = true;
          slot.reason = "large_group_contact";
        }
        return slot;
      }),
    }));
    return {
      ...base,
      synced: true,
      status: stale ? "stale" : "synced",
      stale,
      syncedAt: this.snapshot.syncedAt,
      version: this.snapshot.version,
      timezone: this.snapshot.timezone,
      slotMinutes: this.snapshot.slotMinutes,
      days,
    };
  }
}
