import test from "node:test";
import assert from "node:assert/strict";
import { MANAGE_LINKS, MANAGE_PAGE_HTML } from "../src/manage-page.mjs";

test("cổng quản lý đủ ba web, QR chỉ LAN, không link gọi món công khai", () => {
  assert.match(MANAGE_PAGE_HTML, /Web app SUMI MANAGEMENT/);
  assert.match(MANAGE_PAGE_HTML, /Web chủ quán xem kết ca/);
  assert.match(MANAGE_PAGE_HTML, /Web QR gọi món trong quán/);
  assert.match(MANAGE_PAGE_HTML, /Ngoài mạng quán không gọi món được/);
  assert.doesNotMatch(MANAGE_PAGE_HTML, /\/order|guest\/orders/);
  assert.equal(MANAGE_LINKS.ownerReports, "/owner");
});
