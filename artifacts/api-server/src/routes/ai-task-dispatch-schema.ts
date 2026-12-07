import { z } from "zod";

// Shared identity contract for AI Task dispatch and timeline readback.
export const aiTaskDispatchExternalCommandIdSchema = z.string().regex(/^(?:ai-task:[a-zA-Z0-9_-]{1,100}:[1-9][0-9]*|batch:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}:job:B[0-9]{3}-[0-9]{2})$/);
