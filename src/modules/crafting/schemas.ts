import { z } from 'zod';

/** :blueprintCode path parameter of POST /crafting/:blueprintCode/start */
export const blueprintCodeParamSchema = z.object({
  blueprintCode: z.string().min(1),
});

/** :craftId path parameter of POST /crafting/:craftId/complete */
export const craftIdParamSchema = z.object({
  craftId: z.string().min(1),
});

/** Minimal view of an owned part used for material validation. */
export interface CraftMaterialPart {
  partCode: string;
  equipped: number;
}

/** Minimal view of a queued craft used for completion validation. */
export interface CraftCompletionState {
  playerId: string;
  completesAt: Date | string;
  completed: number;
}
