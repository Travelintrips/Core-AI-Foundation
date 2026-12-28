export function acceptJ04ReceiptTransport(input:{
 env: NodeJS.ProcessEnv;
 host: string;
 principal: unknown;
 event: unknown;
 now?: number;
}): Promise<{status:number;body:Record<string,unknown>}>;
