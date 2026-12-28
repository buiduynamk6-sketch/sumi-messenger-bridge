// Email xác nhận/từ chối đặt bàn gửi về Gmail khách khi quán bấm
// Đồng ý nhận bàn hoặc Từ chối (hết bàn) trong app.
//
// Gửi mail thật bằng fetch, không thêm thư viện. Ưu tiên Brevo vì
// xác minh một địa chỉ gửi (Gmail của quán) là gửi cho khách được,
// KHÔNG cần tên miền riêng; gói miễn phí 300 mail/ngày. Cấu hình:
//   BREVO_API_KEY       khóa API Brevo (bí mật, dán trên Render)
//   BOOKING_EMAIL_FROM  địa chỉ gửi đã xác minh trên Brevo, ví dụ
//                       "SUMI YAKINIKU <buiduynamk6@gmail.com>"
//   BOOKING_EMAIL_REPLY_TO (tùy chọn) địa chỉ khách trả lời về
// Không có khóa Brevo thì dùng RESEND_API_KEY (Resend bắt xác minh
// tên miền mới gửi cho khách được).
// Chưa cấu hình đủ thì KHÔNG gửi gì và trả
// emailStatus:"not_configured" để app hiện rõ "chưa gửi mail", tuyệt
// đối không báo đã gửi khi chưa gửi thật.

export function bookingEmailConfigured(config = {}) {
  const key = String(config.brevoApiKey || config.resendApiKey || "").trim();
  return Boolean(key && String(config.from || "").trim());
}

export function parseFromAddress(from) {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(String(from || ""));
  if (m) return { name: m[1].replace(/^"|"$/g, "") || "SUMI YAKINIKU", email: m[2] };
  return { name: "SUMI YAKINIKU", email: String(from || "").trim() };
}

function peopleLabel(booking) {
  if (booking.people === "10+") {
    return booking.peopleExact ? `${booking.peopleExact} người (nhóm đông)` : "hơn 10 người (nhóm đông)";
  }
  return `${booking.people} người`;
}
function dateVi(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || "");
}

export function composeBookingDecisionEmail(booking, decision, extra = {}) {
  const accepted = decision === "accepted";
  const when = `${dateVi(booking.date)} lúc ${booking.time}`;
  const subject = accepted
    ? `SUMI đã nhận bàn của bạn — ${when}`
    : `SUMI xin lỗi, chưa nhận được bàn — ${when}`;
  const lines = accepted
    ? [
        `Chào ${booking.name},`,
        ``,
        `SUMI YAKINIKU đã nhận bàn cho bạn:`,
        `- Ngày giờ: ${when} (buổi tối)`,
        `- Số người: ${peopleLabel(booking)}`,
        ...(extra.tableName ? [`- Bàn: ${extra.tableName}`] : []),
        ...(booking.course ? [`- Set dự kiến: ${booking.course}`] : []),
        ``,
        `Bạn tới đúng giờ giúp quán nhé. Muốn đổi giờ hoặc hủy bàn, bạn trả lời email này hoặc nhắn Messenger cho quán.`,
        ``,
        `Hẹn gặp bạn ở SUMI — than hồng, thịt cắt dày, sốt tự pha.`,
      ]
    : [
        `Chào ${booking.name},`,
        ``,
        `SUMI YAKINIKU xin lỗi, quán chưa nhận được bàn cho yêu cầu của bạn:`,
        `- Ngày giờ bạn chọn: ${when} (buổi tối)`,
        `- Số người: ${peopleLabel(booking)}`,
        `- Lý do: ${extra.reason || "khung giờ này quán đã hết bàn"}.`,
        ``,
        `Bạn chọn giúp quán một khung giờ buổi tối khác trên web đặt bàn, hoặc nhắn Messenger để quán xếp giờ còn bàn cho bạn nhé. Buổi trưa quán chỉ nhận đặt qua điện thoại.`,
        ``,
        `Cảm ơn bạn đã nghĩ tới SUMI, mong sớm được đón bạn.`,
      ];
  return { subject, text: lines.join("\n") };
}

export async function sendBookingDecisionEmail({ booking, decision, extra = {}, config = {}, fetchImpl = fetch }) {
  const to = String(booking?.email || "").trim();
  if (!to) return { ok: true, emailStatus: "no_email" };
  if (!bookingEmailConfigured(config)) return { ok: true, emailStatus: "not_configured" };
  const { subject, text } = composeBookingDecisionEmail(booking, decision, extra);
  const brevo = Boolean(String(config.brevoApiKey || "").trim());
  const sender = parseFromAddress(config.from);
  const replyTo = String(config.replyTo || sender.email || "").trim();
  const url = brevo ? "https://api.brevo.com/v3/smtp/email" : "https://api.resend.com/emails";
  const headers = brevo
    ? { "api-key": config.brevoApiKey, "content-type": "application/json", accept: "application/json" }
    : { authorization: `Bearer ${config.resendApiKey}`, "content-type": "application/json" };
  const body = brevo
    ? { sender, to: [{ email: to }], subject, textContent: text, ...(replyTo ? { replyTo: { email: replyTo } } : {}) }
    : { from: config.from, to: [to], subject, text, ...(config.replyTo ? { reply_to: config.replyTo } : {}) };
  let res;
  try {
    res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body) });
  } catch {
    return { ok: false, emailStatus: "failed", error: "email_network_error" };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, emailStatus: "failed", error: `${brevo ? "brevo" : "resend"}_${res.status}` };
  return { ok: true, emailStatus: "sent", emailId: String(data.messageId || data.id || ""), provider: brevo ? "brevo" : "resend" };
}
