import { z } from 'zod';

/** :code path parameter of POST /research/:code/levelup */
export const researchCodeParamSchema = z.object({
  code: z.string().min(1),
});

export type ResearchCost = { electricity?: number; scrap?: number };
export type ResearchCurrency = 'electricity' | 'scrap';

export interface ResearchWalletBalances {
  electricity: number;
  scrap: number;
}
