import http from "node:http";
import { Bridge, MessengerClient, SumiAppClient, timingSafeEqualText, verifyMetaSignature } from "./bridge.mjs";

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
};

const bridge = new Bridge({
  pageId: config.pageId,
  appClient: new SumiAppClient({ baseUrl: config.sumiAppBaseUrl, ingestKey: config.sumiIngestKey }),
  messengerClient: new MessengerClient({ pageId: config.pageId, pageAccessToken: config.pageAccessToken, graphVersion: config.graphVersion }),
});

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
