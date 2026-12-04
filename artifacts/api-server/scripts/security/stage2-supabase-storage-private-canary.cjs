#!/usr/bin/env node
'use strict';
// Destructive only to its own unique disposable canary bucket/object.
// Requires DEV service-role credentials in the server environment; never prints them.
const { createClient } = require('/app/artifacts/api-server/node_modules/.pnpm/node_modules/@supabase/supabase-js');
const url = process.env.SUPABASE_URL_DEV;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY_DEV;
const bucket = 'ei-stage2-private-canary-20261205';
const objectPath = 'canary/probe.txt';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  if (process.env.NODE_ENV !== 'development') throw new Error('DEV_ENV_REQUIRED');
  if (!url || !key) throw new Error('DEV_SUPABASE_STORAGE_CREDENTIALS_MISSING');
  const parsed = new URL(url);
  if (parsed.hostname !== 'xssrfshdrtdfupgqwfdw.supabase.co') throw new Error('CST_DEV_PROJECT_SCOPE_MISMATCH');
  const storage = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }).storage;
  let created = false;
  let uploaded = false;
  const checks = {};
  try {
    const listed = await storage.listBuckets();
    if (listed.error) throw listed.error;
    if (listed.data.some((entry) => entry.name === bucket)) throw new Error('CANARY_BUCKET_ALREADY_EXISTS_ABORT');
    const made = await storage.createBucket(bucket, {
      public: false,
      fileSizeLimit: 1048576,
      allowedMimeTypes: ['text/plain'],
    });
    if (made.error) throw made.error;
    created = true;

    const metadata = (await storage.listBuckets()).data.find((entry) => entry.name === bucket);
    checks.privateBucket = !!metadata && metadata.public === false;

    const upload = await storage.from(bucket).createSignedUploadUrl(objectPath, { upsert: false });
    if (upload.error) throw upload.error;
    const written = await storage.from(bucket).uploadToSignedUrl(
      objectPath,
      upload.data.token,
      Buffer.from('stage2-private-storage-canary'),
      { contentType: 'text/plain' },
    );
    if (written.error) throw written.error;
    uploaded = true;

    const download = await storage.from(bucket).createSignedUrl(objectPath, 60);
    if (download.error) throw download.error;
    const signedUrl = new URL(download.data.signedUrl, url).toString();
    const signedResponse = await fetch(signedUrl);
    const signedBody = await signedResponse.text();
    checks.signedDownload = signedResponse.ok && signedBody === 'stage2-private-storage-canary';

    const publicUrl = storage.from(bucket).getPublicUrl(objectPath).data.publicUrl;
    const publicResponse = await fetch(publicUrl);
    checks.publicUrlDenied = !publicResponse.ok;

    const expiring = await storage.from(bucket).createSignedUrl(objectPath, 2);
    if (expiring.error) throw expiring.error;
    await delay(3000);
    const expiredResponse = await fetch(new URL(expiring.data.signedUrl, url).toString());
    checks.expiredSignedUrlDenied = !expiredResponse.ok;

    const removed = await storage.from(bucket).remove([objectPath]);
    if (removed.error) throw removed.error;
    uploaded = false;
    // A previously issued signed URL may remain usable until expiry/cache TTL.
    // Immediate token revocation is intentionally not asserted by this canary.

    console.log(JSON.stringify({
      test: 'SUPABASE_STORAGE_PRIVATE_CANARY',
      project: 'CST_DEV',
      checks,
      signedDownloadStatus: signedResponse.status,
      publicUrlStatus: publicResponse.status,
      expiredStatus: expiredResponse.status,
      immediateSignedUrlRevocationTested: false,
      secretValuesPrinted: false,
      objectContentsPrinted: false,
    }));
    if (Object.values(checks).some((value) => value !== true)) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({
      test: 'SUPABASE_STORAGE_PRIVATE_CANARY',
      passed: false,
      errorCode: error.code || null,
      error: String(error.message || error).slice(0, 180),
      checks,
      secretValuesPrinted: false,
    }));
    process.exitCode = 1;
  } finally {
    if (created) {
      if (uploaded) {
        const removed = await storage.from(bucket).remove([objectPath]);
        if (removed.error) process.exitCode = 1;
      }
      const deleted = await storage.deleteBucket(bucket);
      console.log(JSON.stringify({
        cleanup: 'DELETE_CANARY_BUCKET',
        success: !deleted.error,
        error: deleted.error ? String(deleted.error.message).slice(0, 120) : null,
      }));
      if (deleted.error) process.exitCode = 1;
    }
  }
})().catch((error) => {
  console.log(JSON.stringify({
    test: 'SUPABASE_STORAGE_PRIVATE_CANARY',
    passed: false,
    error: String(error.message || error).slice(0, 180),
    secretValuesPrinted: false,
  }));
  process.exitCode = 1;
});
