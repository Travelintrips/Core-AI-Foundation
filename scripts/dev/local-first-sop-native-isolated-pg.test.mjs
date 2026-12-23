import {test} from "node:test";
import assert from "node:assert/strict";
import {createIsolatedNativePgPorts} from "./local-first-sop-native-isolated-pg.mjs";
const databaseName="cst_sop_native_qa_12345678";
const make=(role,db=databaseName,value="inserted")=>{
 const calls=[];
 return {calls,query:async(sql,args)=>{
 calls.push({sql,args});
 return {rows:[sql.includes("current_database()")?{db,role}:{value}]};
 }};
};
const config=()=>({enabled:true,databaseName,writerRole:"sop_native_producer",readerRole:"sop_native_receiver",writer:make("sop_native_producer"),reader:make("sop_native_receiver")});
test("default OFF, wrong database, same connection or role rejected",()=>{
 const c=config();
 for (const patch of [{enabled:false},{databaseName:"postgres"},{reader:c.writer},{readerRole:c.writerRole}])
 assert.throws(()=>createIsolatedNativePgPorts({...c,...patch}),/ISOLATED_NATIVE_PG_REQUIRED/);
});
test("connection database and role verified before data query",async()=>{
 for(const writer of [make("sop_native_producer","postgres"),make("sop_native_receiver")]){
 const p=createIsolatedNativePgPorts({...config(),writer});
 await assert.rejects(p.lookupCredential("x"),/ISOLATED_NATIVE_DATABASE_MISMATCH/);
 assert.equal(writer.calls.length,1);
 }
});
test("writer and reader routes parameterized separately",async()=>{
 const c=config(),p=createIsolatedNativePgPorts(c);
 await p.lookupCredential("hash"); await p.readBinding("id"); await p.readAuthority({jobId:"j",eventId:"e",credentialId:"id"});
 assert.equal(await p.commitIfCurrent({context:{jobId:"j"},evidence:{eventId:"e"},fingerprint:"x"}),"inserted");
 await p.readReceipt({eventId:"e",jobId:"j",credentialId:"r",credentialGeneration:1});
 await p.readReceipt({eventId:"e"});
 assert.deepEqual(c.writer.calls.filter(x=>x.args).map(x=>x.args),[["hash"],["id"],["j","e","id"],['{"jobId":"j"}','{"eventId":"e"}',"x"]]);
 assert.deepEqual(c.reader.calls.filter(x=>x.args).map(x=>x.args),[["e","j","r",1],["e"]]);
});
test("unexpected CAS reply fails closed",async()=>{
 const p=createIsolatedNativePgPorts({...config(),writer:make("sop_native_producer",databaseName,null)});
 await assert.rejects(p.commitIfCurrent({context:{},evidence:{},fingerprint:"x"}),/NATIVE_PG_STORE_RESULT_UNCERTAIN/);
});
