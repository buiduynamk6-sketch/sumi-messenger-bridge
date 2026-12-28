// Email xác nhận/từ chối đặt bàn gửi về Gmail khách khi quán bấm
// Đồng ý nhận bàn hoặc Từ chối (hết bàn) trong app.
//
// Gửi mail thật qua Resend (https://resend.com) bằng fetch, không thêm
// thư viện. Cần cấu hình trên Render:
//   RESEND_API_KEY      khóa API Resend (bí mật, Nam tự dán trên Render)
//   BOOKING_EMAIL_FROM  địa chỉ gửi đã xác minh tên miền, ví dụ
//                       "SUMI YAKINIKU <datban@ten-mien-cua-quan>"
//   BOOKING_EMAIL_REPLY_TO (tùy chọn) địa chỉ khách trả lời về
// Chưa cấu hình đủ hai biến đầu thì KHÔNG gửi gì và trả
// emailStatus:"not_configured" để app hiện rõ "chưa gửi mail", tuyệt
// đối không báo đã gửi khi chưa gửi thật.

export function bookingEmailConfigured(config = {}) {
  return Boolean(String(config.resendApiKey || "").trim() && String(config.from || "").trim());
}

function peopleLabel(people) {
  return people === "10+" ? "hơn 10 người (nhóm đông)" : `${people} người`;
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
        `- Số người: ${peopleLabel(booking.people)}`,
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
        `- Số người: ${peopleLabel(booking.people)}`,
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
  const body = { from: config.from, to: [to], subject, text };
  if (config.replyTo) body.reply_to = config.replyTo;
  let res;
  try {
    res = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.resendApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, emailStatus: "failed", error: "email_network_error" };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, emailStatus: "failed", error: `resend_${res.status}` };
  return { ok: true, emailStatus: "sent", emailId: String(data.id || "") };
}
