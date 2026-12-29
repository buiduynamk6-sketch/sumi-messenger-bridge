import http from "node:http";
import path from "node:path";
import { Bridge, MessengerClient, MessengerInbox, SumiAppClient, timingSafeEqualText, verifyMetaSignature, verifyWebhookChallenge } from "./bridge.mjs";
import { BookingQueue, normalizeDecisionBooking, validateBooking } from "./booking.mjs";
import { guardBooking } from "./booking-guard.mjs";
import { LoyaltyStore, signLookupToken, verifyLookupToken } from "./loyalty.mjs";
import { MenuStore } from "./menu.mjs";
import { AvailabilityStore } from "./availability.mjs";
import { bookingEmailConfigured, sendBookingDecisionEmail } from "./booking-email.mjs";
import { OwnerReportStore, signOwnerToken, verifyOwnerToken, ownerCodeMatches } from "./owner-report.mjs";
import { EmployeeStore, signEmployeeToken, verifyEmployeeToken } from "./employee.mjs";
import { OwnerBackupStore } from "./owner-backup.mjs";
import { OWNER_PAGE_HTML } from "./owner-page.mjs";
import { MANAGE_LINKS, MANAGE_PAGE_HTML } from "./manage-page.mjs";

// Dấu bản để kiểm chứng Render đã chạy đúng bản mới (xem /health).
const BRIDGE_BUILD = "2026-12-29-booking-guard-1";
const decisionInFlight = new Set(); // chống hai quyết định đồng thời gửi hai mail

const config = {
  port: Number(process.env.PORT || 8080),
  pageId: process.env.FACEBOOK_PAGE_ID || "1485452681324442",
  verifyToken: process.env.META_VERIFY_TOKEN || "",
  appSecret: process.env.META_APP_SECRET || "",
  pageAccessToken: process.env.PAGE_ACCESS_TOKEN || "",
  graphVersion: process.env.META_GRAPH_VERSION || "v23.0",
  sumiAppBaseUrl: process.env.SUMI_APP_BASE_URL || "",
  sumiIngestKey: process.env.SUMI_INGEST_KEY || "",
  pollMs: Math.max(3000, Number(process.env.OUTBOX_POLL_MS || 10000)),
  webOrigin: process.env.WEB_ORIGIN || "https://sumi-yakiniku-son-la.onrender.com",
  loyaltyDataFile: process.env.LOYALTY_DATA_FILE || "",
  loyaltyEarnVndPerPoint: Number(process.env.LOYALTY_EARN_VND_PER_POINT || 10000),
  loyaltyRedeemPointValueVnd: Number(process.env.LOYALTY_REDEEM_POINT_VALUE_VND || 500),
  loyaltyDraft: process.env.LOYALTY_DRAFT !== "false",
  menuDataFile: process.env.MENU_DATA_FILE || "",
  availabilityDataFile: process.env.AVAILABILITY_DATA_FILE || path.join(process.cwd(), "data", "availability.json"),
  ownerDataFile: process.env.OWNER_REPORT_DATA_FILE || "",
  employeeDataFile: process.env.EMPLOYEE_DATA_FILE || "",
  ownerAccessCode: process.env.OWNER_ACCESS_CODE || "",
  // Hàng đợi đặt bàn + hộp thư Messenger mặc định ghi file trong thư mục
  // chạy để không mất khi tiến trình khởi động lại trên cùng đĩa; đặt
  // BOOKING_DATA_FILE / MESSENGER_DATA_FILE trỏ Persistent Disk khi có.
  bookingDataFile: process.env.BOOKING_DATA_FILE || path.join(process.cwd(), "data", "booking.json"),
  messengerDataFile: process.env.MESSENGER_DATA_FILE || path.join(process.cwd(), "data", "messenger.json"),
  ownerBackupDataFile: process.env.OWNER_BACKUP_DATA_FILE || path.join(process.cwd(), "data", "owner-backups.json"),
  // Mail xác nhận/từ chối đặt bàn qua Brevo (không cần tên miền)
  // hoặc Resend; chưa đặt khóa + địa chỉ gửi
  // thì không gửi mail và app được báo rõ emailStatus:not_configured.
  bookingEmail: {
    brevoApiKey: process.env.BREVO_API_KEY || "",
    resendApiKey: process.env.RESEND_API_KEY || "",
    from: process.env.BOOKING_EMAIL_FROM || "",
    replyTo: process.env.BOOKING_EMAIL_REPLY_TO || "",
  },
};

// Messenger chỉ coi là đã cấu hình khi đủ verify token + app secret +
// Page access token thật. Thiếu token thì tin vẫn vào hàng đợi, câu trả
// lời soạn sẵn chờ, không gửi gì ra ngoài.
const messengerConfigured = Boolean(config.verifyToken && config.appSecret && config.pageAccessToken);

const bookingQueue = new BookingQueue({ dataFile: config.bookingDataFile });
const messengerInbox = new MessengerInbox({ dataFile: config.messengerDataFile });
const bridge = new Bridge({
  pageId: config.pageId,
  appClient: new SumiAppClient({ baseUrl: config.sumiAppBaseUrl, ingestKey: config.sumiIngestKey }),
  messengerClient: new MessengerClient({ pageId: config.pageId, pageAccessToken: config.pageAccessToken, graphVersion: config.graphVersion }),
  bookingQueue,
  inbox: messengerInbox,
  messengerConfigured,
});
const loyalty = new LoyaltyStore({
  dataFile: config.loyaltyDataFile,
  config: { earnVndPerPoint: config.loyaltyEarnVndPerPoint, redeemPointValueVnd: config.loyaltyRedeemPointValueVnd, draft: config.loyaltyDraft },
});
const menuStore = new MenuStore({ dataFile: config.menuDataFile });
const availability = new AvailabilityStore({ dataFile: config.availabilityDataFile });
const ownerReports = new OwnerReportStore({ dataFile: config.ownerDataFile });
const employees = new EmployeeStore({ dataFile: config.employeeDataFile });
const ownerBackups = new OwnerBackupStore({ dataFile: config.ownerBackupDataFile });
const messengerClient = new MessengerClient({ pageId: config.pageId, pageAccessToken: config.pageAccessToken, graphVersion: config.graphVersion });
const ownerLoginHits = new Map(); // ip -> timestamps, chống dò mã chủ quán
const employeeLoginHits = new Map(); // ip -> timestamps, chống dò mật khẩu nhân viên
const loyaltyHits = new Map(); // ip -> timestamps, chống dò PIN
const bookingHits = new Map(); // ip -> timestamps, chống spam biểu mẫu web
const registerHits = new Map(); // ip -> timestamps, chống spam đăng ký thành viên

function cors(res, req) {
  if (req.headers.origin === config.webOrigin) {
    res.setHeader("access-control-allow-origin", config.webOrigin);
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    res.setHeader("vary", "origin");
  }
}

async function readJson(req, limit = 16384) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return null; }
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": data.length, "cache-control": "no-store" });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/health" && req.method === "GET") {
      return json(res, 200, {
        ok: true,
        service: "sumi-messenger-bridge",
        build: BRIDGE_BUILD,
        pageId: config.pageId,
        messengerConfigured,
        configured: {
          verifyToken: Boolean(config.verifyToken),
          appSecret: Boolean(config.appSecret),
          pageAccessToken: Boolean(config.pageAccessToken),
          sumiAppBaseUrl: Boolean(config.sumiAppBaseUrl),
          sumiIngestKey: Boolean(config.sumiIngestKey),
        },
      });
    }

    // Đặt bàn từ web SUMI -> hàng đợi; app quán kéo về bằng khóa ingest.
    if (url.pathname === "/booking") {
      cors(res, req);
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      if (req.method !== "POST") return json(res, 405, { error: "method_not_allowed" });
      const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
      const now = Date.now();
      const hits = (bookingHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
      if (hits.length >= 5) return json(res, 429, { error: "rate_limited" });
      hits.push(now); bookingHits.set(ip, hits);
      const payload = await readJson(req);
      if (!payload) return json(res, 400, { error: "invalid_json" });
      const { booking, errors } = validateBooking(payload);
      // Web chỉ nhận đặt buổi tối; buổi trưa quán chỉ nhận qua điện thoại.
      if (!errors.includes("time") && !availability.isWebBookableTime(booking.time)) errors.push("time_evening_only");
      if (errors.length) return json(res, 422, { error: "invalid_booking", fields: errors, evening: availability.eveningWindow() });
      // Gửi lại cùng idempotencyKey (mạng chập chờn) là bản gốc, không chặn.
      const isRetry = booking.idempotencyKey && bookingQueue.items.some((i) => i.idempotencyKey === booking.idempotencyKey);
      const guard = isRetry ? { action: "accept" } : guardBooking({ payload, booking, items: bookingQueue.items });
      if (guard.action === "drop") return json(res, 201, { ok: true, id: "00000000-0000-4000-8000-000000000000", duplicate: false });
      if (guard.action === "reject") return json(res, guard.status, { error: guard.error });
      const result = bookingQueue.add(booking);
      if (result.full) return json(res, 503, { error: "queue_full" });
      return json(res, result.duplicate ? 200 : 201, { ok: true, id: result.item.id, duplicate: result.duplicate });
    }
    // ---- Lịch trống đặt bàn: exe đẩy lên, web đọc công khai ----
    // GET công khai: chưa đồng bộ thì synced:false/status:not_synced để
    // web ghi rõ giờ dự kiến, không bịa còn bàn. POST chỉ exe (khóa
    // ingest) đẩy ảnh chụp {days:[{date,closed,note,slots:[{time,
    // status:available|full|closed,tablesLeft,maxPeople}]}], eveningStart,
    // eveningEnd} mỗi lần đồng bộ; {clear:true} để xóa ảnh chụp.
    if (url.pathname === "/booking/availability") {
      cors(res, req);
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      if (req.method === "GET") {
        const peopleRaw = url.searchParams.get("people");
        return json(res, 200, availability.getPublic({
          date: url.searchParams.get("date") || "",
          people: peopleRaw == null || peopleRaw === "" ? null : Number(peopleRaw),
        }));
      }
      if (req.method === "POST") {
        if (!config.sumiIngestKey || !timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey)) {
          return json(res, 403, { error: "forbidden" });
        }
        const payload = await readJson(req, 262144);
        if (!payload) return json(res, 400, { error: "invalid_json" });
        return json(res, 200, availability.set(payload));
      }
      return json(res, 405, { error: "method_not_allowed" });
    }
    if (url.pathname === "/booking/queue" || url.pathname === "/booking/ack") {
      if (!config.sumiIngestKey || !timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey)) {
        return json(res, 403, { error: "forbidden" });
      }
      if (url.pathname === "/booking/queue" && req.method === "GET") {
        return json(res, 200, { ok: true, items: bookingQueue.pull(20) });
      }
      if (url.pathname === "/booking/ack" && req.method === "POST") {
        const payload = await readJson(req);
        if (!payload?.id) return json(res, 400, { error: "missing_id" });
        return json(res, 200, { ok: bookingQueue.ack(String(payload.id)) });
      }
      return json(res, 405, { error: "method_not_allowed" });
    }

    // ---- Quyết định nhận/từ chối bàn từ app -> mail về Gmail khách ----
    // App bấm Đồng ý nhận bàn / Từ chối (hết bàn) gọi POST /booking/decision
    // {id, decision:"accepted"|"rejected", reason?, tableName?} kèm khóa
    // ingest. Khách có Gmail + mail đã cấu hình thì gửi thật qua Resend;
    // chưa cấu hình trả emailStatus:"not_configured" (không bịa đã gửi),
    // khách không điền Gmail trả "no_email". Gửi lại cùng quyết định đã
    // gửi thành công thì duplicate:true, không gửi mail hai lần.
    if (url.pathname === "/booking/decision") {
      if (!config.sumiIngestKey || !timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey)) {
        return json(res, 403, { error: "forbidden" });
      }
      if (req.method !== "POST") return json(res, 405, { error: "method_not_allowed" });
      const payload = await readJson(req);
      const decision = String(payload?.decision || "");
      if (!payload?.id || !["accepted", "rejected"].includes(decision)) {
        return json(res, 422, { error: "invalid_decision" });
      }
      let item = bookingQueue.findById(String(payload.id));
      let restoreErrors = [];
      if (!item) {
        // Cầu nối deploy/khởi động lại (đĩa tạm Render) có thể mất hàng
        // đợi; app gửi kèm dữ liệu đặt bàn (lồng nhau hoặc phẳng như exe
        // 3.12.0) thì khôi phục đúng id gốc để vẫn gửi mail, không 404.
        const { booking, errors } = normalizeDecisionBooking(payload);
        restoreErrors = errors;
        if (!errors.length) item = bookingQueue.restore(String(payload.id), booking).item;
      } else if (!item.email && (payload.email || payload.booking?.email)) {
        // Bản ghi còn nhưng thiếu Gmail (dữ liệu cũ): lấy Gmail app gửi kèm.
        const { booking, errors } = normalizeDecisionBooking(payload);
        if (!errors.length && booking.email) { item.email = booking.email; bookingQueue.save(); }
      }
      console.log(`[bridge] booking decision id=${String(payload.id).slice(0, 40)} decision=${decision} found=${Boolean(item)} restored=${Boolean(item?.restoredFromApp)} errors=${restoreErrors.join(",") || "-"}`);
      if (!item) return json(res, 404, { error: "booking_not_found", build: BRIDGE_BUILD, errors: restoreErrors });
      const extra = {
        reason: String(payload.reason || "").slice(0, 200),
        tableName: String(payload.tableName || "").slice(0, 60),
      };
      if (item.decision === decision && item.emailStatus === "sent") {
        return json(res, 200, { ok: true, id: item.id, decision, emailStatus: "sent", duplicate: true });
      }
      // Một đặt bàn chỉ một quyết định: quyết định trái chiều sau khi đã
      // chốt không ghi đè, không gửi mail thứ hai mâu thuẫn mail đầu.
      if (item.decision && item.decision !== decision) {
        return json(res, 409, { ok: false, id: item.id, decision: item.decision, emailStatus: item.emailStatus || "", error: "decision_conflict" });
      }
      if (decisionInFlight.has(item.id)) {
        return json(res, 409, { ok: false, id: item.id, decision, emailStatus: "email_pending", error: "decision_in_flight" });
      }
      decisionInFlight.add(item.id);
      // Ghi quyết định + email_pending TRƯỚC khi gọi Brevo: Brevo lỗi hay
      // tiến trình chết giữa chừng thì quyết định vẫn đứng, bấm lại chỉ
      // gửi lại mail, không đổi trạng thái đặt bàn.
      bookingQueue.recordDecision(item.id, { decision, ...extra, emailStatus: "email_pending" });
      let sent;
      try {
        sent = await sendBookingDecisionEmail({
          booking: item, decision, extra, config: config.bookingEmail,
        });
      } finally {
        decisionInFlight.delete(item.id);
      }
      bookingQueue.recordDecision(item.id, {
        decision, ...extra, emailStatus: sent.emailStatus, emailId: sent.emailId || "",
      });
      return json(res, sent.ok ? 200 : 502, {
        ok: sent.ok, id: item.id, decision,
        emailStatus: sent.emailStatus, duplicate: false,
        ...(sent.error ? { error: sent.error } : {}),
      });
    }

    // ---- Tích điểm: app là nguồn chính, cầu nối giữ bản sao + hàng đợi đổi điểm ----
    if (url.pathname.startsWith("/loyalty/")) {
      cors(res, req);
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      const ingestOk = config.sumiIngestKey && timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey);
      if (url.pathname === "/loyalty/config" && req.method === "GET") {
        return json(res, 200, { ok: true, config: loyalty.publicView({ phone: "", name: "", balance: 0, lifetime: 0 }).config, rewards: loyalty.config.rewards, tiers: loyalty.config.tiers });
      }
      if (url.pathname === "/loyalty/lookup" && req.method === "POST") {
        const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
        const now = Date.now();
        const hits = (loyaltyHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
        if (hits.length >= 10) return json(res, 429, { error: "rate_limited" });
        hits.push(now); loyaltyHits.set(ip, hits);
        const payload = await readJson(req);
        const member = payload && loyalty.verifyPin(payload.phone, payload.pin);
        if (!member) return json(res, 401, { error: "invalid_credentials" });
        return json(res, 200, { ok: true, token: signLookupToken(member.phone, config.sumiIngestKey), member: loyalty.publicView(member) });
      }
      if (url.pathname === "/loyalty/register" && req.method === "POST") {
        const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
        const now = Date.now();
        const hits = (registerHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
        if (hits.length >= 5) return json(res, 429, { error: "rate_limited" });
        hits.push(now); registerHits.set(ip, hits);
        const payload = await readJson(req);
        if (!payload) return json(res, 400, { error: "invalid_json" });
        const result = loyalty.registerMember(payload);
        if (result.error) {
          return json(res, result.error === "phone_already_registered" ? 409 : 422, { error: result.error });
        }
        return json(res, 201, result);
      }
      if (url.pathname === "/loyalty/redeem-request" && req.method === "POST") {
        const phone = verifyLookupToken(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), config.sumiIngestKey);
        if (!phone) return json(res, 401, { error: "invalid_token" });
        const payload = await readJson(req);
        const result = loyalty.requestRedeem(phone, String(payload?.rewardId || ""));
        if (result.error) return json(res, 422, { error: result.error });
        return json(res, 201, result);
      }
      // Các đường dưới đây chỉ app quán gọi, bắt buộc khóa ingest.
      if (!ingestOk) return json(res, 403, { error: "forbidden" });
      if (url.pathname === "/loyalty/members" && req.method === "POST") {
        const payload = await readJson(req);
        const result = payload ? loyalty.upsertMember(payload) : { error: "invalid_json" };
        return json(res, result.error ? 422 : 200, result);
      }
      if (url.pathname === "/loyalty/events" && req.method === "POST") {
        const payload = await readJson(req);
        const result = payload ? loyalty.applyEvent(payload) : { error: "invalid_json" };
        return json(res, result.error ? 422 : 200, result);
      }
      if (url.pathname === "/loyalty/queue" && req.method === "GET") {
        return json(res, 200, { ok: true, items: loyalty.pullRedeemQueue(20) });
      }
      if (url.pathname === "/loyalty/register-queue" && req.method === "GET") {
        return json(res, 200, { ok: true, items: loyalty.pullRegisterQueue(50) });
      }
      if (url.pathname === "/loyalty/register-ack" && req.method === "POST") {
        const payload = await readJson(req);
        if (!payload?.id) return json(res, 400, { error: "missing_id" });
        const result = loyalty.ackRegister(String(payload.id), {
          // Exe gửi activated/rejected, bản cũ gửi approved — nhận cả hai,
          // từ chối rõ ràng thì không kích hoạt/cộng điểm giới thiệu.
          approved: payload.rejected === true || payload.activated === false || payload.approved === false
            ? false
            : payload.approved === true || payload.activated === true || payload.ok === true,
          reason: payload.reason || "",
        });
        return json(res, result.error ? 404 : 200, result);
      }
      if (url.pathname === "/loyalty/ack" && req.method === "POST") {
        const payload = await readJson(req);
        if (!payload?.id) return json(res, 400, { error: "missing_id" });
        const result = loyalty.ackRedeem(String(payload.id), { approved: Boolean(payload.approved), reason: payload.reason || "", voucherCode: payload.voucherCode || "" });
        return json(res, result.error ? 404 : 200, result);
      }
      return json(res, 404, { error: "not_found" });
    }

    // ---- Thực đơn đồng bộ từ POS LAN ra web ----
    // POS tại quán là nguồn chính của món/giá/hết món; app đẩy ảnh chụp
    // thực đơn lên đây (khóa ingest), web khách đọc công khai. QR gọi món
    // không đi qua cầu nối: QR chỉ dùng mạng LAN quán, trỏ thẳng máy chủ POS.
    if (url.pathname === "/menu") {
      cors(res, req);
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      if (req.method === "GET") {
        const snap = menuStore.get();
        if (!snap) return json(res, 404, { error: "menu_not_synced" });
        return json(res, 200, { ok: true, ...snap });
      }
      if (req.method === "POST") {
        if (!config.sumiIngestKey || !timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey)) {
          return json(res, 403, { error: "forbidden" });
        }
        const payload = await readJson(req, 262144);
        if (!payload) return json(res, 400, { error: "invalid_json" });
        const result = menuStore.set(payload);
        return json(res, result.error ? 422 : 200, result);
      }
      return json(res, 405, { error: "method_not_allowed" });
    }

    // ---- Web nhân viên: exe đẩy ảnh chụp, nhân viên đăng nhập tài khoản app ----
    // Nhân viên chỉ xem dữ liệu của chính mình. Yêu cầu từ web vào hàng đợi
    // cho exe kéo về nhập rồi ack; passwordHash không bao giờ trả ra.
    if (url.pathname.startsWith("/employee/")) {
      cors(res, req);
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      const ingestOk = config.sumiIngestKey && timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey);
      if (url.pathname === "/employee/snapshot" && req.method === "POST") {
        if (!ingestOk) return json(res, 403, { error: "forbidden" });
        const payload = await readJson(req, 2097152);
        if (!payload) return json(res, 400, { error: "invalid_json" });
        const result = employees.setSnapshot(payload);
        return json(res, result.error ? 422 : 200, result);
      }
      if (url.pathname === "/employee/queue" && req.method === "GET") {
        if (!ingestOk) return json(res, 403, { error: "forbidden" });
        return json(res, 200, { ok: true, items: employees.queue(100) });
      }
      if (url.pathname === "/employee/ack" && req.method === "POST") {
        if (!ingestOk) return json(res, 403, { error: "forbidden" });
        const payload = await readJson(req);
        if (!payload?.id) return json(res, 400, { error: "missing_id" });
        const result = employees.ack(String(payload.id), payload.kiboId || "");
        return json(res, result.error ? 404 : 200, result);
      }
      if (url.pathname === "/employee/login" && req.method === "POST") {
        const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
        const now = Date.now();
        const hits = (employeeLoginHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
        if (hits.length >= 10) return json(res, 429, { error: "rate_limited" });
        hits.push(now); employeeLoginHits.set(ip, hits);
        if (!config.sumiIngestKey) return json(res, 503, { error: "employee_not_configured" });
        const payload = await readJson(req);
        const employee = payload ? employees.login(payload.username, payload.password) : null;
        if (!employee) return json(res, 401, { error: "invalid_credentials" });
        return json(res, 200, {
          ok: true,
          token: signEmployeeToken(employee, config.sumiIngestKey),
          employee: { staffId: employee.staffId, displayName: employee.displayName, position: employee.position },
        });
      }
      const session = verifyEmployeeToken(
        String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), config.sumiIngestKey);
      if (!session) return json(res, 401, { error: "invalid_token" });
      if (url.pathname === "/employee/me" && req.method === "GET") {
        const me = employees.me(session.staffId);
        if (!me) return json(res, 401, { error: "invalid_token" });
        return json(res, 200, { ok: true, ...me });
      }
      if (url.pathname === "/employee/requests" && req.method === "POST") {
        const payload = await readJson(req);
        if (!payload) return json(res, 400, { error: "invalid_json" });
        const result = employees.createRequest(session.staffId, payload);
        if (result.error) return json(res, result.error === "not_found" ? 401 : 422, { error: result.error });
        return json(res, result.duplicate ? 200 : 201,
          { ok: true, id: result.id, status: result.status, duplicate: result.duplicate });
      }
      return json(res, 404, { error: "not_found" });
    }

    // ---- Hộp thư Messenger: exe kéo tin chờ xử lý về, ack khi đã xử lý ----
    if (url.pathname === "/messenger/queue" || url.pathname === "/messenger/ack" || url.pathname === "/messenger/replies") {
      if (!config.sumiIngestKey || !timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey)) {
        return json(res, 403, { error: "forbidden" });
      }
      if (url.pathname === "/messenger/queue" && req.method === "GET") {
        return json(res, 200, { ok: true, messengerConfigured, items: messengerInbox.queue(50) });
      }
      if (url.pathname === "/messenger/ack" && req.method === "POST") {
        const payload = await readJson(req);
        if (!payload?.id) return json(res, 400, { error: "missing_id" });
        const result = messengerInbox.ack(String(payload.id));
        return json(res, result.error ? 404 : 200, result);
      }
      if (url.pathname === "/messenger/replies" && req.method === "POST") {
        const payload = await readJson(req, 65536);
        const psid = String(payload?.psid || payload?.recipientId || payload?.senderId || "").trim();
        const text = String(payload?.text || payload?.message || "").trim();
        if (!psid || !text) return json(res, 422, { error: "missing_recipient_or_text" });
        if (!messengerConfigured) {
          // Chưa nối Meta thật: không gửi, báo rõ để exe giữ hàng đợi.
          return json(res, 200, { ok: true, sent: false, status: "queued_no_token", messengerConfigured: false });
        }
        try {
          await messengerClient.sendText(psid, text);
          return json(res, 200, { ok: true, sent: true, status: "sent" });
        } catch (e) {
          return json(res, 502, { ok: false, sent: false, status: "send_failed", error: String(e.message || e).slice(0, 200) });
        }
      }
      return json(res, 405, { error: "method_not_allowed" });
    }

    // ---- Cổng quản lý thống nhất: app quản lý + chủ quán + QR LAN ----
    if (url.pathname === "/manage" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "x-robots-tag": "noindex,nofollow", "referrer-policy": "no-referrer" });
      return res.end(MANAGE_PAGE_HTML);
    }
    if (url.pathname === "/manage/status" && req.method === "GET") {
      cors(res, req);
      const snap = menuStore.get();
      return json(res, 200, {
        ok: true,
        build: BRIDGE_BUILD,
        links: MANAGE_LINKS,
        menuSynced: Boolean(snap),
        availabilitySynced: Boolean(availability.snapshot),
        availabilitySyncedAt: availability.snapshot?.syncedAt || null,
        bookingEvening: availability.eveningWindow(),
        bookingEmailConfigured: bookingEmailConfigured(config.bookingEmail),
        menuSyncedAt: snap?.syncedAt || null,
        loyaltyDraft: config.loyaltyDraft,
        earnVndPerPoint: config.loyaltyEarnVndPerPoint,
        redeemPointValueVnd: config.loyaltyRedeemPointValueVnd,
        ownerConfigured: Boolean(config.ownerAccessCode),
        employeeSyncedAt: employees.snapshot?.syncedAt || null,
        qrOrdering: "lan_only",
        messengerConfigured,
        messenger: {
          configured: messengerConfigured,
          verifyTokenSet: Boolean(config.verifyToken),
          appSecretSet: Boolean(config.appSecret),
          pageAccessTokenSet: Boolean(config.pageAccessToken),
          ...messengerInbox.counts(),
        },
        queues: {
          bookingPending: bookingQueue.pull(1000).length,
          loyaltyRedeemPending: loyalty.pullRedeemQueue(1000).length,
          loyaltyRegisterPending: loyalty.pullRegisterQueue(1000).length,
          employeeRequestPending: employees.queue(1000).length,
        },
        // Tình trạng từng kho dữ liệu: có dữ liệu chưa, lần ghi cuối.
        // Đĩa Render free là tạm nên đây không phải cam kết bền tuyệt đối.
        stores: {
          loyalty: loyalty.storageStatus(),
          employee: employees.storageStatus(),
          menu: menuStore.storageStatus(),
          owner: ownerReports.storageStatus(),
          booking: bookingQueue.storageStatus(),
          availability: availability.storageStatus(),
          messenger: messengerInbox.storageStatus(),
          ownerBackups: ownerBackups.storageStatus(),
        },
      });
    }

    // ---- Khu riêng chủ quán: báo cáo kết ca POS LAN đẩy lên ----
    // Không link trên web khách, đăng nhập mã riêng mới xem. App đẩy báo
    // cáo bằng khóa ingest; đọc báo cáo bắt buộc token phiên chủ quán.
    if (url.pathname === "/owner" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "x-robots-tag": "noindex,nofollow", "referrer-policy": "no-referrer" });
      return res.end(OWNER_PAGE_HTML);
    }
    if (url.pathname.startsWith("/owner/")) {
      if (url.pathname === "/owner/login" && req.method === "POST") {
        const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
        const now = Date.now();
        const hits = (ownerLoginHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
        if (hits.length >= 10) return json(res, 429, { error: "rate_limited" });
        hits.push(now); ownerLoginHits.set(ip, hits);
        if (!config.ownerAccessCode) return json(res, 503, { error: "owner_code_not_set" });
        const payload = await readJson(req);
        if (!ownerCodeMatches(payload?.code, config.ownerAccessCode)) {
          return json(res, 401, { error: "invalid_code" });
        }
        return json(res, 200, { ok: true, token: signOwnerToken(config.sumiIngestKey) });
      }
      if (url.pathname === "/owner/reports" && req.method === "POST") {
        if (!config.sumiIngestKey || !timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey)) {
          return json(res, 403, { error: "forbidden" });
        }
        const payload = await readJson(req, 1048576);
        if (!payload) return json(res, 400, { error: "invalid_json" });
        const result = ownerReports.add(payload);
        return json(res, result.error ? 422 : 200, result);
      }
      if (url.pathname === "/owner/backups" && req.method === "POST") {
        if (!config.sumiIngestKey || !timingSafeEqualText(req.headers["x-sumi-ingest-key"] || "", config.sumiIngestKey)) {
          return json(res, 403, { error: "forbidden" });
        }
        const payload = await readJson(req, 12 * 1024 * 1024);
        if (!payload) return json(res, 400, { error: "invalid_json_or_too_large" });
        const result = ownerBackups.add(payload);
        return json(res, result.error ? 422 : 200, result);
      }
      const ownerOk = verifyOwnerToken(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), config.sumiIngestKey);
      if (!ownerOk) return json(res, 401, { error: "invalid_token" });
      if (url.pathname === "/owner/reports" && req.method === "GET") {
        return json(res, 200, { ok: true, reports: ownerReports.list() });
      }
      if (url.pathname === "/owner/backups" && req.method === "GET") {
        return json(res, 200, { ok: true, backups: ownerBackups.list() });
      }
      const backupDetail = url.pathname.match(/^\/owner\/backups\/(.+)$/);
      if (backupDetail && req.method === "GET") {
        const backup = ownerBackups.get(decodeURIComponent(backupDetail[1]));
        if (!backup) return json(res, 404, { error: "not_found" });
        return json(res, 200, { ok: true, backup });
      }
      const detail = url.pathname.match(/^\/owner\/reports\/(.+)$/);
      if (detail && req.method === "GET") {
        const report = ownerReports.get(decodeURIComponent(detail[1]));
        if (!report) return json(res, 404, { error: "not_found" });
        return json(res, 200, { ok: true, report });
      }
      return json(res, 404, { error: "not_found" });
    }
    if (url.pathname !== "/webhook/messenger") return json(res, 404, { error: "not_found" });
    if (req.method === "GET") {
      const { ok, challenge } = verifyWebhookChallenge({
        mode: url.searchParams.get("hub.mode"),
        token: url.searchParams.get("hub.verify_token"),
        challenge: url.searchParams.get("hub.challenge"),
      }, config.verifyToken);
      if (!ok) return json(res, 403, { error: "verify_token_mismatch" });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end(challenge);
    }
    if (req.method !== "POST") return json(res, 405, { error: "method_not_allowed" });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) return json(res, 413, { error: "payload_too_large" });
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks);
    if (!verifyMetaSignature(rawBody, req.headers["x-hub-signature-256"], config.appSecret)) {
      return json(res, 403, { error: "invalid_signature" });
    }
    let payload;
    try { payload = JSON.parse(rawBody.toString("utf8")); }
    catch { return json(res, 400, { error: "invalid_json" }); }
    // Trả Meta ngay, xử lý nền; chống trùng ở bridge và app.
    json(res, 200, { ok: true });
    bridge.handlePayload(payload).catch((error) => console.error(`[bridge] webhook processing failed: ${error.message}`));
  } catch (error) {
    console.error(`[bridge] request failed: ${error.message}`);
    if (!res.headersSent) json(res, 500, { error: "internal_error" });
  }
});

server.listen(config.port, "0.0.0.0", () => {
  console.log(`[bridge] listening on ${config.port}; webhook=/webhook/messenger health=/health`);
});
const timer = setInterval(() => {
  if (config.sumiAppBaseUrl && config.sumiIngestKey && config.pageAccessToken) {
    bridge.flushOutbox().catch((error) => console.error(`[bridge] outbox poll failed: ${error.message}`));
  }
}, config.pollMs);
timer.unref?.();
