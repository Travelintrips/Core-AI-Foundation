import {randomUUID, createHash} from "node:crypto";
import assert from "node:assert/strict";
import {getStorageDriver, uploadToStorage, downloadFromStorage, downloadPublicFromStorage, deleteFromStorage}
  from "./artifacts/api-server/src/lib/supabase-storage.ts";

assert.equal(process.env.APP_ENV, "development");
assert.equal(getStorageDriver(), "local");
assert.equal(new URL(process.env.DATABASE_URL).hostname, "tenant-pos-dev-postgres");
const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const digest = data => createHash("sha256").update(data).digest("hex");
for (const [bucket, publicRead] of [["tenant-logos", true], ["contract-docs", false]]) {
  const name = "qa-" + randomUUID() + ".png";
  await uploadToStorage(bucket, name, bytes, "image/png", publicRead, {compressImage:false});
  try {
    const {buffer} = await (publicRead ? downloadPublicFromStorage : downloadFromStorage)(bucket, name);
    assert.deepEqual(buffer, bytes);
    console.log(bucket, name, buffer.length, digest(buffer));
    const result = await fetch("https://tenant-pos-dev.cstlogistic.co.id/api/storage/public/" +
      bucket + "?path=" + name, {redirect:"error", signal:AbortSignal.timeout(10000)});
    console.log("GET", result.status);
    assert.equal(result.status, publicRead ? 200 : 404);
    if (publicRead) assert.equal(digest(Buffer.from(await result.arrayBuffer())), digest(bytes));
  } finally {
    await deleteFromStorage(bucket, name);
    console.log("cleanup", bucket);
  }
}
console.log("storage_roundtrip=PASS");
process.exit(0);
