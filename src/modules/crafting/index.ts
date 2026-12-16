export { default as craftingRoutes } from './routes.js';
export * from './schemas.js';
export {
  createCraftingService,
  requireBlueprint,
  requireBlueprintForResult,
  getPartMaterials,
  assertPartNotOwned,
  assertCraftMaterials,
  assertCraftCompletable,
  type CraftingService,
  type CraftingServiceDeps,
} from './service.js';
// postgres.repository.js is intentionally not re-exported: provider.ts loads it lazily.
export {
  memoryCraftingRepo,
  resetMemoryCraftingStores,
  setMemoryCraftingScrap,
  getMemoryCraftingScrap,
  addMemoryCraftingPart,
  getMemoryCraftingParts,
  setMemoryCraftingProfile,
  getMemoryCraftingItemLedger,
  setMemoryCraftCompletesAt,
} from './memory.repository.js';
