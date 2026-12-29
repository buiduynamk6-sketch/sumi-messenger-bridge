// Chống đặt bàn giả/spam trên web công khai, không cần captcha trả phí:
// bẫy bot (honeypot + điền quá nhanh), ngày ngoài khoảng web nhận,
// giới hạn theo số điện thoại và trần chờ duyệt mỗi khung giờ.
// Đặt bàn web chỉ là yêu cầu chờ chủ quán duyệt, chưa giữ bàn; các
// giới hạn này chặn đối thủ làm ngập hàng đợi/chiếm khung giờ bằng
// nhiều số giả, trong khi khách thật gần như không chạm ngưỡng.
export function normalizePhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("84") && digits.length === 11) digits = "0" + digits.slice(2);
  return digits;
}

function vnNow(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

// Trả {action:"accept"} | {action:"drop"} (bot: giả thành công, không
// vào hàng đợi) | {action:"reject", status, error}.
export function guardBooking({ payload, booking, items, now = new Date() }) {
  if (String(payload?.website || "").trim()) return { action: "drop" };
  const age = Number(payload?.formAgeMs);
  if (Number.isFinite(age) && age >= 0 && age < 2500) {
    return { action: "reject", status: 422, error: "too_fast" };
  }
  const vn = vnNow(now);
  const maxDate = new Date(now.getTime() + 61 * 86400000);
  const max = vnNow(maxDate).date;
  if (booking.date < vn.date || booking.date > max) {
    return { action: "reject", status: 422, error: "date_out_of_range" };
  }
  if (booking.date === vn.date && booking.time <= vn.time) {
    return { action: "reject", status: 422, error: "time_passed" };
  }
  const phone = normalizePhone(booking.phone);
  const open = (items || []).filter((i) => !i.decision && i.date >= vn.date);
  const samePhone = open.filter((i) => normalizePhone(i.phone) === phone);
  // Cùng số đã có yêu cầu chờ duyệt trong ngày đó: không tạo thêm,
  // tránh một số chiếm nhiều bàn/khung giờ.
  if (samePhone.some((i) => i.date === booking.date)) {
    return { action: "reject", status: 409, error: "phone_already_booked" };
  }
  if (samePhone.length >= 2) {
    return { action: "reject", status: 429, error: "phone_limit" };
  }
  // Trần chờ duyệt mỗi khung giờ: quán 10 bàn, quá 12 yêu cầu chờ
  // duyệt cùng khung là dấu hiệu ngập giả; khách thật nhắn Messenger.
  const slotOpen = open.filter((i) => i.date === booking.date && i.time === booking.time);
  if (slotOpen.length >= 12) {
    return { action: "reject", status: 429, error: "slot_pending_full" };
  }
  return { action: "accept" };
}
