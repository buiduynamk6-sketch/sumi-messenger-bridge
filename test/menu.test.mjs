import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MenuStore, sanitizeMenuSnapshot } from "../src/menu.mjs";

const MENU = {
  categories: [{ id: 1, name: "Thịt bò" }],
  items: [
    { id: 10, categoryId: 1, name: "Sườn bò rút xương", price: 119000, options: ["Muối", "Sốt nướng"], costPrice: 50000, stock: 12 },
    { id: 12, categoryId: 1, name: "Nội tạng SUMI", price: 99000, soldOut: true },
  ],
};

test("POS đẩy thực đơn, web đọc bản mới nhất, không lọt giá vốn/tồn kho", () => {
  const s = new MenuStore({});
  assert.equal(s.get(), null);
  const r = s.set(MENU);
  assert.equal(r.ok, true);
  assert.equal(r.version, 1);
  const snap = s.get();
  assert.equal(snap.items.length, 2);
  assert.equal(snap.items[1].soldOut, true);
  assert.equal("costPrice" in snap.items[0], false);
  assert.equal("stock" in snap.items[0], false);
  // Đẩy lại y hệt: không tăng version
  assert.equal(s.set(MENU).unchanged, true);
  assert.equal(s.get().version, 1);
  // Đổi giá/hết món: version tăng, web thấy giá mới
  const changed = structuredClone(MENU);
  changed.items[0].price = 129000;
  changed.items[0].soldOut = true;
  assert.equal(s.set(changed).version, 2);
  assert.equal(s.get().items[0].price, 129000);
  assert.equal(s.get().items[0].soldOut, true);
});

test("thực đơn rỗng bị bỏ qua không kẹt hàng đợi, dữ liệu bền qua khởi động lại", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-menu-"));
  const file = path.join(dir, "menu.json");
  const s = new MenuStore({ dataFile: file });
  const empty = s.set({ categories: [], items: [] });
  assert.equal(empty.ok, true);
  assert.equal(empty.ignored, true);
  assert.equal(empty.reason, "empty_menu");
  assert.equal(s.get(), null);
  s.set(MENU);
  assert.equal(s.set({ categories: [], items: [] }).ignored, true);
  assert.equal(s.get().items.length, 2);
  const s2 = new MenuStore({ dataFile: file });
  assert.equal(s2.get().items.length, 2);
  assert.equal(s2.get().version, 1);
  assert.deepEqual(sanitizeMenuSnapshot(null), { categories: [], items: [] });
});
