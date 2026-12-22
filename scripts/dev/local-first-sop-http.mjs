import {createServer} from "node:http";
import {acceptSopReadReceipt} from "./local-first-sop-pilot.mjs";

// Transport adapter: auth, authoritative context lookup, pinned read connector,
// and durable independently readback-capable store are mandatory injected ports.
// This is an isolated pilot endpoint, not a replacement for a live service's
// auth middleware, worker claim or tool-dispatch authorization.
export function createSopReadServer({authenticate,contextFor,readDocument,store}) {
  if ([authenticate,contextFor,readDocument,store?.commitIfCurrent,store?.readBack].some(x=>typeof x!=="function"))
    throw Error("PILOT_PORT_UNAVAILABLE");
  const respond=(res,status,value)=>{
    res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});
    res.end(JSON.stringify(value));
  };
  return createServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:8192},async(req,res)=>{
    try {
      const principal=await authenticate(req.headers.authorization);
      if (!principal) return respond(res,401,{reason:"AUTH_REQUIRED"});
      if (req.method==="GET" && req.url==="/assignment" && principal.role==="producer") {
        const context=await contextFor(principal);
        return respond(res,context?200:403,context??{reason:"SCOPE_DENIED"});
      }
      if (req.method==="POST" && req.url==="/receipt" && principal.role==="producer") {
        if (req.headers["content-type"]!=="application/json") return respond(res,415,{reason:"JSON_REQUIRED"});
        let size=0; const body=[];
        for await (const chunk of req) {
          size+=chunk.length;
          if(size>16384) return respond(res,413,{reason:"BODY_TOO_LARGE"});
          body.push(chunk);
        }
        let receipt;try {receipt=JSON.parse(Buffer.concat(body).toString("utf8"));}catch{return respond(res,400,{reason:"INVALID_JSON"});}
        // Fetch expected state only from the authenticated server-side authority.
        const context=await contextFor(principal);
        if(!context) return respond(res,403,{reason:"SCOPE_DENIED"});
        const result=await acceptSopReadReceipt(receipt,context,principal.executorId,readDocument,store);
        return respond(res,result.matched?200:409,result);
      }
      if (req.method==="GET" && principal.role==="receiver" && /^\/ack\/[A-Za-z0-9:._-]{1,160}$/.test(req.url)) {
        const evidence=await store.readBack(req.url.slice(5),principal);
        return respond(res,evidence?200:404,evidence??{reason:"ACK_NOT_FOUND"});
      }
      return respond(res,403,{reason:"SCOPE_DENIED"});
    } catch { if(!res.headersSent)respond(res,503,{reason:"PILOT_FAIL_CLOSED"});else res.end(); }
  });
}
