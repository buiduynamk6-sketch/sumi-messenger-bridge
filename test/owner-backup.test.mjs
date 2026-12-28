import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OwnerBackupStore } from "../src/owner-backup.mjs";

test("sao lưu chủ quán: thêm, chống trùng, checksum sai bị chặn, bền qua khởi động lại", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sumi-backup-"));
  const file = path.join(dir, "owner-backups.json");
  const store = new OwnerBackupStore({ dataFile: file });
  const content = JSON.stringify({ tables: [{ name: "Bàn 1" }] });
  const checksum = crypto.createHash("sha256").update(content).digest("hex");
  const r1 = store.add({ id: "bk-1", kind: "nightly", content, checksum });
  assert.equal(r1.ok, true);
  assert.equal(store.add({ id: "bk-1", content, checksum }).duplicate, true);
  assert.equal(store.add({ id: "bk-2", content, checksum: "0".repeat(64) }).error, "checksum_mismatch");
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].content, undefined);
  const reopened = new OwnerBackupStore({ dataFile: file });
  assert.equal(reopened.get("bk-1").content, content);
});
