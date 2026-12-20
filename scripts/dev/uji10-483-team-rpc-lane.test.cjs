const {test}=require('node:test');
const assert=require('node:assert/strict');
const {makeRpcLane,safeRpcError}=require('./uji10-vps-mobile-qa-483-team.cjs');

test('transport is serialized; all four team sends accepted before observation',async()=>{
  let active=0,peak=0;const trace=[];
  const rpc=makeRpcLane(async(method,role)=>{
    active++;peak=Math.max(peak,active);trace.push(method+':'+role);
    await new Promise(resolve=>setImmediate(resolve));active--;
    return role;
  });
  const roles=['A','B','C','D'];
  const results=await Promise.all(roles.map(async role=>{
    const accepted=await rpc('send',role);
    return rpc('history',accepted);
  }));
  assert.deepEqual(results,roles);assert.equal(peak,1);
  assert.deepEqual(trace.slice(0,4),roles.map(r=>'send:'+r));
  assert.deepEqual(trace.slice(4),roles.map(r=>'history:'+r));
});
test('failure is not retried, does not poison queue or leak raw error',async()=>{
  const seen=[];
  const rpc=makeRpcLane(async role=>{
    seen.push(role);
    if(role==='A')throw Object.assign(new Error('secret fixture'),{signal:'SIGKILL'});
    return role;
  });
  const results=await Promise.allSettled(['A','B','C','D'].map(r=>rpc(r)));
  assert.deepEqual(seen,['A','B','C','D']);
  assert.equal(safeRpcError(results[0].reason),'CLI_SIGKILL');
  assert.deepEqual(results.slice(1).map(r=>r.value),['B','C','D']);
  assert.equal(safeRpcError(new Error('secret fixture')),'RPC_FAILED');
});
test('bounded sanitized classes distinguish transport and observation failure',()=>{
  assert.equal(safeRpcError({killed:true}),'RPC_TIMEOUT');
  assert.equal(safeRpcError({code:1}),'CLI_EXIT_NONZERO');
  assert.equal(safeRpcError(new SyntaxError('raw fixture')),'INVALID_RPC_JSON');
  assert.equal(safeRpcError({code:'ERR_ASSERTION'}),'ASSERTION_FAILED');
  assert.equal(safeRpcError(new Error('OBSERVATION_TIMEOUT')),'OBSERVATION_TIMEOUT');
});
