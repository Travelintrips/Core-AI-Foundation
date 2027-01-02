export function acceptJ04ReceiptTransport(input:{
 env: NodeJS.ProcessEnv;
 host: string;
 principal: unknown;
 event: unknown;
 now?: number;
}): Promise<{status:number;body:Record<string,unknown>}>;

export type J04DeliveryBinding = {
 purpose: "J04_RECEIPT_CONVERSATION_V1"; environment: "DEV"; workerId: "openclaw-pchp-dev";
 ownerChannel: string; conversationId: string; commandId: string; callbackId: string;
 resultId: string; responseId: string; expiresAt: number; sourceLedgerSha256: string;
 nativeEvidence: {sessionId:string;executionRunId:string;ackRunId:string;sha256:string};
};
export function withJ04ConversationCustody(input:{
 env:NodeJS.ProcessEnv;host:string;ownerChannel:string|null;commandId:string;
 run:(ports:{binding:J04DeliveryBinding;receiptBytes:Buffer;ledger:unknown})=>Promise<Record<string,unknown>>;
}):Promise<Record<string,unknown>>;

export function runJ04ConversationTransport(input:{
 env:NodeJS.ProcessEnv;host:string;ownerChannel:string|null;commandId:string;
 operation:"offer"|"ack";responseId?:string;
 verifyPairing:(binding:J04DeliveryBinding)=>Promise<Record<string,unknown>|null>;
 verifyReceiver:(binding:J04DeliveryBinding,stored:{offeredAt:number})=>Promise<Record<string,unknown>|null>;
 formatOffer:(binding:J04DeliveryBinding,stored:{offeredAt:number})=>Promise<Record<string,unknown>|null>;
}):Promise<Record<string,unknown>>;
