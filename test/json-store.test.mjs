import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "../src/json-store.mjs";
import { BookingQueue } from "../src/booking.mjs";
import { MenuStore } from "../src/menu.mjs";
import { OwnerReportStore } from "../src/owner-report.mjs";

const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sumi-store-")), name);

test("ghi nguyên tử có .bak, file chính hỏng/rỗng thì khôi phục từ .bak", () => {
  const file = tmpFile("data.json");
  const at = writeJsonWithBackup(file, { items: [1, 2, 3] });
  assert.ok(at);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { items: [1, 2, 3] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file + ".bak", "utf8")), { items: [1, 2, 3] });
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp-")).length, 0);

  fs.writeFileSync(file, "{hỏng json");
  const recovered = readJsonWithBackup(file);
  assert.deepEqual(recovered.data, { items: [1, 2, 3] });
  assert.equal(recovered.recoveredFromBackup, true);
  // File chính đã được khôi phục ngay.
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { items: [1, 2, 3] });

  fs.writeFileSync(file, "   ");
  assert.equal(readJsonWithBackup(file).recoveredFromBackup, true);

  fs.writeFileSync(file, "hỏng");
  fs.writeFileSync(file + ".bak", "cũng hỏng");
  assert.equal(readJsonWithBackup(file), null);
  assert.equal(readJsonWithBackup(""), null);
  assert.equal(writeJsonWithBackup("", {}), null);
});

test("đĩa không ghi được thì trả null, không ném lỗi làm sập đặt bàn", () => {
  const blocker = tmpFile("chan-duong-dan");
  fs.writeFileSync(blocker, "file thường, không phải thư mục");
  const file = path.join(blocker, "booking.json");
  assert.equal(writeJsonWithBackup(file, { items: [] }), null);
  const q = new BookingQueue({ dataFile: file });
  const { item, duplicate } = q.add({
    date: "2027-01-10", time: "19:00", people: "2", name: "Nam", phone: "0900000000",
    email: "buiduynamk6@gmail.com", course: "", tablePreference: "", note: "", idempotencyKey: "k-dia-loi",
  });
  assert.equal(duplicate, false);
  assert.equal(q.pull().length, 1);
  assert.equal(q.ack(item.id), true);
});

test("storageStatus báo cấu hình / có dữ liệu / lần ghi cuối, không lộ đường dẫn", () => {
  const st = storageStatus({ dataFile: "/var/data/loyalty.json", hasData: true, lastSavedAt: "2026-12-28T00:00:00.000Z" });
  assert.deepEqual(st, { configured: true, hasData: true, lastSavedAt: "2026-12-28T00:00:00.000Z", recoveredFromBackup: false });
  assert.equal(JSON.stringify(st).includes("/var/data"), false);
  assert.equal(storageStatus({}).configured, false);
});

test("hàng đợi đặt bàn chưa ack bền qua khởi động lại, ack cũng bền", () => {
  const file = tmpFile("booking.json");
  const q1 = new BookingQueue({ dataFile: file });
  const { item } = q1.add({
    date: "2027-01-10", time: "19:00", people: "4", name: "Lan", phone: "0912345678",
    course: "", tablePreference: "Gần cửa sổ", note: "", idempotencyKey: "k-ben",
  });
  const q2 = new BookingQueue({ dataFile: file }); // như tiến trình khởi động lại cùng đĩa
  assert.equal(q2.pull().length, 1);
  assert.equal(q2.pull()[0].tablePreference, "Gần cửa sổ");
  assert.equal(q2.storageStatus().hasData, true);
  assert.ok(q2.storageStatus().lastSavedAt);
  // Gửi lại cùng idempotency sau khởi động lại vẫn chống trùng.
  assert.equal(q2.add({ idempotencyKey: "k-ben" }).duplicate, true);
  assert.equal(q2.ack(item.id), true);
  const q3 = new BookingQueue({ dataFile: file });
  assert.equal(q3.pull().length, 0);
});

test("menu và owner khôi phục từ .bak khi file chính hỏng", () => {
  const menuFile = tmpFile("menu.json");
  const menu = new MenuStore({ dataFile: menuFile });
  menu.set({ categories: [{ id: 1, name: "Thịt" }], items: [{ id: 1, categoryId: 1, name: "Ba chỉ", price: 99000 }] });
  fs.writeFileSync(menuFile, "hỏng");
  const menu2 = new MenuStore({ dataFile: menuFile });
  assert.equal(menu2.get().items[0].name, "Ba chỉ");
  assert.equal(menu2.storageStatus().recoveredFromBackup, true);

  const ownerFile = tmpFile("owner.json");
  const owner = new OwnerReportStore({ dataFile: ownerFile });
  owner.add({ reportId: "r1", bizDate: "2026-12-28", summary: { revenue: 1000 } });
  fs.writeFileSync(ownerFile, "");
  const owner2 = new OwnerReportStore({ dataFile: ownerFile });
  assert.equal(owner2.list().length, 1);
  assert.equal(owner2.storageStatus().hasData, true);
});
