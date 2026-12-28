import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "./json-store.mjs";

// Ảnh chụp thực đơn POS LAN đẩy lên để web khách xem qua internet.
// POS tại quán là nguồn chính của món/giá/hết món; cầu nối chỉ giữ bản sao
// mới nhất. Chỉ nhận đúng dạng thực đơn khách xem được (món lẻ đang bán,
// giá bán, hết món, vị Muối/Tare/Miso, nửa phần) — không giá vốn, không
// tồn kho, không thông tin nội bộ nào lọt ra web.
const str = (v, n) => String(v ?? "").slice(0, n);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function sanitizeMenuSnapshot(input) {
  const categories = Array.isArray(input?.categories)
    ? input.categories.slice(0, 60)
        .map((c) => ({ id: num(c.id), name: str(c.name, 120) }))
        .filter((c) => c.name)
    : [];
  const items = Array.isArray(input?.items)
    ? input.items.slice(0, 400)
        .map((i) => ({
          id: num(i.id),
          categoryId: i.categoryId == null ? null : num(i.categoryId),
          name: str(i.name, 160),
          price: Math.max(0, Math.floor(num(i.price))),
          unitLabel: str(i.unitLabel, 40),
          description: str(i.description, 300),
          soldOut: Boolean(i.soldOut),
          isSuggested: Boolean(i.isSuggested),
          isNew: Boolean(i.isNew),
          options: Array.isArray(i.options)
            ? i.options.slice(0, 8).map((o) => str(o, 40)).filter(Boolean)
            : [],
          halfPrice: i.halfPrice == null ? null : Math.max(0, Math.floor(num(i.halfPrice))),
          halfSoldOut: Boolean(i.halfSoldOut),
        }))
        .filter((i) => i.id > 0 && i.name && i.price > 0 && i.price < 900000 && !/emlin|test|thử|mẫu thử/i.test(i.name))
    : [];
  return { categories, items };
}

export class MenuStore {
  constructor({ dataFile = "", now = () => Date.now() } = {}) {
    this.dataFile = dataFile;
    this.now = now;
    this.snapshot = null; // {categories, items, syncedAt, version}
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded?.data?.items) {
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
      dataFile: this.dataFile, hasData: Boolean(this.snapshot?.items?.length),
      lastSavedAt: this.lastSavedAt, recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  set(input) {
    const menu = sanitizeMenuSnapshot(input);
    // Menu rỗng từ exe cũ/DB thiếu menu: bỏ qua, giữ nguyên bản web đang có,
    // không trả 422 làm hàng đợi đồng bộ của exe kẹt retry empty_menu.
    if (!menu.items.length) {
      return {
        ok: true,
        ignored: true,
        reason: "empty_menu",
        unchanged: true,
        version: this.snapshot?.version || 0,
        itemCount: this.snapshot?.items?.length || 0,
        syncedAt: this.snapshot?.syncedAt || null,
      };
    }
    const same = this.snapshot &&
      JSON.stringify(this.snapshot.categories) === JSON.stringify(menu.categories) &&
      JSON.stringify(this.snapshot.items) === JSON.stringify(menu.items);
    this.snapshot = {
      ...menu,
      syncedAt: new Date(this.now()).toISOString(),
      version: (this.snapshot?.version || 0) + (same ? 0 : 1),
    };
    this.save();
    return { ok: true, unchanged: Boolean(same), version: this.snapshot.version, itemCount: menu.items.length, syncedAt: this.snapshot.syncedAt };
  }
  get() {
    return this.snapshot;
  }
}
