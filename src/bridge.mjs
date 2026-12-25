import crypto from "node:crypto";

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
  constructor({ appClient, messengerClient, pageId, logger = console, dedupeTtlMs = 24 * 3600 * 1000 }) {
    this.appClient = appClient;
    this.messengerClient = messengerClient;
    this.pageId = pageId;
    this.logger = logger;
    this.dedupeTtlMs = dedupeTtlMs;
    this.seen = new Map();
    this.outboxBusy = false;
  }
  pruneSeen(now = Date.now()) {
    for (const [id, at] of this.seen) if (now - at > this.dedupeTtlMs) this.seen.delete(id);
  }
  async handlePayload(payload) {
    this.pruneSeen();
    let accepted = 0, duplicates = 0;
    for (const event of extractMessengerEvents(payload, this.pageId)) {
      if (this.seen.has(event.externalMessageId)) { duplicates++; continue; }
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
    if (accepted) await this.flushOutbox().catch((e) => this.logger.error?.(`[bridge] outbox failed: ${e.message}`));
    return { accepted, duplicates };
  }
  async flushOutbox() {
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
