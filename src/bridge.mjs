import crypto from "node:crypto";
import { readJsonWithBackup, storageStatus, writeJsonWithBackup } from "./json-store.mjs";
import { validateBooking } from "./booking.mjs";

export function timingSafeEqualText(a, b) {
  const aa = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

export function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !signatureHeader?.startsWith("sha256=")) return false;
  const expected = crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return timingSafeEqualText(signatureHeader.slice(7).toLowerCase(), expected);
}

// Kiểm tra webhook lúc Meta đăng ký: đúng verify token mới trả challenge.
// Chưa đặt META_VERIFY_TOKEN thì luôn từ chối (token rỗng không được khớp).
export function verifyWebhookChallenge({ mode, token, challenge } = {}, verifyToken) {
  const ok = Boolean(verifyToken) && mode === "subscribe" &&
    timingSafeEqualText(token || "", verifyToken);
  return { ok, challenge: ok ? String(challenge || "") : "" };
}

export function extractMessengerEvents(payload, pageId) {
  const events = [];
  if (payload?.object !== "page" || !Array.isArray(payload.entry)) return events;
  for (const entry of payload.entry) {
    if (pageId && String(entry.id) !== String(pageId)) continue;
    for (const event of entry.messaging || []) {
      const senderId = String(event.sender?.id || "");
      if (!senderId || senderId === String(pageId) || event.message?.is_echo) continue;
      const text = String(event.message?.text || event.postback?.title || event.postback?.payload || "").trim();
      if (!text) continue;
      const externalMessageId = String(event.message?.mid || event.postback?.mid || `${senderId}:${event.timestamp || ""}:${text}`);
      events.push({
        source: "messenger",
        text: text.slice(0, 4000),
        senderId,
        senderName: "",
        conversationId: `messenger:${pageId}:${senderId}`,
        externalMessageId,
        receivedAt: event.timestamp ? new Date(Number(event.timestamp)).toISOString() : new Date().toISOString(),
      });
    }
  }
  return events;
}

export class SumiAppClient {
  constructor({ baseUrl, ingestKey, fetchImpl = fetch, timeoutMs = 10000 }) {
    this.baseUrl = String(baseUrl || "").replace(/\/$/, "");
    this.ingestKey = ingestKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }
  async action(action, args) {
    if (!this.baseUrl) throw new Error("SUMI_APP_BASE_URL chưa được đặt");
    const response = await this.fetchImpl(`${this.baseUrl}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, args: { ...args, ingestKey: this.ingestKey } }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.error) throw new Error(body.error || `SUMI app HTTP ${response.status}`);
    return body.data ?? body;
  }
  ingest(event) { return this.action("ingestMessengerMessage", event); }
  async outbox(limit = 20) {
    const data = await this.action("getMessengerOutbox", { limit });
    return Array.isArray(data) ? data : data?.messages || data?.items || [];
  }
  mark(messageId, status, errorMessage = "") {
    return this.action("markMessengerReplySent", { messageId, status, errorMessage: String(errorMessage).slice(0, 300) });
  }
}

export class MessengerClient {
  constructor({ pageId, pageAccessToken, graphVersion = "v23.0", fetchImpl = fetch, timeoutMs = 10000, graphBaseUrl = "https://graph.facebook.com" }) {
    this.pageId = pageId;
    this.pageAccessToken = pageAccessToken;
    this.graphVersion = graphVersion;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.graphBaseUrl = graphBaseUrl.replace(/\/$/, "");
  }
  async sendText(psid, text) {
    if (!this.pageAccessToken) throw new Error("PAGE_ACCESS_TOKEN chưa được đặt");
    const response = await this.fetchImpl(`${this.graphBaseUrl}/${this.graphVersion}/${this.pageId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.pageAccessToken}` },
      body: JSON.stringify({ recipient: { id: String(psid) }, messaging_type: "RESPONSE", message: { text: String(text).slice(0, 2000) } }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.error) throw new Error(body.error?.message || `Messenger HTTP ${response.status}`);
    return body;
  }
  async senderName(psid) {
    if (!this.pageAccessToken) return "";
    try {
      const url = `${this.graphBaseUrl}/${this.graphVersion}/${encodeURIComponent(psid)}?fields=first_name,last_name`;
      const response = await this.fetchImpl(url, { headers: { authorization: `Bearer ${this.pageAccessToken}` }, signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response.ok) return "";
      const body = await response.json();
      return [body.first_name, body.last_name].filter(Boolean).join(" ").slice(0, 120);
    } catch { return ""; }
  }
}

export class Bridge {
  // Hai chế độ: hàng đợi (bookingQueue + inbox: exe POS kéo đặt bàn/tin
  // nhắn về, kiến trúc hiện tại) hoặc app cũ (appClient nhận tin qua
  // /actions). Có inbox thì dùng chế độ hàng đợi, không gửi tin vào app
  // nữa để một yêu cầu đặt bàn không bị tạo hai nơi.
  // messengerConfigured = đã có PAGE_ACCESS_TOKEN thật để gửi trả lời;
  // chưa có thì câu trả lời chỉ soạn sẵn nằm trong hàng đợi.
  constructor({ appClient, messengerClient, pageId, logger = console, dedupeTtlMs = 24 * 3600 * 1000, bookingQueue = null, inbox = null, messengerConfigured = false }) {
    this.appClient = appClient;
    this.messengerClient = messengerClient;
    this.pageId = pageId;
    this.logger = logger;
    this.dedupeTtlMs = dedupeTtlMs;
    this.seen = new Map();
    this.outboxBusy = false;
    this.bookingQueue = bookingQueue;
    this.inbox = inbox;
    this.messengerConfigured = Boolean(messengerConfigured);
  }
  async handleQueuedEvent(event) {
    if (this.messengerConfigured) {
      event.senderName = await this.messengerClient.senderName(event.senderId).catch(() => "");
    }
    const parsed = parseBookingText(event.text, { receivedAt: event.receivedAt, senderName: event.senderName });
    let bookingId = "";
    let status = "awaiting_staff";
    if (parsed.complete && this.bookingQueue) {
      const result = this.bookingQueue.add({
        ...parsed.booking, source: "messenger",
        idempotencyKey: `messenger:${event.externalMessageId}`,
      });
      bookingId = result.item?.id || "";
      status = result.full ? "awaiting_staff" : "booking_created";
    } else if (parsed.bookingIntent) {
      status = "awaiting_info";
    }
    const replyDraft = bookingReplyDraft(parsed);
    const { item, duplicate } = this.inbox.add({
      id: crypto.randomUUID(),
      externalMessageId: event.externalMessageId,
      senderId: event.senderId, senderName: event.senderName || "",
      text: event.text, receivedAt: event.receivedAt,
      status, bookingId,
      missing: parsed.bookingIntent ? parsed.missing : [],
      booking: parsed.bookingIntent ? parsed.booking : null,
      replyDraft,
      replyStatus: replyDraft ? "queued_no_token" : "queued_staff",
      replyError: "", createdAt: new Date().toISOString(),
    });
    if (duplicate) return { duplicate: true, status: item.status };
    if (replyDraft && this.messengerConfigured) {
      try {
        await this.messengerClient.sendText(event.senderId, replyDraft);
        this.inbox.update(item.id, { replyStatus: "sent", replySentAt: new Date().toISOString() });
      } catch (error) {
        this.inbox.update(item.id, { replyStatus: "failed", replyError: String(error.message).slice(0, 300) });
        this.logger.error?.(`[bridge] messenger reply failed: ${error.message}`);
      }
    }
    return { duplicate: false, status };
  }
  pruneSeen(now = Date.now()) {
    for (const [id, at] of this.seen) if (now - at > this.dedupeTtlMs) this.seen.delete(id);
  }
  async handlePayload(payload) {
    this.pruneSeen();
    let accepted = 0, duplicates = 0, bookings = 0, awaitingInfo = 0;
    for (const event of extractMessengerEvents(payload, this.pageId)) {
      if (this.inbox?.has(event.externalMessageId)) { duplicates++; continue; }
      if (this.seen.has(event.externalMessageId)) { duplicates++; continue; }
      if (this.inbox) {
        const result = await this.handleQueuedEvent(event);
        if (result.duplicate) { duplicates++; continue; }
        accepted++;
        if (result.status === "booking_created") bookings++;
        if (result.status === "awaiting_info") awaitingInfo++;
        this.logger.info?.(`[bridge] messenger ${event.externalMessageId} -> ${result.status}`);
        continue;
      }
      this.seen.set(event.externalMessageId, Date.now());
      try {
        event.senderName = await this.messengerClient.senderName(event.senderId);
        await this.appClient.ingest(event);
        accepted++;
        this.logger.info?.(`[bridge] accepted message ${event.externalMessageId}`);
      } catch (error) {
        this.seen.delete(event.externalMessageId);
        this.logger.error?.(`[bridge] ingest failed: ${error.message}`);
        throw error;
      }
    }
    if (accepted && !this.inbox) await this.flushOutbox().catch((e) => this.logger.error?.(`[bridge] outbox failed: ${e.message}`));
    return this.inbox ? { accepted, duplicates, bookings, awaitingInfo } : { accepted, duplicates };
  }
  async flushOutbox() {
    if (this.inbox || !this.appClient) return { sent: 0, failed: 0, skipped: true };
    if (this.outboxBusy) return { sent: 0, failed: 0, skipped: true };
    this.outboxBusy = true;
    let sent = 0, failed = 0;
    try {
      const messages = await this.appClient.outbox(20);
      for (const item of messages) {
        const messageId = Number(item.messageId ?? item.id);
        const psid = item.senderId ?? item.psid ?? item.recipientId;
        const text = item.text ?? item.body ?? item.content;
        if (!messageId || !psid || !text) continue;
        try {
          await this.messengerClient.sendText(psid, text);
          await this.appClient.mark(messageId, "sent");
          sent++;
        } catch (error) {
          failed++;
          await this.appClient.mark(messageId, "failed", error.message).catch(() => {});
          this.logger.error?.(`[bridge] send failed for outbox ${messageId}: ${error.message}`);
        }
      }
      return { sent, failed };
    } finally { this.outboxBusy = false; }
  }
}

// ---- Đọc tin Messenger thành yêu cầu đặt bàn ----
// Khách nhắn tự do, cầu nối trích tên / số điện thoại / ngày / giờ / số
// người / bàn mong muốn. Đủ thông tin thì tạo hàng đợi đặt bàn cho exe kéo
// về; thiếu thì xếp hàng chờ và soạn sẵn câu hỏi thêm. Câu trả lời chỉ gửi
// thật khi đã có PAGE_ACCESS_TOKEN thật; chưa có thì nằm trong hàng đợi,
// trạng thái rõ ràng, không gửi gì ra ngoài.
const MISSING_LABELS = {
  name: "tên của bạn", phone: "số điện thoại", date: "ngày bạn muốn tới",
  time: "giờ bạn muốn tới", people: "số người",
};

function vnDateParts(iso) {
  // Việt Nam UTC+7 quanh năm, không giờ mùa hè.
  const shifted = new Date(new Date(iso).getTime() + 7 * 3600 * 1000);
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}
function isoDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return "";
  return dt.toISOString().slice(0, 10);
}
function addDays(base, days) {
  const dt = new Date(Date.UTC(base.y, base.m - 1, base.d + days));
  return dt.toISOString().slice(0, 10);
}

export function parseBookingText(text, { receivedAt = new Date().toISOString(), senderName = "" } = {}) {
  const raw = String(text || "");
  const lower = raw.toLowerCase();
  const today = vnDateParts(receivedAt);
  const todayIso = isoDate(today.y, today.m, today.d);

  let phone = "";
  const phoneMatch = raw.match(/(?:\+84|84|0)(?:[\s.-]?\d){9}\b/);
  if (phoneMatch) {
    let digits = phoneMatch[0].replace(/\D/g, "");
    if (digits.startsWith("84") && digits.length === 11) digits = "0" + digits.slice(2);
    if (/^0\d{9}$/.test(digits)) phone = digits;
  }

  let people = "";
  const peopleMatch = lower.match(/(\d{1,2})\s*(?:người|nguoi|khách|khach|pax)/);
  if (peopleMatch) {
    const n = Number(peopleMatch[1]);
    if (n >= 1) people = n > 10 ? "10+" : String(n);
  }

  let time = "";
  const timeMatch = lower.match(/\b(\d{1,2})(?:[:h](\d{2})?|\s*giờ(?:\s*(\d{1,2}))?)\s*(sáng|trưa|chiều|tối)?/);
  if (timeMatch) {
    let hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2] || timeMatch[3] || 0);
    const part = timeMatch[4] || "";
    if ((part === "tối" || part === "chiều") && hour < 12) hour += 12;
    if (part === "trưa" && hour < 11) hour += 12;
    if (hour <= 23 && minute <= 59) time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }

  let date = "";
  const isoMatch = raw.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  const dmyMatch = raw.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?\b/)
    || lower.match(/ngày\s*(\d{1,2})\s*tháng\s*(\d{1,2})(?:\s*năm\s*(\d{4}))?/);
  if (isoMatch) date = isoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  else if (dmyMatch) {
    const d = Number(dmyMatch[1]), m = Number(dmyMatch[2]);
    let y = dmyMatch[3] ? Number(dmyMatch[3]) : today.y;
    date = isoDate(y, m, d);
    // Nhắn cuối năm "2/1" là đầu năm sau, không phải ngày đã qua.
    if (date && !dmyMatch[3] && date < todayIso) date = isoDate(y + 1, m, d);
  } else if (/\b(ngày kia|ngay kia|mốt|mot)\b/.test(lower)) date = addDays(today, 2);
  else if (/\b(ngày mai|ngay mai|tối mai|toi mai|mai)\b/.test(lower)) date = addDays(today, 1);
  else if (/\b(hôm nay|hom nay|tối nay|toi nay|chiều nay|chieu nay)\b/.test(lower)) date = todayIso;

  let name = "";
  const nameMatch = raw.match(/(?:tên|ten)\s*(?:là|la)?\s*[:\-]?\s*([^\d,.;\n]{2,40})/i);
  if (nameMatch) {
    name = nameMatch[1]
      .replace(/\b(tối|toi|mai|ngày|ngay|lúc|luc|đặt|dat|giữ|giu|bàn|ban|cho|người|nguoi)\b.*$/i, "")
      .trim().replace(/\s+/g, " ");
    if (name.length < 2) name = "";
  }
  if (!name && senderName) name = String(senderName).trim().slice(0, 80);

  let tablePreference = "";
  const tableMatch = lower.match(/bàn\s*(\d{1,2})\b(?!\s*(?:người|nguoi|[/-]))/);
  if (/gần cửa sổ|gan cua so|cạnh cửa sổ/.test(lower)) tablePreference = "Gần cửa sổ";
  else if (/gần bếp|gan bep/.test(lower)) tablePreference = "Gần bếp than";
  else if (/yên tĩnh|yen tinh|trong nhà|trong nha/.test(lower)) tablePreference = "Trong nhà yên tĩnh";
  else if (tableMatch) tablePreference = `Bàn ${Number(tableMatch[1])}`;

  const booking = { date, time, people, name: name.slice(0, 80), phone, email: "", course: "", tablePreference, note: raw.slice(0, 500) };
  const { errors } = validateBooking(booking);
  const missing = errors.filter((f) => MISSING_LABELS[f]);
  const fieldCount = [date, time, people, phone].filter(Boolean).length;
  const bookingIntent = /(đặt|dat|giữ|giu)\s*(bàn|ban|chỗ|cho)/.test(lower) || fieldCount >= 2;
  return { booking, missing, complete: bookingIntent && missing.length === 0, bookingIntent };
}

export function bookingReplyDraft(parsed) {
  const b = parsed.booking;
  if (parsed.complete) {
    const [y, m, d] = b.date.split("-");
    const pref = b.tablePreference ? `, khu vực/bàn mong muốn: ${b.tablePreference}` : "";
    return `SUMI chào ${b.name}, quán đã nhận yêu cầu giữ bàn ngày ${d}/${m}/${y} lúc ${b.time} cho ${b.people === "10+" ? "hơn 10" : b.people} người${pref}. Quán kiểm tra bàn trống rồi xác nhận lại với bạn nhé — chưa có xác nhận thì bàn chưa được giữ ạ.`;
  }
  if (parsed.bookingIntent) {
    const asks = parsed.missing.map((f) => MISSING_LABELS[f]).join(", ");
    return `SUMI chào bạn, để quán giữ bàn giúp bạn, bạn cho quán xin thêm: ${asks} nhé. Quán nhận đủ thông tin sẽ kiểm tra bàn trống và xác nhận lại ạ.`;
  }
  return "";
}

// Hộp thư Messenger bền trên đĩa: chống trùng theo mã tin của Meta kể cả
// sau khi khởi động lại trên cùng đĩa, giữ câu trả lời soạn sẵn và trạng
// thái gửi để nhân viên/exe kéo về xử lý.
export class MessengerInbox {
  constructor({ dataFile = "", maxSize = 500 } = {}) {
    this.items = [];
    this.maxSize = maxSize;
    this.dataFile = dataFile;
    this.lastSavedAt = null;
    this.recoveredFromBackup = false;
    const loaded = readJsonWithBackup(dataFile);
    if (loaded && Array.isArray(loaded.data?.items)) {
      this.items = loaded.data.items;
      this.lastSavedAt = loaded.lastSavedAt;
      this.recoveredFromBackup = loaded.recoveredFromBackup;
    }
  }
  save() {
    if (!this.dataFile) return;
    this.lastSavedAt = writeJsonWithBackup(this.dataFile, { items: this.items }) || this.lastSavedAt;
  }
  storageStatus() {
    return storageStatus({
      dataFile: this.dataFile, hasData: this.items.length > 0,
      lastSavedAt: this.lastSavedAt, recoveredFromBackup: this.recoveredFromBackup,
    });
  }
  has(externalMessageId) {
    return this.items.some((i) => i.externalMessageId === externalMessageId);
  }
  add(item) {
    const existing = this.items.find((i) => i.externalMessageId === item.externalMessageId);
    if (existing) return { item: existing, duplicate: true };
    this.items.push(item);
    if (this.items.length > this.maxSize) {
      const keep = this.items.filter((i) => i.status !== "handled");
      const done = this.items.filter((i) => i.status === "handled").slice(-(this.maxSize - keep.length));
      this.items = [...done, ...keep];
    }
    this.save();
    return { item, duplicate: false };
  }
  update(id, patch) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return null;
    Object.assign(item, patch);
    this.save();
    return item;
  }
  queue(limit = 50) {
    return this.items.filter((i) => i.status !== "handled").slice(0, limit);
  }
  ack(id) {
    const item = this.items.find((i) => i.id === String(id ?? ""));
    if (!item) return { error: "not_found" };
    if (item.status === "handled") return { ok: true, duplicate: true, id: item.id, status: item.status };
    item.status = "handled";
    item.handledAt = new Date().toISOString();
    this.save();
    return { ok: true, duplicate: false, id: item.id, status: item.status };
  }
  counts() {
    return {
      total: this.items.length,
      bookingCreated: this.items.filter((i) => i.status === "booking_created").length,
      awaitingInfo: this.items.filter((i) => i.status === "awaiting_info").length,
      awaitingStaff: this.items.filter((i) => i.status === "awaiting_staff").length,
      repliesQueued: this.items.filter((i) => i.replyStatus === "queued_no_token").length,
    };
  }
}
