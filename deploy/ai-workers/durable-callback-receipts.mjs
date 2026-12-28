import { DatabaseSync } from 'node:sqlite';
import {createHash} from 'node:crypto';

// DEV-only atomic callback receipt claiming. Must be called after worker authentication
// and correlation verification and before processing callback side effects.
export class DurableCallbackReceipts {
 constructor(path) {
  this.db=new DatabaseSync(path);
  this.db.exec('CREATE TABLE IF NOT EXISTS dev_callback_receipts (command_id TEXT PRIMARY KEY, callback_id TEXT NOT NULL, result_id TEXT NOT NULL, created_at INTEGER NOT NULL)');
 }
 // Same isolated ledger; initialized only by the receipt-delivery path.
 ensureConversationReceipts(){
  this.db.exec(`CREATE TABLE IF NOT EXISTS j04_conversation_receipts (
    command_id TEXT PRIMARY KEY, callback_id TEXT NOT NULL, result_id TEXT NOT NULL,
    owner_channel TEXT NOT NULL, conversation_id TEXT NOT NULL, response_id TEXT NOT NULL UNIQUE,
    offered_at INTEGER NOT NULL, acked_at INTEGER, signature_fingerprint TEXT, signed_observation TEXT
  )`);
 }
 claim({environment,commandId,callbackId,resultId,authenticated,correlationVerified,uniqueResult=false}) {
  if(environment!=='DEV'||authenticated!==true||correlationVerified!==true||
     !commandId||!callbackId||!resultId) return {accepted:false,reason:'invalid_or_unverified'};
  // A native receipt digest identifies one immutable result, not one command.
  // The INSERT predicate and primary-key check are one SQLite write statement;
  // a second command cannot claim the same native result after a restart.
  // Generic workflows retain their existing per-command semantics.
  const outcome=uniqueResult===true
    ? this.db.prepare('INSERT OR IGNORE INTO dev_callback_receipts(command_id,callback_id,result_id,created_at) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM dev_callback_receipts WHERE result_id=?)')
      .run(commandId,callbackId,resultId,Date.now(),resultId)
    : this.db.prepare('INSERT OR IGNORE INTO dev_callback_receipts(command_id,callback_id,result_id,created_at) VALUES(?,?,?,?)')
      .run(commandId,callbackId,resultId,Date.now());
  if(outcome.changes===1) return {accepted:true,reason:'first_receipt'};
  const prior=this.db.prepare('SELECT callback_id,result_id FROM dev_callback_receipts WHERE command_id=?').get(commandId);
  if(prior) return {accepted:false,reason:prior.callback_id===callbackId&&prior.result_id===resultId?'duplicate_callback':'conflicting_callback'};
  return {accepted:false,reason:uniqueResult===true?'native_result_already_claimed':'conflicting_callback'};
 }
 // These ports are called only after the runtime validates trusted owner pairing.
 offerConversation({commandId,callbackId,resultId,ownerChannel,conversationId,responseId}) {
  this.ensureConversationReceipts();
  const args=[commandId,callbackId,resultId,ownerChannel,conversationId,responseId];
  this.db.prepare(`INSERT OR IGNORE INTO j04_conversation_receipts
    (command_id,callback_id,result_id,owner_channel,conversation_id,response_id,offered_at)
    SELECT ?,?,?,?,?,?,? WHERE EXISTS
    (SELECT 1 FROM dev_callback_receipts WHERE command_id=? AND callback_id=? AND result_id=?)`)
    .run(...args,Date.now(),commandId,callbackId,resultId);
  const row=this.db.prepare(`SELECT offered_at,acked_at FROM j04_conversation_receipts
   WHERE command_id=? AND callback_id=? AND result_id=? AND owner_channel=? AND conversation_id=? AND response_id=?`).get(...args);
  return row ? {offered:row.acked_at===null,acknowledged:row.acked_at!==null,offeredAt:row.offered_at} : {offered:false,acknowledged:false};
 }
 readConversationOffer({commandId,callbackId,resultId,ownerChannel,conversationId,responseId}) {
  // No lazy creation by a read or by an unoffered ACK.
  if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='j04_conversation_receipts'").get()) return null;
  const row=this.db.prepare(`SELECT offered_at,acked_at,signature_fingerprint FROM j04_conversation_receipts
    WHERE command_id=? AND callback_id=? AND result_id=? AND owner_channel=? AND conversation_id=? AND response_id=?`)
    .get(commandId,callbackId,resultId,ownerChannel,conversationId,responseId);
  return row?{offeredAt:row.offered_at,acknowledged:row.acked_at!==null,signatureFingerprint:row.signature_fingerprint}:null;
 }
 acknowledgeConversation({commandId,callbackId,resultId,ownerChannel,conversationId,responseId,signatureFingerprint,signedObservation}) {
  if(typeof signatureFingerprint!=='string'||!/^[a-f0-9]{64}$/.test(signatureFingerprint)||
     !signedObservation||typeof signedObservation.signature!=='string') return false;
  const encoded=Buffer.from(signedObservation.signature,'base64');
  if(encoded.length!==64||encoded.toString('base64')!==signedObservation.signature||
     createHash('sha256').update(encoded).digest('hex')!==signatureFingerprint) return false;
  const observation=JSON.stringify(signedObservation);
  if(Buffer.byteLength(observation)>8192) return false;
  if(!this.readConversationOffer({commandId,callbackId,resultId,ownerChannel,conversationId,responseId})) return false;
  const outcome=this.db.prepare(`UPDATE j04_conversation_receipts SET acked_at=?,signature_fingerprint=?,signed_observation=?
    WHERE command_id=? AND callback_id=? AND result_id=? AND owner_channel=? AND conversation_id=? AND response_id=? AND acked_at IS NULL`)
    .run(Date.now(),signatureFingerprint,observation,commandId,callbackId,resultId,ownerChannel,conversationId,responseId);
  return outcome.changes===1;
 }
 close(){this.db.close();}
}
