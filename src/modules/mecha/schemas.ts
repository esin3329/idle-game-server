import { z } from 'zod';

/** POST /parts/equip, POST /parts/upgrade body */
export const partCodeSchema = z.object({
  partCode: z.string().min(1),
});
export type PartCodeInput = z.infer<typeof partCodeSchema>;

/** POST /mecha/configs body */
export const createConfigSchema = z.object({
  name: z.string().min(1).max(20),
  frame: z.string().min(1),
  weapon: z.string().min(1),
  core: z.string().min(1),
  module: z.string().min(1),
});
export type CreateConfigInput = z.infer<typeof createConfigSchema>;

/** PUT /mecha/configs/:id body */
export const updateConfigSchema = z.object({
  name: z.string().min(1).max(20).optional(),
  frame: z.string().min(1).optional(),
  weapon: z.string().min(1).optional(),
  core: z.string().min(1).optional(),
  module: z.string().min(1).optional(),
});
export type UpdateConfigInput = z.infer<typeof updateConfigSchema>;
