/**
 * fashionDesignService.ts — Business logic for Fashion & Apparel Design (Team 18)
 *
 * Rules:
 * - Never produce final production-ready garment patterns without size + technical review.
 * - Never copy or reference well-known brand jerseys/motifs.
 * - Validate panel constraints, numbering, logo placement, motif repeat, trademark safety.
 */

import { db } from "@workspace/db";
import {
  fashionDesignOrdersTable,
  fashionDesignBlueprintsTable,
  FASHION_ORDER_STATUSES,
  FASHION_SERVICE_TYPES,
  BLUEPRINT_PANELS,
  type FashionDesignOrder,
  type FashionDesignBlueprint,
  type FashionOrderStatus,
} from "../domains/fashion-design/schema.js";
import {
  checkGenerationAllowed,
  recordGenerationUsed,
  cacheIdempotencyResult,
} from "../domains/fashion-design/generationGuard.js";
import { validateBlueprintUrls } from "../domains/fashion-design/fileSafety.js";
import { desc, and, like, SQL } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import { uploadToSupabase } from "../lib/supabaseStorage.js";
import { getImageRouterStatus, tryGenerateImageViaRouter } from "./imageRouterService.js";
import { getProviderApiKey } from "./aiSecretService.js";
import { generateReplicateImageDirect } from "./imageDesignerService.js";
import { aiProvidersTable } from "@workspace/db";
import { eq } from "drizzle-orm";

// ── Trademark keyword blocklist ────────────────────────────────────────────────
// Prevents copying well-known brand marks. Add more as needed.
const TRADEMARK_BLOCKLIST = [
  "nike", "adidas", "puma", "reebok", "under armour", "underarmour",
  "jordan", "air jordan", "gucci", "louis vuitton", "lv", "supreme",
  "balenciaga", "off-white", "bape", "champion", "fila", "new balance",
  "vans", "converse", "lacoste", "polo ralph lauren", "tommy hilfiger",
  "burberry", "versace", "armani", "calvin klein", "diesel",
  "manchester united", "barcelona", "real madrid", "liverpool",
  "chelsea", "arsenal", "juventus", "psg", "inter milan",
  "bayern munich", "milan", "liverpool fc",
];

// ── Panel size constraints by service type ────────────────────────────────────
const PANEL_CONSTRAINTS: Record<string, { minW: number; maxW: number; minH: number; maxH: number }> = {
  "logo-area":    { minW: 50,  maxW: 300, minH: 50,  maxH: 300 },
  "sponsor":      { minW: 30,  maxW: 200, minH: 20,  maxH: 80  },
  "number":       { minW: 60,  maxW: 200, minH: 80,  maxH: 300 },
  "name":         { minW: 80,  maxW: 400, minH: 30,  maxH: 80  },
  "front":        { minW: 300, maxW: 600, minH: 400, maxH: 900 },
  "back":         { minW: 300, maxW: 600, minH: 400, maxH: 900 },
  "sleeves":      { minW: 80,  maxW: 200, minH: 200, maxH: 600 },
  "collar":       { minW: 100, maxW: 250, minH: 40,  maxH: 100 },
  "pocket":       { minW: 60,  maxW: 180, minH: 60,  maxH: 180 },
  "garment-panels": { minW: 100, maxW: 600, minH: 100, maxH: 900 },
};

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CreateOrderInput {
  customerName: string;
  customerEmail: string;
  orderName: string;
  description?: string;
  serviceType: string;
  quantity?: number;
  colorways?: string[];
  motifConfig?: Record<string, unknown>;
}

export interface UpdateOrderStatusInput {
  status: FashionOrderStatus;
  adminNotes?: string;
}

export interface SaveBlueprintInput {
  panels?: Record<string, unknown>;
  placementSpec?: Record<string, unknown>;
  panelConstraints?: Record<string, unknown>;
  logoPlacement?: Record<string, unknown>;
  numberValue?: string;
  nameValue?: string;
  numberFont?: string;
  numberColor?: string;
  sponsors?: Array<Record<string, unknown>>;
}

export interface TrademarkCheckResult {
  safe: boolean;
  flags: string[];
  checkedFields: string[];
}

export interface GenerationResult {
  outputs: Record<string, unknown>;
  warnings: string[];
}

export interface ListOrdersOptions {
  page?: number;
  pageSize?: number;
  status?: string;
  serviceType?: string;
  search?: string;
}

// ── Validation helpers ────────────────────────────────────────────────────────

export function validateServiceType(serviceType: string): void {
  if (!FASHION_SERVICE_TYPES.includes(serviceType as typeof FASHION_SERVICE_TYPES[number])) {
    throw new Error(`Invalid service type: "${serviceType}". Allowed: ${FASHION_SERVICE_TYPES.join(", ")}`);
  }
}

export function validateStatus(status: string): asserts status is FashionOrderStatus {
  if (!FASHION_ORDER_STATUSES.includes(status as FashionOrderStatus)) {
    throw new Error(`Invalid status: "${status}". Allowed: ${FASHION_ORDER_STATUSES.join(", ")}`);
  }
}

export function validatePanelConstraints(
  panels: Record<string, { size?: { w: number; h: number } }>,
): { violations: string[] } {
  const violations: string[] = [];
  for (const [panel, config] of Object.entries(panels)) {
    const constraint = PANEL_CONSTRAINTS[panel];
    if (!constraint || !config?.size) continue;
    const { w, h } = config.size;
    if (w < constraint.minW || w > constraint.maxW) {
      violations.push(`Panel "${panel}" width ${w}px is outside allowed range ${constraint.minW}–${constraint.maxW}px`);
    }
    if (h < constraint.minH || h > constraint.maxH) {
      violations.push(`Panel "${panel}" height ${h}px is outside allowed range ${constraint.minH}–${constraint.maxH}px`);
    }
  }
  return { violations };
}

export function validateNumbering(numberValue?: string | null): { valid: boolean; error?: string } {
  if (!numberValue) return { valid: true };
  const n = parseInt(numberValue, 10);
  if (isNaN(n)) return { valid: false, error: "Number must be numeric" };
  if (n < 0 || n > 99) return { valid: false, error: "Jersey number must be between 0 and 99" };
  return { valid: true };
}

export function validateMotifRepeat(motifConfig?: Record<string, unknown> | null): { valid: boolean; error?: string } {
  if (!motifConfig) return { valid: true };
  const scale = Number(motifConfig["scale"] ?? 1);
  if (scale <= 0 || scale > 10) return { valid: false, error: "Motif scale must be between 0 and 10" };
  return { valid: true };
}

// ── Trademark check ───────────────────────────────────────────────────────────

export function checkTrademark(fields: Record<string, string>): TrademarkCheckResult {
  const flags: string[] = [];
  const checkedFields = Object.keys(fields);

  for (const [fieldName, value] of Object.entries(fields)) {
    const lower = value.toLowerCase();
    for (const mark of TRADEMARK_BLOCKLIST) {
      if (lower.includes(mark)) {
        flags.push(`Field "${fieldName}" contains potentially trademarked term: "${mark}"`);
      }
    }
  }

  return { safe: flags.length === 0, flags, checkedFields };
}

// ── Service functions ─────────────────────────────────────────────────────────

export async function createOrder(input: CreateOrderInput): Promise<FashionDesignOrder> {
  validateServiceType(input.serviceType);

  // Trademark check on initial fields
  const tmCheck = checkTrademark({
    orderName: input.orderName,
    description: input.description ?? "",
  });

  const [order] = await db
    .insert(fashionDesignOrdersTable)
    .values({
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      orderName: input.orderName,
      description: input.description ?? null,
      serviceType: input.serviceType,
      quantity: input.quantity ?? 1,
      colorways: input.colorways ?? [],
      motifConfig: input.motifConfig ?? null,
      status: "draft",
      trademarkSafe: tmCheck.safe,
      trademarkNotes: tmCheck.flags.length > 0 ? tmCheck.flags.join("; ") : null,
    })
    .returning();

  logger.info({ orderId: order!.id, serviceType: input.serviceType }, "[fashion-design] Order created");
  return order!;
}

export async function listOrders(opts: ListOrdersOptions = {}): Promise<{
  items: FashionDesignOrder[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, opts.pageSize ?? 20);
  const offset = (page - 1) * pageSize;

  // Build where conditions
  const conditions: SQL[] = [];
  if (opts.status) {
    validateStatus(opts.status);
    conditions.push(eq(fashionDesignOrdersTable.status, opts.status));
  }
  if (opts.serviceType) {
    conditions.push(eq(fashionDesignOrdersTable.serviceType, opts.serviceType));
  }
  if (opts.search) {
    conditions.push(like(fashionDesignOrdersTable.orderName, `%${opts.search}%`));
  }

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [items, countRows] = await Promise.all([
    db
      .select()
      .from(fashionDesignOrdersTable)
      .where(where)
      .orderBy(desc(fashionDesignOrdersTable.createdAt))
      .limit(pageSize)
      .offset(offset),
    db.select({ id: fashionDesignOrdersTable.id }).from(fashionDesignOrdersTable).where(where),
  ]);

  return { items, total: countRows.length, page, pageSize };
}

export async function getOrder(id: number): Promise<FashionDesignOrder | null> {
  const [order] = await db
    .select()
    .from(fashionDesignOrdersTable)
    .where(eq(fashionDesignOrdersTable.id, id))
    .limit(1);
  return order ?? null;
}

export async function updateOrderStatus(
  id: number,
  input: UpdateOrderStatusInput,
): Promise<FashionDesignOrder | null> {
  validateStatus(input.status);

  const existing = await getOrder(id);
  if (!existing) return null;

  // Guard: cannot move to approved/delivered without trademark safety
  if (["approved", "delivered"].includes(input.status) && !existing.trademarkSafe) {
    throw new Error("Cannot approve or deliver an order flagged for trademark issues");
  }

  // Guard: cannot skip blueprint_ready → generating — must have a blueprint
  if (input.status === "generating") {
    const bp = await getBlueprint(id);
    if (!bp) throw new Error("Cannot start generation: no blueprint saved for this order");
  }

  const [updated] = await db
    .update(fashionDesignOrdersTable)
    .set({
      status: input.status,
      adminNotes: input.adminNotes ?? existing.adminNotes,
    })
    .where(eq(fashionDesignOrdersTable.id, id))
    .returning();

  logger.info({ orderId: id, status: input.status }, "[fashion-design] Order status updated");
  return updated ?? null;
}

export async function updateOrderColorways(
  id: number,
  colorways: string[],
  motifConfig?: Record<string, unknown>,
): Promise<FashionDesignOrder | null> {
  const [updated] = await db
    .update(fashionDesignOrdersTable)
    .set({
      colorways,
      ...(motifConfig !== undefined ? { motifConfig } : {}),
    })
    .where(eq(fashionDesignOrdersTable.id, id))
    .returning();
  return updated ?? null;
}

export async function deleteOrder(id: number): Promise<boolean> {
  const existing = await getOrder(id);
  if (!existing) return false;
  if (["approved", "delivered"].includes(existing.status)) {
    throw new Error("Cannot delete an approved or delivered order");
  }
  await db.delete(fashionDesignOrdersTable).where(eq(fashionDesignOrdersTable.id, id));
  logger.info({ orderId: id }, "[fashion-design] Order deleted");
  return true;
}

// ── Blueprint ─────────────────────────────────────────────────────────────────

export async function getBlueprint(orderId: number): Promise<FashionDesignBlueprint | null> {
  const [bp] = await db
    .select()
    .from(fashionDesignBlueprintsTable)
    .where(eq(fashionDesignBlueprintsTable.orderId, orderId))
    .limit(1);
  return bp ?? null;
}

export async function saveBlueprint(
  orderId: number,
  input: SaveBlueprintInput,
): Promise<{ blueprint: FashionDesignBlueprint; violations: string[]; numberingError?: string }> {
  const order = await getOrder(orderId);
  if (!order) throw new Error("Order not found");

  // Validate panel constraints
  const panels = (input.panels ?? {}) as Record<string, { size?: { w: number; h: number } }>;
  const { violations } = validatePanelConstraints(panels);

  // Validate numbering
  const numResult = validateNumbering(input.numberValue);
  const numberingError = numResult.valid ? undefined : numResult.error;

  // Validate motif repeat
  const motifResult = validateMotifRepeat(order.motifConfig as Record<string, unknown> | null);
  if (!motifResult.valid && motifResult.error) {
    violations.push(motifResult.error);
  }

  // ── File safety: validate logo / sponsor URLs ────────────────────────────
  const urlViolations = await validateBlueprintUrls(
    {
      logoPlacement: input.logoPlacement as Record<string, unknown> | null,
      sponsors: input.sponsors as Array<Record<string, unknown>> | null,
    },
    orderId,
  );
  for (const v of urlViolations) violations.push(v);

  // Trademark check on name/number fields
  const tmFields: Record<string, string> = {};
  if (input.nameValue) tmFields["nameValue"] = input.nameValue;
  if (input.sponsors) {
    for (const [i, s] of (input.sponsors as Array<{ name?: string }>).entries()) {
      if (s.name) tmFields[`sponsor[${i}]`] = s.name;
    }
  }
  if (Object.keys(tmFields).length > 0) {
    const tmCheck = checkTrademark(tmFields);
    if (!tmCheck.safe) {
      // Update order trademark flag
      await db
        .update(fashionDesignOrdersTable)
        .set({ trademarkSafe: false, trademarkNotes: tmCheck.flags.join("; ") })
        .where(eq(fashionDesignOrdersTable.id, orderId));
    }
  }

  // Upsert blueprint
  const existing = await getBlueprint(orderId);
  let blueprint: FashionDesignBlueprint;

  if (existing) {
    const [updated] = await db
      .update(fashionDesignBlueprintsTable)
      .set({
        panels: input.panels ?? existing.panels,
        placementSpec: input.placementSpec ?? existing.placementSpec,
        panelConstraints: input.panelConstraints ?? existing.panelConstraints,
        logoPlacement: input.logoPlacement ?? existing.logoPlacement,
        numberValue: input.numberValue ?? existing.numberValue,
        nameValue: input.nameValue ?? existing.nameValue,
        numberFont: input.numberFont ?? existing.numberFont,
        numberColor: input.numberColor ?? existing.numberColor,
        sponsors: input.sponsors ?? existing.sponsors,
      })
      .where(eq(fashionDesignBlueprintsTable.orderId, orderId))
      .returning();
    blueprint = updated!;
  } else {
    const [created] = await db
      .insert(fashionDesignBlueprintsTable)
      .values({
        orderId,
        panels: input.panels ?? {},
        placementSpec: input.placementSpec ?? null,
        panelConstraints: input.panelConstraints ?? null,
        logoPlacement: input.logoPlacement ?? null,
        numberValue: input.numberValue ?? null,
        nameValue: input.nameValue ?? null,
        numberFont: input.numberFont ?? null,
        numberColor: input.numberColor ?? null,
        sponsors: input.sponsors ?? [],
      })
      .returning();
    blueprint = created!;
  }

  // Advance order to blueprint_ready if still in draft
  if (order.status === "draft" && violations.length === 0 && !numberingError) {
    await db
      .update(fashionDesignOrdersTable)
      .set({ status: "blueprint_ready" })
      .where(eq(fashionDesignOrdersTable.id, orderId));
  }

  logger.info({ orderId, violations, numberingError }, "[fashion-design] Blueprint saved");
  return { blueprint, violations, numberingError };
}

// ── Trademark explicit check ───────────────────────────────────────────────────

export async function runTrademarkCheck(
  orderId: number,
): Promise<{ order: FashionDesignOrder; result: TrademarkCheckResult }> {
  const order = await getOrder(orderId);
  if (!order) throw new Error("Order not found");

  const bp = await getBlueprint(orderId);
  const fieldsToCheck: Record<string, string> = {
    orderName: order.orderName,
    description: order.description ?? "",
  };
  if (bp?.nameValue) fieldsToCheck["name"] = bp.nameValue;
  if (bp?.sponsors) {
    for (const [i, s] of (bp.sponsors as Array<{ name?: string }>).entries()) {
      if (s.name) fieldsToCheck[`sponsor_${i}`] = s.name;
    }
  }

  const result = checkTrademark(fieldsToCheck);

  const [updated] = await db
    .update(fashionDesignOrdersTable)
    .set({
      trademarkSafe: result.safe,
      trademarkNotes: result.flags.join("; ") || null,
      status: !result.safe ? "trademark_flagged" : order.status,
    })
    .where(eq(fashionDesignOrdersTable.id, orderId))
    .returning();

  return { order: updated!, result };
}

// ── Output generation (mock — production requires AI pipeline integration) ────

export interface Generated3DAsset {
  glbUrl?: string;
  gltfUrl?: string;
  previewUrl?: string;
  provider?: string;
}

const REAL_3D_MIME = new Map([
  ["model/gltf-binary", "glb"],
  ["model/gltf+json", "gltf"],
  ["application/octet-stream", "glb"],
]);

export async function persistGenerated3DAsset(input: {
  orderId: number;
  buffer: Buffer;
  contentType: string;
  provider?: string;
  previewUrl?: string;
}): Promise<Generated3DAsset> {
  const normalizedMime = input.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = REAL_3D_MIME.get(normalizedMime);
  if (!extension) throw new Error("INVALID_3D_ASSET_TYPE");
  if (!input.buffer.length) throw new Error("EMPTY_3D_ASSET");
  const maxBytes = 50 * 1024 * 1024;
  if (input.buffer.length > maxBytes) throw new Error("3D_ASSET_TOO_LARGE");

  const path = `fashion-design/3d/${input.orderId}/model.${extension}`;
  const publicUrl = await uploadToSupabase(path, input.buffer, normalizedMime);
  return {
    ...(extension === "glb" ? { glbUrl: publicUrl } : { gltfUrl: publicUrl }),
    ...(input.previewUrl ? { previewUrl: input.previewUrl } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
  };
}

export async function generateFashion3DAsset(orderId: number): Promise<Generated3DAsset | undefined> {
  const [provider] = await db.select().from(aiProvidersTable)
    .where(and(eq(aiProvidersTable.slug, "replicate"), eq(aiProvidersTable.isActive, true)))
    .limit(1);
  if (!provider) return undefined;

  const envVar = provider.apiKeyEnvVar ?? "";
  const apiKey = envVar ? process.env[envVar] : undefined;
  const metadata = (provider.metadata ?? {}) as Record<string, unknown>;
  const model = typeof metadata["fashion3dModel"] === "string" ? metadata["fashion3dModel"] : undefined;
  if (!apiKey || !model) return undefined;

  const order = await getOrder(orderId);
  if (!order) throw new Error("Order not found");
  const prompt = [
    "Create an original production visualization of a garment as a clean 3D model.",
    `Garment type: ${order.serviceType}.`,
    `Design brief: ${order.description ?? order.orderName}.`,
    `Colorways: ${(order.colorways as string[]).join(", ") || "unspecified"}.`,
    "No logos or trademarked brand elements. Output a GLB model suitable for interactive web preview.",
  ].join(" ");

  const create = await fetch(`${provider.baseUrl.replace(/\/$/, "")}/models/${model}/predictions`, {
    method: "POST",
    headers: { Authorization: `Token ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ input: {
      prompt,
      tier: "Gen-2",
      quality: "medium",
      material: "PBR",
      mesh_mode: "Quad",
      preview_render: false,
      geometry_file_format: "glb",
    } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!create.ok) throw new Error(`3D_PROVIDER_CREATE_FAILED_${create.status}`);
  let prediction = await create.json() as Record<string, unknown>;
  const getUrl = typeof prediction["urls"] === "object" && prediction["urls"]
    ? (prediction["urls"] as Record<string, unknown>)["get"] : undefined;

  for (let attempt = 0; attempt < 60 && prediction["status"] !== "succeeded"; attempt++) {
    if (prediction["status"] === "failed" || prediction["status"] === "canceled") {
      throw new Error("3D_PROVIDER_GENERATION_FAILED");
    }
    if (typeof getUrl !== "string") throw new Error("3D_PROVIDER_STATUS_URL_MISSING");
    await new Promise(resolve => setTimeout(resolve, 2000));
    const poll = await fetch(getUrl, { headers: { Authorization: `Token ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
    if (!poll.ok) throw new Error(`3D_PROVIDER_POLL_FAILED_${poll.status}`);
    prediction = await poll.json() as Record<string, unknown>;
  }
  if (prediction["status"] !== "succeeded") throw new Error("3D_PROVIDER_TIMEOUT");

  const output = prediction["output"];
  const outputValues = output && typeof output === "object" && !Array.isArray(output)
    ? Object.values(output as Record<string, unknown>) : [];
  const modelUrl = typeof output === "string" ? output :
    Array.isArray(output) ? output.find(v => typeof v === "string" && /\.glb(?:\?|$)/i.test(v)) :
    outputValues.find(v => typeof v === "string" && /\.glb(?:\?|$)/i.test(v));
  if (typeof modelUrl !== "string") throw new Error("3D_PROVIDER_GLB_MISSING");

  const download = await fetch(modelUrl, { signal: AbortSignal.timeout(60_000) });
  if (!download.ok) throw new Error(`3D_PROVIDER_DOWNLOAD_FAILED_${download.status}`);
  return persistGenerated3DAsset({
    orderId,
    buffer: Buffer.from(await download.arrayBuffer()),
    contentType: "model/gltf-binary",
    provider: provider.slug,
  });
}

function normalize3DAsset(value: unknown): Generated3DAsset | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const read = (key: string) => typeof source[key] === "string" && (source[key] as string).trim()
    ? (source[key] as string).trim() : undefined;
  const asset = {
    glbUrl: read("glbUrl") ?? read("glb_url"),
    gltfUrl: read("gltfUrl") ?? read("gltf_url"),
    previewUrl: read("previewUrl") ?? read("preview_url"),
    provider: read("provider"),
  };
  return asset.glbUrl || asset.gltfUrl ? asset : undefined;
}

type FashionPreviewImage = {
  imageUrl: string;
  provider: string;
  model: string;
  width: number;
  height: number;
  storagePath: string;
};

function compactPromptValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(compactPromptValue).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    try { return JSON.stringify(value); } catch { return ""; }
  }
  return "";
}

const FASHION_2D_REPLICATE_MODEL = "black-forest-labs/flux-schnell";

function fashionPreviewDimensions(aspectRatio: "3:4" | "4:3"): { width: number; height: number } {
  return aspectRatio === "3:4"
    ? { width: 768, height: 1024 }
    : { width: 1024, height: 768 };
}

function fashionImageExtension(contentType: string): string {
  const mime = contentType.split(";")[0]?.trim().toLowerCase();
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg") return "jpg";
  return "webp";
}

async function persistReplicateFashionPreview(input: {
  orderId: number;
  sourceUrl: string;
  filenamePrefix: string;
  model: string;
  aspectRatio: "3:4" | "4:3";
}): Promise<FashionPreviewImage> {
  const response = await fetch(input.sourceUrl, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`FASHION_REPLICATE_DOWNLOAD_FAILED_${response.status}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength === 0 || buffer.byteLength > 25 * 1024 * 1024) {
    throw new Error("FASHION_REPLICATE_IMAGE_SIZE_INVALID");
  }

  const contentType = response.headers.get("content-type") || "image/webp";
  const extension = fashionImageExtension(contentType);
  const storagePath =
    `fashion-design/2d/${input.orderId}/${input.filenamePrefix}-${Date.now()}.${extension}`;
  const imageUrl = await uploadToSupabase(storagePath, buffer, contentType);
  const dimensions = fashionPreviewDimensions(input.aspectRatio);

  return {
    imageUrl,
    provider: "replicate",
    model: input.model,
    width: dimensions.width,
    height: dimensions.height,
    storagePath,
  };
}

async function generateFashionPreview(input: {
  orderId: number;
  prompt: string;
  negativePrompt: string;
  aspectRatio: "3:4" | "4:3";
  filenamePrefix: string;
}): Promise<FashionPreviewImage | undefined> {
  // Do not spend minutes waiting for an offline/stopped GPU VM. If the router
  // is already healthy, prefer it; otherwise immediately use Replicate.
  const routerStatus = await getImageRouterStatus().catch(() => ({ status: "offline" }));
  if (routerStatus["status"] === "ok") {
    const local = await tryGenerateImageViaRouter({
      prompt: input.prompt,
      negativePrompt: input.negativePrompt,
      aspectRatio: input.aspectRatio,
      filenamePrefix: input.filenamePrefix,
      timeoutMs: 420_000,
    });
    if (local) {
      return {
        imageUrl: local.imageUrl,
        provider: local.provider,
        model: local.model,
        width: local.width,
        height: local.height,
        storagePath: local.storagePath,
      };
    }
  }

  const apiKey = getProviderApiKey("replicate");
  if (!apiKey) {
    logger.warn(
      { orderId: input.orderId },
      "[fashion-design] Replicate fallback is not configured",
    );
    return undefined;
  }

  try {
    const external = await generateReplicateImageDirect(
      FASHION_2D_REPLICATE_MODEL,
      {
        prompt: input.prompt,
        negativePrompt: input.negativePrompt,
        aspectRatio: input.aspectRatio,
      },
      apiKey,
      180_000,
    );

    return await persistReplicateFashionPreview({
      orderId: input.orderId,
      sourceUrl: external.imageUrl,
      filenamePrefix: input.filenamePrefix,
      model: external.model,
      aspectRatio: input.aspectRatio,
    });
  } catch (error) {
    logger.warn(
      { err: error, orderId: input.orderId, filenamePrefix: input.filenamePrefix },
      "[fashion-design] Replicate 2D fallback failed",
    );
    return undefined;
  }
}

async function generateFashion2DPreviews(
  order: FashionDesignOrder,
  blueprint: FashionDesignBlueprint,
): Promise<{
  flatDesign?: FashionPreviewImage;
  frontBackPreview?: FashionPreviewImage;
  warnings: string[];
}> {
  const colors = (order.colorways as string[]).join(", ") || "unspecified";
  const nameValue = blueprint.nameValue?.trim();
  const numberValue = blueprint.numberValue?.trim();
  const placement = compactPromptValue(blueprint.placementSpec);
  const motif = compactPromptValue(order.motifConfig);
  const common = [
    "Original fashion and apparel design. Do not copy any existing brand, club, or trademarked uniform.",
    `Garment type: ${order.serviceType}.`,
    `Design brief: ${order.description ?? order.orderName}.`,
    `Color palette: ${colors}.`,
    nameValue ? `Garment name text: ${nameValue}.` : "",
    numberValue ? `Garment number: ${numberValue}.` : "",
    placement ? `Placement guidance: ${placement.slice(0, 600)}.` : "",
    motif ? `Motif guidance: ${motif.slice(0, 400)}.` : "",
  ].filter(Boolean).join(" ");

  const warnings: string[] = [];
  const negativePrompt =
    "brand logos, trademarked logos, watermark, copied sports jersey, distorted garment, duplicate garment, illegible layout";

  const flat = await generateFashionPreview({
    orderId: order.id,
    prompt: [
      common,
      "Create a clean technical flat fashion illustration, front view, no human model, centered garment, neutral light background, crisp seams and panel boundaries, presentation-ready.",
    ].join(" "),
    negativePrompt,
    aspectRatio: "3:4",
    filenamePrefix: `fashion-${order.id}-flat`,
  });
  if (!flat) {
    warnings.push("Flat design render was unavailable; the structural composition is still available.");
  }

  const frontBack = await generateFashionPreview({
    orderId: order.id,
    prompt: [
      common,
      "Create a professional apparel presentation board showing FRONT and BACK views side by side, no human model, same garment and colors in both views, neutral studio background, realistic fabric texture, clear production visualization.",
    ].join(" "),
    negativePrompt,
    aspectRatio: "4:3",
    filenamePrefix: `fashion-${order.id}-front-back`,
  });
  if (!frontBack) {
    warnings.push("Front/back preview render was unavailable; the structural composition is still available.");
  }

  return {
    ...(flat ? { flatDesign: flat } : {}),
    ...(frontBack ? { frontBackPreview: frontBack } : {}),
    warnings,
  };
}

export interface GenerationOptions {
  /** Caller identifier (admin key suffix or IP) for domain rate limiting */
  callerId?: string;
  /** x-idempotency-key header value */
  idempotencyKey?: string;
  /** Estimated input tokens for this request */
  estimatedInputTokens?: number;
  /** Optional project ID for budget preflight */
  projectId?: string;
  /**
   * Canonical real-3D asset returned by the generation/provider pipeline.
   * A 2D preview alone never promotes an output to real-3d.
   */
  asset3d?: Generated3DAsset;
}

export async function generateOutputs(
  orderId: number,
  opts: GenerationOptions = {},
): Promise<GenerationResult & { fromCache?: boolean }> {
  const order = await getOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (!["blueprint_ready", "review"].includes(order.status)) {
    throw new Error(`Cannot generate: order status is "${order.status}". Must be "blueprint_ready".`);
  }
  if (!order.trademarkSafe) {
    throw new Error("Cannot generate outputs for an order with trademark flags. Resolve trademark issues first.");
  }

  // ── Cost & rate guard ────────────────────────────────────────────────────
  const callerId = opts.callerId ?? `order:${orderId}`;
  const guard = await checkGenerationAllowed({
    callerId,
    idempotencyKey: opts.idempotencyKey,
    estimatedInputTokens: opts.estimatedInputTokens,
    projectId: opts.projectId,
    orderStatus: order.status,
  });

  if (!guard.allowed) {
    if (guard.reason === "duplicate" && guard.cachedResult !== undefined) {
      return { ...(guard.cachedResult as GenerationResult), fromCache: true };
    }
    if (guard.reason === "rate_limited") {
      throw new Error(`Rate limit exceeded. Max ${guard.remainingGenerations ?? 0} generations remaining this hour.`);
    }
    if (guard.reason === "budget_exceeded") {
      throw new Error(
        `Budget exceeded: ${guard.currentBudgetUsd?.toFixed(4) ?? "?"} / ${guard.maxBudgetUsd?.toFixed(2) ?? "?"} max.`,
      );
    }
    if (guard.reason === "token_cap") {
      throw new Error("Request exceeds per-request token cap.");
    }
    throw new Error(`Generation blocked: ${guard.reason}`);
  }

  const bp = await getBlueprint(orderId);
  if (!bp) throw new Error("No blueprint found. Save a blueprint before generating.");

  const warnings: string[] = [];

  // Generate real 2D previews through the shared Image Router. The router
  // persists compressed output in Supabase Storage and returns permanent URLs.
  const previews = await generateFashion2DPreviews(order, bp);
  warnings.push(...previews.warnings);

  // 3D is an optional enhancement. A provider failure must not discard valid
  // 2D renders or leave the order stuck outside review.
  let generated3d = opts.asset3d;
  if (!generated3d) {
    try {
      generated3d = await generateFashion3DAsset(orderId);
    } catch (error) {
      logger.warn({ err: error, orderId }, "[fashion-design] Optional 3D generation failed");
      warnings.push("3D preview was unavailable; 2D fashion previews remain available.");
    }
  }

  // Validate motif before finalizing output metadata.
  const motifResult = validateMotifRepeat(order.motifConfig as Record<string, unknown> | null);
  if (!motifResult.valid && motifResult.error) warnings.push(motifResult.error);

  const asset3d = normalize3DAsset(generated3d);
  const canonicalAsset = asset3d ? {
    mode: "real-3d",
    ...asset3d,
  } : undefined;

  const previewOutput = (value: FashionPreviewImage | undefined) =>
    value ? { status: "completed", ...value } : null;

  // Build the composition JSON output (editable re-import format).
  const compositionJson = {
    version: "1.0",
    serviceType: order.serviceType,
    orderName: order.orderName,
    colorways: order.colorways,
    motifConfig: order.motifConfig,
    blueprint: {
      panels: bp.panels,
      placementSpec: bp.placementSpec,
      logoPlacement: bp.logoPlacement,
      name: bp.nameValue,
      number: bp.numberValue,
      numberFont: bp.numberFont,
      numberColor: bp.numberColor,
      sponsors: bp.sponsors,
    },
    outputs: {
      "flat-design": previewOutput(previews.flatDesign),
      "front-back-preview": previewOutput(previews.frontBackPreview),
      "colorways": { generated: order.colorways, count: (order.colorways as string[]).length },
      "motif-variants": { config: order.motifConfig, status: order.motifConfig ? "available" : "not_requested" },
      "placement-spec": bp.placementSpec ?? {},
      "composition-json": "self",
      ...(canonicalAsset ? { asset: canonicalAsset } : {}),
    },
    generatedAt: new Date().toISOString(),
    warnings: [
      "Final production patterns require size specification and technical review before manufacturing.",
      ...warnings,
    ],
  };

  const outputs = {
    ...(canonicalAsset ? { asset: canonicalAsset } : {}),
    "flat-design": previewOutput(previews.flatDesign),
    "front-back-preview": previewOutput(previews.frontBackPreview),
    "colorways": order.colorways,
    "motif-variants": order.motifConfig ? { config: order.motifConfig } : null,
    "placement-spec": bp.placementSpec ?? {},
    "composition-json": compositionJson,
  };

  await db
    .update(fashionDesignOrdersTable)
    .set({ status: "review", outputs, compositionJson })
    .where(eq(fashionDesignOrdersTable.id, orderId));

  logger.info(
    {
      orderId,
      hasFlatDesign: Boolean(previews.flatDesign),
      hasFrontBackPreview: Boolean(previews.frontBackPreview),
      has3d: Boolean(canonicalAsset),
    },
    "[fashion-design] Outputs generated",
  );

  // Record rate slot and cache for idempotency
  recordGenerationUsed(callerId);
  const result: GenerationResult = {
    outputs,
    warnings: [
      "This output is a design visualization — final production patterns still require size specification and technical review.",
      ...warnings,
    ],
  };
  if (opts.idempotencyKey) {
    cacheIdempotencyResult(opts.idempotencyKey, result);
  }

  return result;
}

// ── Metadata helpers ──────────────────────────────────────────────────────────

export function getAvailableServices() {
  return FASHION_SERVICE_TYPES.map((type) => ({
    type,
    blueprintPanels: BLUEPRINT_PANELS,
    outputTypes: ["flat-design", "front-back-preview", "colorways", "motif-variants", "placement-spec", "composition-json"],
    panelConstraints: PANEL_CONSTRAINTS,
    notes: type === "batik-inspired"
      ? "Batik-inspired designs use traditional motif patterns. Ensure motif repeat scale ≤ 10."
      : undefined,
  }));
}
