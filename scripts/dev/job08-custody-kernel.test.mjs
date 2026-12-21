// New custody-specific pure tests only. No old fixture or worker execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyCustodyKernelState} from './job08-live-supervisor.mjs';
const status='NoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t1\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\n';
const owners=[{uid:0,gid:0},{uid:0,gid:0}];
const limits='Max core file size        0                    0                    bytes';
test('exact required kernel observations pass',()=>assert.doesNotThrow(()=>verifyCustodyKernelState(status,limits,'1\n',owners)));
test('missing capability drop, seccomp, privilege restriction or dump policy fails closed',()=>{
 for(const x of [status.replace('Seccomp:\t2','Seccomp:\t0'),status.replace('NoNewPrivs:\t1','NoNewPrivs:\t0'),status.replace('CapBnd:\t0000000000000000','CapBnd:\t0000000000000001'),status.replace('Seccomp_filters:\t1','Seccomp_filters:\t0')])assert.throws(()=>verifyCustodyKernelState(x,limits,'1',owners),/CUSTODY_KERNEL_STATE_DENIED/);
 assert.throws(()=>verifyCustodyKernelState(status,limits,'0',owners),/CUSTODY_KERNEL_STATE_DENIED/);
 assert.throws(()=>verifyCustodyKernelState(status,limits,'1',[{uid:1000,gid:1000},{uid:0,gid:0}]),/CUSTODY_KERNEL_STATE_DENIED/);
 assert.throws(()=>verifyCustodyKernelState(status,limits.replace('0','1'),'1',owners),/CUSTODY_KERNEL_STATE_DENIED/);
});
