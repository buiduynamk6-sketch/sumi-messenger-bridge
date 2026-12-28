import crypto from "node:crypto";
import { readJsonWithBackup, writeJsonWithBackup, storageStatus } from "./json-store.mjs";

// Sao lưu ngoài máy: exe đẩy gói sao lưu lên khu riêng chủ quán qua cầu nối
// (khóa ingest), chủ quán đăng nhập mã riêng mới xem/tải được. Giữ 7 bản
// gần nhất, chống trùng theo id/checksum. Giới hạn thật: đĩa Render free
// là tạm — bản trên cầu nối là bản sao phụ ngoài máy quầy, không thay thế
// sao lưu USB/đám mây của chủ quán khi mở quán thật.
export class OwnerBackupStore {
  constructor({ dataFile = "" } = {}) {
    this.dataFile = dataFile;
    this.backups = [];
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded?.data?.backups) {
      this.backups = loaded.data.backups;
      this.lastSavedAt = loaded.lastSavedAt;
      this.recoveredFromBackup = loaded.recoveredFromBackup;
    }
  }
  save() {
    this.lastSavedAt = writeJsonWithBackup(this.dataFile, { backups: this.backups }) || this.lastSavedAt;
  }
  storageStatus() {
    return storageStatus({
      dataFile: this.dataFile, hasData: this.backups.length > 0,
      lastSavedAt: this.lastSavedAt, recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  add(payload) {
    if (!payload || typeof payload !== "object") return { error: "invalid_payload" };
    const content = payload.content ?? payload.backup ?? payload.data ?? payload.package ?? null;
    const text = typeof content === "string" ? content : content != null ? JSON.stringify(content) : "";
    if (!text) return { error: "missing_content" };
    if (text.length > 8 * 1024 * 1024) return { error: "backup_too_large" };
    const checksum = crypto.createHash("sha256").update(text).digest("hex");
    const declared = String(payload.checksum || payload.sha256 || "").trim().toLowerCase();
    if (declared && declared !== checksum) return { error: "checksum_mismatch" };
    const id = String(payload.id || payload.backupId || checksum.slice(0, 16)).slice(0, 80);
    const existing = this.backups.find((b) => b.id === id || b.checksum === checksum);
    if (existing) return { ok: true, duplicate: true, id: existing.id, checksum };
    const item = {
      id,
      createdAt: String(payload.createdAt || new Date().toISOString()).slice(0, 40),
      receivedAt: new Date().toISOString(),
      kind: String(payload.kind || payload.reason || "manual").slice(0, 40),
      checksum,
      size: Buffer.byteLength(text),
      content: text,
    };
    this.backups.unshift(item);
    this.backups = this.backups.slice(0, 7);
    this.save();
    return { ok: true, id, checksum, size: item.size };
  }
  list() {
    return this.backups.map(({ content, ...rest }) => rest);
  }
  get(id) {
    return this.backups.find((b) => b.id === id) || null;
  }
}
