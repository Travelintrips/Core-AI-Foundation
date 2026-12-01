import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../middleware/agentServiceAuth.js", () => ({
  requireAgentServiceScope: (_scope: string, binding: (hash: string) => string) => (req: any, res: any, next: any) => {
    if (!["Bearer test-valid-agent-presence", "Bearer "+"x".repeat(64)].includes(req.get("Authorization"))) {
      res.status(401).json({ error: "NO_SCOPED_AGENT_TOKEN" }); return;
    }
    res.locals.aiAgentService = {
      id: req.get("x-test-service-id") || "service-id-1",
      name: req.get("x-test-service-name") || "openclaw-vps-dev-consumer",
      scopes: ["agent:presence"],
      credentialBinding: binding("a".repeat(64)),
    };
    next();
  },
}));
vi.mock("@workspace/db", () => ({
  assertDevelopmentDatabaseIsolation: vi.fn(),
  pool: { options: { connectionString: "unused-isolated-test" } },
}));
const policy = vi.hoisted(() => ({ evaluated: vi.fn() }));
vi.mock("../../services/gpt02OpenClawReaderCustodyPolicy.js", () => ({
  GPT02_READER_CUSTODY_SCOPE: "GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV",
  evaluateGpt02ReaderCustodyCoordination: (arg: any) => {
    policy.evaluated(arg);
    return { allowed: arg.workerAttestationVerified && arg.leaseActive && arg.verifiedHealthy && arg.action !== "ALTER_ROLE_PASSWORD" };
  },
}));
vi.mock("../../services/externalAgentRegistryService.js", () => ({
  getExternalAgentRegistrySnapshot: async () => [],
}));
import { createGpt02ReaderCustodyBroker } from "../gpt02-reader-custody-broker.js";
function makeApp(opts: { attested?: boolean; active?: boolean; healthy?: boolean; receipt?: boolean } = {}) {
  const app = express();
  app.use(express.json());
  const verifyWorkerAttestation = vi.fn().mockResolvedValue(opts.attested ?? false);
  const readPresence = vi.fn().mockResolvedValue({ active: opts.active ?? true, healthy: opts.healthy ?? true });
  const readDbaCustodyReceipt = vi.fn().mockResolvedValue({ verified: opts.receipt ?? false, receiptId: opts.receipt ? "receipt-safe-1" : null });
  app.use("/api/gpt02-reader-custody", createGpt02ReaderCustodyBroker({
    verifyWorkerAttestation, readPresence, readDbaCustodyReceipt,
  }));
  return { app, verifyWorkerAttestation, readPresence, readDbaCustodyReceipt };
}
const url = "/api/gpt02-reader-custody";
const auth = { Authorization: "Bearer test-valid-agent-presence" };
describe("GPT02 reader custody broker denies unsafe authority", () => {
  beforeEach(() => policy.evaluated.mockClear());
  it("requires an authenticated agent token", async () => {
    const s = makeApp();
    const r = await request(s.app).get(url+"/status");
    expect(r.status).toBe(401);
    expect(s.verifyWorkerAttestation).not.toHaveBeenCalled();
  });
  it("rejects other service-token names even when scoped", async () => {
    const s=makeApp({attested:true,receipt:true});
    const r=await request(s.app).get(url+"/status").set({...auth,"x-test-service-name":"gcp-ai-workers-primary"});
    expect(r.status).toBe(403);
    expect(s.readDbaCustodyReceipt).not.toHaveBeenCalled();
  });
  it("stays locked when independent worker attestation is unavailable", async () => {
    const s=makeApp();
    const r=await request(s.app).get(url+"/status").set(auth);
    expect(r.status).toBe(403);
    expect(r.body.state).toBe("LOCKED");
    expect(s.readDbaCustodyReceipt).not.toHaveBeenCalled();
  });
  it.each([[false,true],[true,false]])("rejects inactive lease or unhealthy state", async (active,healthy)=>{
    const s=makeApp({attested:true,active,healthy});
    const r=await request(s.app).get(url+"/status").set(auth);
    expect(r.status).toBe(403);
  });
  it("reports missing DBA custody without producing credentials", async () => {
    const s=makeApp({attested:true});
    const r=await request(s.app).get(url+"/status").set(auth);
    expect(r.status).toBe(200);
    expect(r.body.state).toBe("AWAITING_AUTHORIZED_DBA");
    expect(r.body.secretExposed).toBe(false);
    expect(r.body.databaseMutationGranted).toBe(false);
    expect(JSON.stringify(r.body)).not.toMatch(/password|dsn|tokenHash/i);
  });
  it("never issues a password and keeps coordinator request pending without custodian", async () => {
    const s=makeApp({attested:true});
    const r=await request(s.app).post(url+"/request").set(auth).send({action:"REQUEST_AUTHORIZED_CUSTODIAN_PROVISIONING"});
    expect(r.status).toBe(409);
    expect(r.body.credentialIssuedByBroker).toBe(false);
    expect(r.body.directPostgresPrivileges).toBe(false);
  });
  it.each(["ALTER_ROLE_PASSWORD","READ_CREDENTIAL","DEPLOY_PRODUCTION","ACTIVATE_SIGNER"])("rejects mutation action %s", async (action)=>{
    const s=makeApp({attested:true,receipt:true});
    const r=await request(s.app).post(url+"/request").set(auth).send({action});
    expect(r.status).toBe(400);
    expect(s.readDbaCustodyReceipt).not.toHaveBeenCalled();
  });
  it("rejects password payload even with allowed action", async ()=>{
    const s=makeApp({attested:true,receipt:true});
    const r=await request(s.app).post(url+"/request").set(auth).send({action:"VERIFY_NON_SECRET_READER_STATUS", password:"should-not-pass"});
    expect(r.status).toBe(400);
  });
  it("only reports a non-secret receipt, never creates it", async ()=>{
    const s=makeApp({attested:true,receipt:true});
    const r=await request(s.app).get(url+"/status").set(auth);
    expect(r.status).toBe(200);
    expect(r.body.receiptId).toBe("receipt-safe-1");
    expect(r.body.databaseMutationGranted).toBe(false);
  });
});


import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublisherServer } from "../../../../../deploy/ai-coding-standalone-dev/gpt02-worker-proof-publisher.mjs";
import { createGpt02ReaderCustodyRuntime } from "../../services/gpt02ReaderCustodyVerifiedAdapter.js";
import { createGpt02CustodyHandoffMailbox } from "../../services/gpt02CustodyHandoffMailbox.js";
import { GPT02_WORKER_ATTESTATION_TARGET, gpt02CustodyCredentialBinding, verifyGpt02CustodyWorkerAttestation } from "../../services/gpt02ReaderCustodyAttestation.js";

describe("bounded publisher handoff", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const binding = gpt02CustodyCredentialBinding("a".repeat(64));
  const path = url + "/publisher-handoff";
  beforeEach(() => {
    vi.stubEnv("APP_ENV", "development"); vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("GPT02_DEV_CUSTODY_HANDOFF_ENABLED", "true");
  });
  afterEach(() => vi.unstubAllEnvs());
  function setup() {
    const now = Date.now(), mailbox = createGpt02CustodyHandoffMailbox();
    const receipt = { ...GPT02_WORKER_ATTESTATION_TARGET, credentialId: id, credentialBinding: binding,
      issuer: "CST_DEV_AGENT_CREDENTIAL_ADMIN" as const, nonce: Buffer.alloc(32, 3).toString("base64url"),
      notBefore: now - 1000, expiresAt: now + 60000 };
    const pair = generateKeyPairSync("ed25519");
    const der = pair.publicKey.export({type:"spki",format:"der"});
    const envelope = { receipt, signature: sign(null, Buffer.from(JSON.stringify(receipt)), pair.privateKey).toString("base64url") };
    const proof = verifyGpt02CustodyWorkerAttestation({ document: envelope, authenticatedCredentialId: id,
      authenticatedCredentialBinding: binding, now, trustedIssuerPublicDerB64: der.toString("base64"),
      trustedIssuerSha256: createHash("sha256").update(der).digest("hex") });
    expect(proof).not.toBeNull();
    const ticket = mailbox.reserve(1, id, binding)!;
    expect(mailbox.commit(ticket, envelope)).toBe(true);
    const readVerifiedWorkerProof = vi.fn().mockResolvedValue(null);
    const readDbaCustodyReceipt = vi.fn().mockResolvedValue({verified:false,receiptId:null});
    const app = express();
    app.use("/api/gpt02-reader-custody", createGpt02ReaderCustodyBroker({
      verifyRuntimeIsolation: vi.fn(),
      prepareAttestationRequest: vi.fn().mockResolvedValue({}),
      readVerifiedWorkerProof, verifyWorkerAttestation: vi.fn().mockResolvedValue(false),
      readDbaCustodyReceipt, readPresence: vi.fn().mockResolvedValue({active:true,healthy:true}),
    }, mailbox));
    const get = (headers = {}) => request(app).get(path).set({...auth,"x-test-service-id":id,...headers});
    return { app, get, mailbox, envelope, proof, der, readVerifiedWorkerProof, readDbaCustodyReceipt };
  }
  it("is disabled by default and never delivers to another identity", async () => {
    const f = setup();
    expect((await request(f.app).get(path)).status).toBe(401);
    expect((await f.get({"x-test-service-name":"other"})).status).toBe(403);
    expect((await f.get({"x-test-service-id":"other"})).status).toBe(204);
    vi.stubEnv("GPT02_DEV_CUSTODY_HANDOFF_ENABLED", "false");
    expect((await f.get()).status).toBe(404);
    expect(f.readVerifiedWorkerProof).not.toHaveBeenCalled();
  });
  it("integrates the real Publisher HTTPS endpoint with the real broker and independent signed runtime readback using only synthetic keys", async () => {
    const f=setup();
    const root=await mkdtemp(join(tmpdir(),"gpt02-handoff-integration-"));
    const proofDir=join(root,"proof"), replayDir=join(root,"replay");
    const workerPath=join(proofDir,"worker-attestation.json");
    const certPath=join(root,"cert.pem"), keyPath=join(root,"key.pem");
    let server: ReturnType<typeof createPublisherServer> | undefined;
    try {
      await mkdir(proofDir,{mode:0o700}); await mkdir(replayDir,{mode:0o700});
      execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout",keyPath,"-out",certPath,
        "-subj","/CN=gpt02-publisher.dev.cstlogistic.co.id","-addext","subjectAltName=DNS:gpt02-publisher.dev.cstlogistic.co.id"],{stdio:"ignore"});
      const trust={APP_ENV:"development",NODE_ENV:"development",GPT02_DEV_CUSTODY_HANDOFF_ENABLED:"true",
        GPT02_PUBLISHER_BIND_ADDRESS:"127.0.0.1",
        GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64:f.der.toString("base64"),
        GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256:createHash("sha256").update(f.der).digest("hex")};
      const readDocument=vi.fn(async (kind: string)=>{
        expect(kind).toBe("handoffWorker");
        return JSON.parse(await readFile(workerPath,"utf8"));
      });
      const inspectReaderMount=vi.fn(async()=>{throw new Error("reader access forbidden");});
      const adapter=createGpt02ReaderCustodyRuntime({
        environment:()=>trust, verifyDatabaseIsolation:()=>{}, readDocument, inspectReaderMount,
      });
      f.readVerifiedWorkerProof.mockImplementation((...args)=>adapter.readVerifiedWorkerProof(...args));
      const cert=await readFile(certPath),key=await readFile(keyPath);
      const token="Bearer "+"x".repeat(64);
      const fetchImpl=async (uri:string,opts:{headers:Record<string,string>})=>{
        expect(uri).toBe("https://dev.cstlogistic.co.id/api/gpt02-reader-custody/publisher-handoff");
        expect(opts.headers.Authorization).toBe(token);
        const result=await f.get({Authorization:token});
        return new Response(result.status===204?null:JSON.stringify(result.body),
          {status:result.status,headers:{"content-type":"application/json"}});
      };
      server=createPublisherServer({env:trust,tls:{cert,key},fetchImpl,workerPath,replayDir,
        owner:{uid:process.getuid!(),gid:process.getgid!(),allowStickyAncestor:true}});
      await new Promise<void>(resolve=>server!.listen(0,"127.0.0.1",resolve));
      expect((await f.get()).body.state).toBe("PENDING_PUBLICATION");
      const address=server.address() as {port:number};
      const body=Buffer.from(JSON.stringify(f.envelope));
      const published=await new Promise<{status:number;body:Record<string,unknown>}>((resolve,reject)=>{
        const req=httpsRequest({host:"127.0.0.1",port:address.port,servername:"gpt02-publisher.dev.cstlogistic.co.id",
          ca:cert,rejectUnauthorized:true,path:"/v1/worker-attestation",method:"POST",
          headers:{Authorization:token,"content-type":"application/json","content-length":body.length}},res=>{
          const chunks:Buffer[]=[];res.on("data",c=>chunks.push(c));res.on("end",()=>resolve({status:res.statusCode!,body:JSON.parse(Buffer.concat(chunks).toString())}));
        });req.on("error",reject);req.end(body);
      });
      expect(published.status).toBe(201);
      expect(published.body.runtimeReadbackVerified).toBe(false);
      const ack=await f.get();
      expect(ack.body).toMatchObject({state:"RUNTIME_READBACK_VERIFIED",digest:f.proof!.digest,readerE2eVerified:false,dispatchPermitted:false});
      expect(f.mailbox.forOwner(1,id)?.state).toBe("RUNTIME_READBACK_VERIFIED");
      expect(inspectReaderMount).not.toHaveBeenCalled();
      expect(f.readDbaCustodyReceipt).not.toHaveBeenCalled();
    } finally {
      if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
      await rm(root,{recursive:true,force:true});
    }
  }, 20_000);
  it("only reports ACK after matching independently verified signed proof", async () => {
    const f = setup();
    const pending = await f.get();
    expect(pending.body).toMatchObject({state:"PENDING_PUBLICATION",envelope:f.envelope, readerE2eVerified:false, signingPermitted:false, dispatchPermitted:false});
    f.readVerifiedWorkerProof.mockResolvedValue({...f.proof, digest:"b".repeat(64)});
    expect((await f.get()).body.state).toBe("PENDING_PUBLICATION");
    f.readVerifiedWorkerProof.mockResolvedValue(f.proof);
    const ack = await f.get();
    expect(ack.body).toMatchObject({state:"RUNTIME_READBACK_VERIFIED",nonce:f.envelope.receipt.nonce,digest:f.proof!.digest,dispatchPermitted:false});
    expect(ack.body.envelope).toBeUndefined();
    expect(f.mailbox.forOwner(2,id)).toBeNull();
    expect(f.mailbox.forOwner(1,id)?.state).toBe("RUNTIME_READBACK_VERIFIED");
    f.readVerifiedWorkerProof.mockResolvedValue(null);
    expect((await f.get()).status).toBe(409);
    expect(f.mailbox.forOwner(1,id)?.state).toBe("RUNTIME_READBACK_LOST");
    expect(f.readDbaCustodyReceipt).not.toHaveBeenCalled();
  });
});
