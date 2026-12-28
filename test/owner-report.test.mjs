import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OwnerReportStore, signOwnerToken, verifyOwnerToken, ownerCodeMatches } from "../src/owner-report.mjs";

const REPORT = {
  reportId: "ket-ca-2026-12-28",
  bizDate: "2026-12-28",
  shiftLabel: "Kết ca ngày",
  closedBy: "Nam",
  closedAt: "2026-12-28T23:00:00+09:00",
  note: "Tối đông, hết lưỡi cắt dày lúc 21 giờ.",
  summary: { revenue: 8450000, invoiceCount: 32, cash: 3000000, transfer: 4450000, card: 1000000,
    voidCount: 1, voidAmount: 119000, refundCount: 1, refundAmount: 50000,
    guestCount: 96, tableTurns: 32, pointsEarned: 845, pointsRedeemed: 100 },
  topItems: [{ name: "Sườn bò rút xương", qty: 40, amount: 4760000 }],
  invoices: [{ code: "HD001", tableNames: ["Bàn 3"], total: 278000, paymentMethod: "Chuyển khoản", status: "paid" }],
  inventory: { lowStock: [{ name: "Than hoa", qty: 5, unit: "kg" }], soldOut: ["Lưỡi bò cắt dày"] },
  reservations: { total: 6, confirmed: 5, cancelled: 1, noShow: 0 },
  staff: [{ name: "Lan", hours: 7.5, shifts: 1 }],
};

test("kết ca đẩy báo cáo, chống trùng kỳ, lịch sử và chi tiết đúng", () => {
  const s = new OwnerReportStore({});
  assert.equal(s.add(REPORT).ok, true);
  assert.equal(s.add(REPORT).duplicate, true);
  assert.equal(s.list().length, 1);
  const day2 = { ...REPORT, reportId: "ket-ca-2026-12-29", bizDate: "2026-12-29" };
  s.add(day2);
  assert.equal(s.list()[0].bizDate, "2026-12-29"); // mới nhất lên đầu
  const detail = s.get("ket-ca-2026-12-28");
  assert.equal(detail.summary.revenue, 8450000);
  assert.equal(detail.topItems[0].qty, 40);
  assert.equal(detail.inventory.soldOut[0], "Lưỡi bò cắt dày");
  assert.equal(s.add({ bizDate: "2026-12-28" }).error, "missing_report_id");
  assert.equal(s.add({ reportId: "x", bizDate: "28/12/2026" }).error, "invalid_biz_date");
});

test("mã riêng và token chủ quán: đúng mới vào, sai/hết hạn bị chặn", () => {
  assert.equal(ownerCodeMatches("ma-rieng", "ma-rieng"), true);
  assert.equal(ownerCodeMatches("sai", "ma-rieng"), false);
  assert.equal(ownerCodeMatches("ma-rieng", ""), false);
  const token = signOwnerToken("khoa-may-chu");
  assert.equal(verifyOwnerToken(token, "khoa-may-chu"), true);
  assert.equal(verifyOwnerToken(token, "khoa-khac"), false);
  assert.equal(verifyOwnerToken(token + "x", "khoa-may-chu"), false);
  assert.equal(verifyOwnerToken("", "khoa-may-chu"), false);
});

test("báo cáo bền qua khởi động lại", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-owner-"));
  const file = path.join(dir, "owner.json");
  new OwnerReportStore({ dataFile: file }).add(REPORT);
  const s2 = new OwnerReportStore({ dataFile: file });
  assert.equal(s2.list().length, 1);
  assert.equal(s2.get(REPORT.reportId).note, REPORT.note);
});
