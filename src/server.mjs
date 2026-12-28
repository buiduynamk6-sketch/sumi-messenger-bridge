import http from "node:http";
import { Bridge, MessengerClient, SumiAppClient, timingSafeEqualText, verifyMetaSignature } from "./bridge.mjs";
import { BookingQueue, validateBooking } from "./booking.mjs";
import { LoyaltyStore, signLookupToken, verifyLookupToken } from "./loyalty.mjs";
import { MenuStore } from "./menu.mjs";
import { OwnerReportStore, signOwnerToken, verifyOwnerToken, ownerCodeMatches } from "./owner-report.mjs";
import { EmployeeStore, signEmployeeToken, verifyEmployeeToken } from "./employee.mjs";
import { OWNER_PAGE_HTML } from "./owner-page.mjs";
import { MANAGE_LINKS, MANAGE_PAGE_HTML } from "./manage-page.mjs";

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
  ownerDataFile: process.env.OWNER_REPORT_DATA_FILE || "",
  employeeDataFile: process.env.EMPLOYEE_DATA_FILE || "",
  ownerAccessCode: process.env.OWNER_ACCESS_CODE || "",
};

const bridge = new Bridge({
  pageId: config.pageId,
  appClient: new SumiAppClient({ baseUrl: config.sumiAppBaseUrl, ingestKey: config.sumiIngestKey }),
  messengerClient: new MessengerClient({ pageId: config.pageId, pageAccessToken: config.pageAccessToken, graphVersion: config.graphVersion }),
});

const bookingQueue = new BookingQueue();
const loyalty = new LoyaltyStore({
  dataFile: config.loyaltyDataFile,
  config: { earnVndPerPoint: config.loyaltyEarnVndPerPoint, redeemPointValueVnd: config.loyaltyRedeemPointValueVnd, draft: config.loyaltyDraft },
});
const menuStore = new MenuStore({ dataFile: config.menuDataFile });
const ownerReports = new OwnerReportStore({ dataFile: config.ownerDataFile });
const employees = new EmployeeStore({ dataFile: config.employeeDataFile });
const ownerLoginHits = new Map(); // ip -> timestamps, chống dò mã chủ quán
const employeeLoginHits = new Map(); // ip -> timestamps, chống dò mật khẩu nhân viên
const loyaltyHits = new Map(); // ip -> timestamps, chống dò PIN
const bookingHits = new Map(); // ip -> timestamps, chống spam biểu mẫu web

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
        pageId: config.pageId,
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
      if (errors.length) return json(res, 422, { error: "invalid_booking", fields: errors });
      const result = bookingQueue.add(booking);
      if (result.full) return json(res, 503, { error: "queue_full" });
      return json(res, result.duplicate ? 200 : 201, { ok: true, id: result.item.id, duplicate: result.duplicate });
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
      if (url.pathname === "/loyalty/ack" && req.method === "POST") {
        const payload = await readJson(req);
        if (!payload?.id) return json(res, 400, { error: "missing_id" });
        const result = loyalty.ackRedeem(String(payload.id), { approved: Boolean(payload.approved), reason: payload.reason || "" });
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
        links: MANAGE_LINKS,
        menuSynced: Boolean(snap),
        menuSyncedAt: snap?.syncedAt || null,
        loyaltyDraft: config.loyaltyDraft,
        earnVndPerPoint: config.loyaltyEarnVndPerPoint,
        redeemPointValueVnd: config.loyaltyRedeemPointValueVnd,
        ownerConfigured: Boolean(config.ownerAccessCode),
        employeeSyncedAt: employees.snapshot?.syncedAt || null,
        qrOrdering: "lan_only",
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
      const ownerOk = verifyOwnerToken(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), config.sumiIngestKey);
      if (!ownerOk) return json(res, 401, { error: "invalid_token" });
      if (url.pathname === "/owner/reports" && req.method === "GET") {
        return json(res, 200, { ok: true, reports: ownerReports.list() });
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
      const ok = url.searchParams.get("hub.mode") === "subscribe" &&
        timingSafeEqualText(url.searchParams.get("hub.verify_token") || "", config.verifyToken);
      if (!ok) return json(res, 403, { error: "verify_token_mismatch" });
      const challenge = url.searchParams.get("hub.challenge") || "";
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
