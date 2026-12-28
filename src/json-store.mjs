import fs from "node:fs";
import path from "node:path";

// Kho JSON dùng chung cho mọi dữ liệu cầu nối (loyalty, employee, menu,
// owner, booking, messenger). Ghi nguyên tử: ghi file tạm cùng thư mục rồi
// đổi tên đè file chính, sau đó chép bản vừa ghi thành .bak (cũng nguyên
// tử). Đọc: file chính hỏng/rỗng thì tự khôi phục từ .bak; cả hai hỏng
// mới bắt đầu trống (exe/POS là nguồn chính, đồng bộ lại được).
//
// Giới hạn thật trên Render gói free: đĩa là tạm, khởi động lại/triển khai
// lại có thể mất cả file chính lẫn .bak. Cơ chế này chỉ chống hỏng file và
// mất hàng đợi khi tiến trình khởi động lại trên cùng một đĩa, không hứa
// bền tuyệt đối. Mở quán thật cần Persistent Disk hoặc Postgres.
let tmpCounter = 0;

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++tmpCounter}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

// Ghi dữ liệu + bản sao .bak. Trả thời điểm ghi (ISO) để báo trạng thái.
// Đĩa không ghi được (Render free không có Persistent Disk, đường dẫn
// /var/data không tạo được) thì KHÔNG ném lỗi làm sập yêu cầu: dữ liệu
// vẫn nằm trong bộ nhớ tiến trình, trả null để trạng thái hiện rõ
// lastSavedAt chưa cập nhật. Tối 28/12/2026 lỗi này làm POST /booking
// trả 500 dù đặt bàn đã vào hàng đợi.
export function writeJsonWithBackup(file, data) {
  if (!file) return null;
  try {
    const text = JSON.stringify(data);
    writeAtomic(file, text);
    writeAtomic(file + ".bak", text);
    return new Date().toISOString();
  } catch (error) {
    console.error(`[bridge] không ghi được kho dữ liệu: ${error.message}`);
    return null;
  }
}

function tryRead(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return { ok: false };
    return { ok: true, data: JSON.parse(text), mtime: fs.statSync(file).mtime };
  } catch {
    return { ok: false };
  }
}

// Đọc JSON, tự khôi phục từ .bak khi file chính hỏng/rỗng/thiếu.
// Trả { data, recoveredFromBackup, lastSavedAt } hoặc null nếu chưa có gì.
export function readJsonWithBackup(file) {
  if (!file) return null;
  const main = tryRead(file);
  if (main.ok) {
    return { data: main.data, recoveredFromBackup: false, lastSavedAt: main.mtime.toISOString() };
  }
  const bak = tryRead(file + ".bak");
  if (bak.ok) {
    // Khôi phục file chính ngay để lần đọc sau không phải dựa vào .bak.
    try { writeAtomic(file, JSON.stringify(bak.data)); } catch { /* đĩa chỉ đọc: vẫn dùng dữ liệu trong bộ nhớ */ }
    return { data: bak.data, recoveredFromBackup: true, lastSavedAt: bak.mtime.toISOString() };
  }
  return null;
}

// Trạng thái kho cho /manage/status: đã cấu hình file chưa, có dữ liệu
// chưa, lần ghi cuối, có phải vừa khôi phục từ .bak không. Không lộ đường
// dẫn file ra ngoài.
export function storageStatus({ dataFile = "", hasData = false, lastSavedAt = null, recoveredFromBackup = false } = {}) {
  return {
    configured: Boolean(dataFile),
    hasData: Boolean(hasData),
    lastSavedAt: lastSavedAt || null,
    recoveredFromBackup: Boolean(recoveredFromBackup),
  };
}
