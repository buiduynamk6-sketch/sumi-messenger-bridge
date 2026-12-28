import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { AvailabilityStore, sanitizeAvailabilitySnapshot } from "../src/availability.mjs";

const SNAP = {
  timezone: "Asia/Ho_Chi_Minh",
  slotMinutes: 30,
  days: [
    {
      date: "2027-01-10",
      slots: [
        { time: "11:30", status: "available", tablesLeft: 5 },
        { time: "17:00", status: "available", tablesLeft: 3, maxPeople: 8 },
        { time: "18:00", tablesLeft: 0 },
        { time: "19:00", status: "full", tablesLeft: 0 },
        { time: "20:00", status: "closed" },
        { time: "25:00", status: "available" },
      ],
    },
    { date: "2027-01-11", closed: true, note: "Quán nghỉ", slots: [{ time: "18:00", status: "available" }] },
    { date: "không-phải-ngày", slots: [] },
  ],
};

test("chưa đồng bộ: synced:false, không bịa còn bàn; web chỉ buổi tối", () => {
  const s = new AvailabilityStore({});
  const pub = s.getPublic();
  assert.equal(pub.synced, false);
  assert.equal(pub.status, "not_synced");
  assert.deepEqual(pub.days, []);
  assert.deepEqual(pub.evening, { start: "17:00", end: "21:00" });
  assert.equal(pub.lunch.webBooking, false);
  assert.equal(s.isWebBookableTime("11:30"), false);
  assert.equal(s.isWebBookableTime("16:59"), false);
  assert.equal(s.isWebBookableTime("17:00"), true);
  assert.equal(s.isWebBookableTime("21:00"), true);
  assert.equal(s.isWebBookableTime("21:30"), false);
});

test("exe đẩy lịch trống: lọc dữ liệu xấu, giờ hết bàn/đóng khóa, trưa không đặt web", () => {
  const s = new AvailabilityStore({});
  const r = s.set(SNAP);
  assert.equal(r.ok, true);
  assert.equal(r.dayCount, 2);
  const pub = s.getPublic({ date: "2027-01-10" });
  assert.equal(pub.synced, true);
  assert.equal(pub.status, "synced");
  const slots = Object.fromEntries(pub.days[0].slots.map((x) => [x.time, x]));
  assert.equal(slots["17:00"].status, "available");
  assert.equal(slots["17:00"].tablesLeft, 3);
  assert.equal(slots["17:00"].webBookable, true);
  assert.equal(slots["18:00"].status, "full"); // tablesLeft 0 tự thành hết bàn
  assert.equal(slots["19:00"].status, "full");
  assert.equal(slots["20:00"].status, "closed");
  assert.equal(slots["11:30"].webBookable, false); // trưa: chỉ điện thoại
  assert.equal("25:00" in slots, false);
  // Số người vượt sức chứa khung -> hết chỗ cho nhóm đó
  const big = s.getPublic({ date: "2027-01-10", people: 10 });
  // Nhóm trên 10 người: không báo hết bàn, quán liên hệ xác nhận ghép bàn
  const large = s.getPublic({ date: "2027-01-10", people: 15 });
  const l17 = large.days[0].slots.find((x) => x.time === "17:00");
  assert.equal(l17.status, "available");
  assert.equal(l17.largeGroup, true);
  assert.equal(l17.reason, "large_group_contact");
  // Khung hết bàn thật vẫn hết bàn kể cả nhóm đông
  assert.equal(large.days[0].slots.find((x) => x.time === "19:00").status, "full");
  // Đúng 10 người, bàn lớn nhất 8 chỗ nhưng còn 3 bàn: ghép bàn được,
  // không tự báo hết bàn
  const s17 = big.days[0].slots.find((x) => x.time === "17:00");
  assert.equal(s17.status, "available");
  assert.equal(s17.joinTables, true);
  assert.equal(s17.reason, "join_tables_contact");
  // Còn đúng 1 bàn nhỏ hơn nhóm thì mới không đủ chỗ thật
  const one = new AvailabilityStore({});
  one.set({ days: [{ date: "2027-01-10", slots: [{ time: "17:00", status: "available", tablesLeft: 1, maxPeople: 6 }] }] });
  const o17 = one.getPublic({ date: "2027-01-10", people: 10 }).days[0].slots[0];
  assert.equal(o17.status, "full");
  assert.equal(o17.reason, "not_enough_seats");
  // Nhóm vừa một bàn vẫn còn bàn bình thường
  const fit = s.getPublic({ date: "2027-01-10", people: 6 }).days[0].slots.find((x) => x.time === "17:00");
  assert.equal(fit.status, "available");
  assert.equal(fit.joinTables, undefined);
  // Ngày quán nghỉ: mọi khung không đặt web được
  const closed = s.getPublic({ date: "2027-01-11" });
  assert.equal(closed.days[0].closed, true);
  assert.equal(closed.days[0].slots[0].webBookable, false);
  // Đẩy lại y hệt không tăng version; rỗng bị bỏ qua; clear xóa thật
  assert.equal(s.set(SNAP).unchanged, true);
  assert.equal(s.set({ days: [] }).ignored, true);
  assert.equal(s.getPublic().synced, true);
  assert.equal(s.set({ clear: true }).cleared, true);
  assert.equal(s.getPublic().status, "not_synced");
});

test("ảnh chụp cũ hơn 12 giờ báo stale; khung tối exe đẩy thắng mặc định; bền qua khởi động lại", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-avail-"));
  const file = path.join(dir, "availability.json");
  let now = Date.parse("2027-01-01T00:00:00Z");
  const s = new AvailabilityStore({ dataFile: file, now: () => now });
  s.set({ eveningStart: "16:30", eveningEnd: "21:30", days: [{ date: "2027-01-10", slots: [{ time: "16:30", status: "available" }] }] });
  assert.equal(s.isWebBookableTime("16:30"), true);
  assert.equal(s.isWebBookableTime("21:30"), true);
  assert.equal(s.getPublic().stale, false);
  now += 13 * 3600 * 1000;
  assert.equal(s.getPublic().status, "stale");
  const s2 = new AvailabilityStore({ dataFile: file, now: () => now });
  assert.equal(s2.getPublic().synced, true);
  assert.deepEqual(sanitizeAvailabilitySnapshot(null).days, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("HTTP: GET availability công khai, POST cần khóa ingest, POST /booking trưa bị khóa", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-avail-http-"));
  const port = 19800 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env, PORT: String(port), SUMI_INGEST_KEY: "khoa-thu",
      BOOKING_DATA_FILE: path.join(dir, "booking.json"),
      MESSENGER_DATA_FILE: path.join(dir, "messenger.json"),
      AVAILABILITY_DATA_FILE: path.join(dir, "availability.json"),
      LOYALTY_DATA_FILE: path.join(dir, "loyalty.json"),
      MENU_DATA_FILE: path.join(dir, "menu.json"),
      EMPLOYEE_DATA_FILE: path.join(dir, "employee.json"),
      OWNER_REPORT_DATA_FILE: path.join(dir, "owner.json"),
      OWNER_BACKUP_DATA_FILE: path.join(dir, "owner-backups.json"),
    },
    stdio: "ignore",
  });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, p, { body, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/health")).ok) break; } catch { /* chờ lên */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const before = await call("GET", "/booking/availability");
  assert.equal(before.status, 200);
  assert.equal(before.json.status, "not_synced");
  assert.equal((await call("POST", "/booking/availability", { body: SNAP })).status, 403);
  const pushed = await call("POST", "/booking/availability", { body: SNAP, headers: { "x-sumi-ingest-key": "khoa-thu" } });
  assert.equal(pushed.status, 200);
  assert.equal(pushed.json.dayCount, 2);
  const after = await call("GET", "/booking/availability?date=2027-01-10&people=4");
  assert.equal(after.json.synced, true);
  assert.equal(after.json.days[0].slots.find((x) => x.time === "19:00").status, "full");
  // Đặt web buổi trưa bị từ chối rõ ràng, buổi tối qua được
  const lunch = await call("POST", "/booking", {
    body: { date: "2027-01-10", time: "11:30", people: "2", name: "Lan", phone: "0912345678", idempotencyKey: "avail-lunch" },
  });
  assert.equal(lunch.status, 422);
  assert.ok(lunch.json.fields.includes("time_evening_only"));
  const dinner = await call("POST", "/booking", {
    body: { date: "2027-01-10", time: "17:00", people: "10+", peopleExact: 14, name: "Lan", phone: "0912345678", email: "lan@gmail.com", idempotencyKey: "avail-dinner" },
  });
  assert.equal(dinner.status, 201);
  const badEmail = await call("POST", "/booking", {
    body: { date: "2027-01-10", time: "17:00", people: "2", name: "Lan", phone: "0912345678", email: "sai-email", idempotencyKey: "avail-bad-email" },
  });
  assert.equal(badEmail.status, 422);
  assert.ok(badEmail.json.fields.includes("email"));
  const status = await call("GET", "/manage/status");
  assert.equal(status.json.availabilitySynced, true);
});
