// Adapter only. Separate trusted writer and reader connection objects; never
// construct connections from active service env, never issue grants/migrations.
export function createIsolatedNativePgPorts({enabled=false,databaseName,writer,reader,writerRole,readerRole}) {
  if (enabled!==true || !/^cst_sop_native_qa_[a-f0-9]{8,32}$/.test(databaseName??"") ||
    !writer || !reader || writer===reader || writerRole===readerRole ||
    !/^sop_native_[a-z0-9_]{1,48}$/.test(writerRole??"") || !/^sop_native_[a-z0-9_]{1,48}$/.test(readerRole??"") || typeof writer.query!=="function" || typeof reader.query!=="function")
    throw Error("ISOLATED_NATIVE_PG_REQUIRED");
  async function verify(conn) {
    const r=await conn.query("SELECT current_database() AS db,current_user AS role");
    if(r.rows?.length!==1||r.rows[0].db!==databaseName || r.rows[0].role!==(conn===writer?writerRole:readerRole))throw Error("ISOLATED_NATIVE_DATABASE_MISMATCH");
  }
  async function read(conn,query,values){
    await verify(conn); const r=await conn.query(query,values);
    return r.rows?.length===1?r.rows[0].value:null;
  }
  return Object.freeze({
    lookupCredential:hash=>read(writer,"SELECT sop_native_qa.lookup_credential($1) AS value",[hash]),
    readBinding:id=>read(writer,"SELECT sop_native_qa.read_binding($1) AS value",[id]),
    readAuthority:({jobId,eventId,credentialId})=>read(writer,"SELECT sop_native_qa.read_authority($1,$2,$3) AS value",[jobId,eventId,credentialId]),
    async commitIfCurrent({context,evidence,fingerprint}){
      const result=await read(writer,"SELECT sop_native_qa.commit_receipt($1::jsonb,$2::jsonb,$3) AS value",[JSON.stringify(context),JSON.stringify(evidence),fingerprint]);
      if(!["inserted","duplicate","conflict"].includes(result))throw Error("NATIVE_PG_STORE_RESULT_UNCERTAIN");
      return result;
    },
    readReceipt:({eventId,jobId,credentialId,credentialGeneration})=>credentialId
      ?read(reader,"SELECT sop_native_qa.read_receiver_receipt($1,$2,$3,$4) AS value",[eventId,jobId,credentialId,credentialGeneration])
      :read(reader,"SELECT sop_native_qa.read_internal_receipt($1) AS value",[eventId])
  });
}
