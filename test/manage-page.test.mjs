import test from "node:test";
import assert from "node:assert/strict";
import { MANAGE_LINKS, MANAGE_PAGE_HTML } from "../src/manage-page.mjs";

test("cổng quản lý đủ tất cả web, QR chỉ LAN, không link gọi món công khai", () => {
  assert.match(MANAGE_PAGE_HTML, /Web quán — cổng chính/);
  assert.match(MANAGE_PAGE_HTML, /Chủ quán xem kết ca/);
  assert.match(MANAGE_PAGE_HTML, /QR gọi món trong quán/);
  assert.match(MANAGE_PAGE_HTML, /Ngoài mạng quán không gọi món được/);
  assert.doesNotMatch(MANAGE_PAGE_HTML, /\/order|guest\/orders/);
  for (const label of ["Web quán — cổng chính","Đặt bàn","Tích điểm","Nhân viên","Quản lý"]) assert.match(MANAGE_PAGE_HTML, new RegExp(label));
  assert.equal(MANAGE_LINKS.ownerReports, "/owner");
  assert.equal(MANAGE_LINKS.employee, "https://sumi-yakiniku-son-la.onrender.com/nhan-vien.html");
});
