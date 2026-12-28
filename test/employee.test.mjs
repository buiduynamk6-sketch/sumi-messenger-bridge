import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  EmployeeStore, signEmployeeToken, verifyEmployeeToken, verifyPassword,
} from "../src/employee.mjs";

// Băm mật khẩu đúng dạng app SUMI: pbkdf2$iterations$saltBase64$hashBase64.
function hashLikeApp(password, iterations = 100000) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256");
  return `pbkdf2$${iterations}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function snapshotFixture() {
  return {
    syncedAt: "2026-12-28T12:00:00.000Z",
    soldOut: ["Lưỡi bò cắt dày"],
    employees: [
      {
        staffId: "NV-01", username: "minhanh", displayName: "Minh Anh",
        position: "Phục vụ", employmentType: "part_time", hourlyRate: 21000,
        passwordHash: hashLikeApp("matkhau1"),
        schedules: [{ id: "s1", date: "2026-12-29", start: "17:00", end: "22:00", breakMinutes: 0, status: "scheduled", positionLabel: "Phục vụ", note: "" }],
        attendance: [{ id: "a1", checkInAt: "2026-12-27T17:00:00.000Z", checkOutAt: "2026-12-27T22:00:00.000Z", otMinutes: 0 }],
        payroll: [{ periodMonth: "2026-11", status: "paid", workedMinutes: 5520, regularMinutes: 5160, nightMinutes: 360, hourlyRate: 21000, additions: 100000, deductions: 0, advancesDeducted: 131500, netSalary: 1965000, paidAt: "2026-12-05T00:00:00.000Z" }],
        advances: [{ amount: 131500, advanceDate: "2026-11-15", note: "Ứng giữa tháng" }],
        requests: [{ id: "kibo-1", kind: "off", workDate: "2026-12-20", scope: "full", note: "Về quê", status: "approved", decidedBy: "Chủ quán" }],
      },
      {
        staffId: "NV-02", username: "tuan", displayName: "Tuấn",
        position: "Bếp", employmentType: "full_time", hourlyRate: 26000,
        passwordHash: hashLikeApp("matkhau2"),
        schedules: [], attendance: [],
        payroll: [{ periodMonth: "2026-11", status: "paid", workedMinutes: 9000, regularMinutes: 9000, nightMinutes: 0, hourlyRate: 26000, additions: 0, deductions: 0, advancesDeducted: 0, netSalary: 3900000, paidAt: null }],
        advances: [], requests: [],
      },
    ],
  };
}

test("đăng nhập đúng tài khoản app, sai mật khẩu/tài khoản bị chặn", () => {
  const store = new EmployeeStore();
  assert.equal(store.login("minhanh", "matkhau1"), null); // chưa đồng bộ
  const r = store.setSnapshot(snapshotFixture());
  assert.equal(r.ok, true);
  assert.equal(r.employeeCount, 2);
  const me = store.login("minhanh", "matkhau1");
  assert.deepEqual(me, { staffId: "NV-01", username: "minhanh", displayName: "Minh Anh", position: "Phục vụ" });
  assert.equal(store.login("MinhAnh", "matkhau1")?.staffId, "NV-01"); // không phân biệt hoa thường
  assert.equal(store.login("minhanh", "saimatkhau"), null);
  assert.equal(store.login("khongco", "matkhau1"), null);
  assert.equal(store.login("tuan", "matkhau1"), null);
  // Hash hỏng/sai dạng không đăng nhập được, không ném lỗi.
  assert.equal(verifyPassword("x", "khong-phai-hash"), false);
  assert.equal(verifyPassword("x", "pbkdf2$5$AAAA$AAAA"), false);
});

test("me chỉ dữ liệu của mình, không lộ passwordHash hay lương người khác", () => {
  const store = new EmployeeStore();
  store.setSnapshot(snapshotFixture());
  const me = store.me("NV-01");
  assert.equal(me.syncedAt, "2026-12-28T12:00:00.000Z");
  assert.deepEqual(me.soldOut, ["Lưỡi bò cắt dày"]);
  assert.equal(me.employee.displayName, "Minh Anh");
  assert.equal(me.employee.payroll[0].netSalary, 1965000);
  const text = JSON.stringify(me);
  assert.ok(!text.includes("passwordHash"), "không được lộ passwordHash");
  assert.ok(!text.includes("pbkdf2"), "không được lộ hash");
  assert.ok(!text.includes("3900000"), "không được lộ lương người khác");
  assert.ok(!text.includes("Tuấn"), "không được lộ nhân viên khác");
  assert.equal(store.me("NV-99"), null);
});

test("yêu cầu web chống trùng idempotency, validate ngày/kind/scope/note", () => {
  const store = new EmployeeStore();
  store.setSnapshot(snapshotFixture());
  const payload = { kind: "off", workDate: "2027-01-03", scope: "evening", note: "Có lịch thi", idempotencyKey: "key-1" };
  const first = store.createRequest("NV-01", payload);
  assert.equal(first.ok, true);
  assert.equal(first.status, "pending");
  const dup = store.createRequest("NV-01", payload);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.id, first.id);
  // Cùng khóa nhưng nhân viên khác là yêu cầu riêng.
  const other = store.createRequest("NV-02", payload);
  assert.equal(other.duplicate, false);
  assert.notEqual(other.id, first.id);
  assert.equal(store.createRequest("NV-01", { ...payload, kind: "xoa", idempotencyKey: "k2" }).error, "invalid_kind");
  assert.equal(store.createRequest("NV-01", { ...payload, workDate: "2027-02-30", idempotencyKey: "k3" }).error, "invalid_work_date");
  assert.equal(store.createRequest("NV-01", { ...payload, scope: "dem", idempotencyKey: "k4" }).error, "invalid_scope");
  assert.equal(store.createRequest("NV-01", { ...payload, note: "x".repeat(501), idempotencyKey: "k5" }).error, "note_too_long");
  assert.equal(store.createRequest("NV-01", { ...payload, idempotencyKey: "" }).error, "missing_idempotency_key");
  // Yêu cầu web hiện trong me của đúng người, trạng thái chờ duyệt.
  const mine = store.me("NV-01").employee.requests;
  assert.ok(mine.some((r) => r.id === first.id && r.status === "pending" && r.source === "web"));
  assert.ok(!mine.some((r) => r.id === other.id));
});

test("queue/ack: exe kéo yêu cầu, ack xong rời queue nhưng vẫn hiện trong me", () => {
  const store = new EmployeeStore();
  store.setSnapshot(snapshotFixture());
  const req = store.createRequest("NV-01",
    { kind: "available", workDate: "2027-01-04", scope: "full", note: "", idempotencyKey: "key-q" });
  const queue = store.queue();
  assert.equal(queue.length, 1);
  assert.deepEqual(Object.keys(queue[0]).sort(),
    ["createdAt", "id", "kind", "note", "scope", "staffId", "workDate"]);
  assert.equal(queue[0].id, req.id);
  assert.equal(store.ack("khong-co", "kibo-9").error, "not_found");
  const acked = store.ack(req.id, "kibo-9");
  assert.equal(acked.status, "imported");
  assert.equal(store.queue().length, 0);
  assert.equal(store.ack(req.id, "kibo-9").duplicate, true); // ack lại không lỗi
  let mine = store.me("NV-01").employee.requests;
  assert.ok(mine.some((r) => r.id === req.id && r.status === "imported"));
  // Ảnh chụp sau mang bản exe đã duyệt (externalId = mã web): gộp một bản duy nhất.
  const snap = snapshotFixture();
  snap.employees[0].requests.push({
    id: "kibo-9", externalId: req.id, kind: "available", workDate: "2027-01-04",
    scope: "full", note: "", status: "approved", decidedBy: "Chủ quán",
  });
  store.setSnapshot(snap);
  mine = store.me("NV-01").employee.requests;
  const merged = mine.filter((r) => r.workDate === "2027-01-04");
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, "approved");
  assert.equal(merged[0].decidedBy, "Chủ quán");
});

test("token nhân viên: đúng mới vào, sai chữ ký/hết hạn bị chặn", () => {
  const secret = "khoa-thu";
  const token = signEmployeeToken({ staffId: "NV-01", username: "minhanh" }, secret);
  const session = verifyEmployeeToken(token, secret);
  assert.equal(session.staffId, "NV-01");
  assert.equal(session.username, "minhanh");
  assert.ok(session.exp > Date.now() + 11 * 60 * 60 * 1000); // hạn khoảng 12 giờ
  assert.equal(verifyEmployeeToken(token, "khoa-khac"), null);
  assert.equal(verifyEmployeeToken(token + "x", secret), null);
  assert.equal(verifyEmployeeToken("", secret), null);
  assert.equal(verifyEmployeeToken(token, ""), null);
  const expired = signEmployeeToken({ staffId: "NV-01", username: "minhanh" }, secret, -1000);
  assert.equal(verifyEmployeeToken(expired, secret), null);
});

test("ảnh chụp rỗng không xóa dữ liệu đang có; dữ liệu bền qua khởi động lại", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-employee-"));
  const dataFile = path.join(dir, "employee.json");
  const store = new EmployeeStore({ dataFile });
  store.setSnapshot(snapshotFixture());
  const req = store.createRequest("NV-01",
    { kind: "report_stock", workDate: "2026-12-28", scope: "full", note: "Báo hết: kim chi", idempotencyKey: "key-r" });
  const ignored = store.setSnapshot({ syncedAt: "2026-12-28T13:00:00.000Z", soldOut: [], employees: [] });
  assert.equal(ignored.ignored, true);
  assert.equal(store.login("minhanh", "matkhau1")?.staffId, "NV-01");
  assert.equal(store.setSnapshot({ employees: "sai" }).error, "invalid_snapshot");
  const reopened = new EmployeeStore({ dataFile });
  assert.equal(reopened.login("tuan", "matkhau2")?.staffId, "NV-02");
  assert.equal(reopened.queue()[0].id, req.id);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("HTTP /employee/* đúng hợp đồng: snapshot, login, me, requests, queue, ack", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-employee-http-"));
  const port = 18700 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env, PORT: String(port), SUMI_INGEST_KEY: "khoa-ingest-thu",
      EMPLOYEE_DATA_FILE: path.join(dir, "employee.json"),
      BOOKING_DATA_FILE: path.join(dir, "booking.json"),
      MESSENGER_DATA_FILE: path.join(dir, "messenger.json"),
      LOYALTY_DATA_FILE: path.join(dir, "loyalty.json"),
      MENU_DATA_FILE: path.join(dir, "menu.json"),
      OWNER_REPORT_DATA_FILE: path.join(dir, "owner.json"),
      WEB_ORIGIN: "https://sumi-yakiniku-son-la.onrender.com",
    },
    stdio: "ignore",
  });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, p, { body, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
  };
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/health")).ok) break; } catch { /* chờ máy chủ lên */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const ingest = { "x-sumi-ingest-key": "khoa-ingest-thu" };
  // Chưa có khóa ingest thì không đẩy ảnh chụp / kéo queue được.
  assert.equal((await call("POST", "/employee/snapshot", { body: snapshotFixture() })).status, 403);
  assert.equal((await call("GET", "/employee/queue")).status, 403);
  const snap = await call("POST", "/employee/snapshot", { body: snapshotFixture(), headers: ingest });
  assert.equal(snap.status, 200);
  assert.equal(snap.json.employeeCount, 2);
  // Đăng nhập sai -> 401 invalid_credentials; đúng -> token + thông tin gọn.
  const bad = await call("POST", "/employee/login", { body: { username: "minhanh", password: "sai" } });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error, "invalid_credentials");
  const login = await call("POST", "/employee/login",
    { body: { username: "minhanh", password: "matkhau1" }, headers: { origin: "https://sumi-yakiniku-son-la.onrender.com" } });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("access-control-allow-origin"), "https://sumi-yakiniku-son-la.onrender.com");
  assert.deepEqual(Object.keys(login.json.employee).sort(), ["displayName", "position", "staffId"]);
  const auth = { authorization: `Bearer ${login.json.token}` };
  assert.equal((await call("GET", "/employee/me")).status, 401);
  const me = await call("GET", "/employee/me", { headers: auth });
  assert.equal(me.status, 200);
  assert.equal(me.json.employee.username, "minhanh");
  assert.ok(!JSON.stringify(me.json).includes("pbkdf2"));
  // Gửi yêu cầu: 201 lần đầu, trùng idempotencyKey -> 200 cùng id.
  const reqBody = { kind: "swap", workDate: "2027-01-05", scope: "evening", note: "Đổi sang Chủ nhật", idempotencyKey: "web-1" };
  const created = await call("POST", "/employee/requests", { body: reqBody, headers: auth });
  assert.equal(created.status, 201);
  assert.equal(created.json.status, "pending");
  const dup = await call("POST", "/employee/requests", { body: reqBody, headers: auth });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.id, created.json.id);
  assert.equal((await call("POST", "/employee/requests",
    { body: { ...reqBody, workDate: "05/01/2027", idempotencyKey: "web-2" }, headers: auth })).status, 422);
  // Exe kéo queue rồi ack; queue trống, me vẫn thấy yêu cầu đã nhập.
  const queue = await call("GET", "/employee/queue", { headers: ingest });
  assert.equal(queue.json.items.length, 1);
  assert.equal(queue.json.items[0].staffId, "NV-01");
  const ack = await call("POST", "/employee/ack", { body: { id: created.json.id, kiboId: "kibo-10" }, headers: ingest });
  assert.equal(ack.json.status, "imported");
  assert.equal((await call("GET", "/employee/queue", { headers: ingest })).json.items.length, 0);
  const me2 = await call("GET", "/employee/me", { headers: auth });
  assert.ok(me2.json.employee.requests.some((r) => r.id === created.json.id && r.status === "imported"));
});
