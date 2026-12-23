import { stripTypeScriptTypes } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
const project = resolve(import.meta.dirname, '../../..');
const path = 'artifacts/api-server/src/services';
const basePath = path + '/aiCoreWorkloadRouterService.ts';
const base = process.argv[2]
  ? readFileSync(process.argv[2])
  : execFileSync('git',['show','19eba0f8fcfa042a14c1106becb1fcc557b1151a:'+basePath],{cwd:project});
const hash = createHash('sha1').update('blob '+base.length+'\0').update(base).digest('hex');
if (hash !== '41e9452e460dae41f52ab8bba143a394f50368c8') throw new Error('Baseline blob identity mismatch');
const referencePath = 'artifacts/api-server/src/routes/cst-project-continue-partial.ts';
const reference = process.argv[3]
  ? readFileSync(process.argv[3])
  : execFileSync('git',['show','19eba0f8fcfa042a14c1106becb1fcc557b1151a:'+referencePath],{cwd:project});
const refHash = createHash('sha1').update('blob '+reference.length+'\0').update(reference).digest('hex');
if (refHash !== '85b206e6ce58c0c2dd92563fc9a1800e5518818f') throw new Error('Reference blob identity mismatch');
const temp = mkdtempSync(resolve(tmpdir(),'ccr-source-test-'));
try {
  for (const source of ['base','candidate']) {
    const out = resolve(temp,source);
    mkdirSync(out);
    writeFileSync(resolve(out,'package.json'),'{"type":"module"}');
    // No production dependencies, network, model calls, secret access or database.
    writeFileSync(resolve(out,'aiModelService.js'),'export function getAllActiveModels(){throw Error("unexpected model access")}');
    writeFileSync(resolve(out,'aiSecretService.js'),'export function getProviderApiKey(){throw Error("unexpected secret access")}');
    const names = ['aiCoreWorkloadRouterService', ...(source === 'candidate' ? ['ccrConversationClassification','ccrDocumentedProjectNames'] : [])];
    for (const name of names) {
      const input = source === 'base' ? base.toString('utf8') : readFileSync(resolve(project,path,name+'.ts'),'utf8');
      writeFileSync(resolve(out,name+'.js'),stripTypeScriptTypes(input,{mode:'strip'}));
    }
  }
  writeFileSync(resolve(temp,'reference.txt'),reference);
  for (const test of ['integration.test.mjs','documented-projects.test.mjs','existing-project-reference.test.mjs'])
    copyFileSync(resolve(import.meta.dirname,test),resolve(temp,test));
  const result = spawnSync(process.execPath,['--test',resolve(temp,'integration.test.mjs'),resolve(temp,'documented-projects.test.mjs'),resolve(temp,'existing-project-reference.test.mjs')],{stdio:'inherit'});
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temp,{recursive:true,force:true});
}
