import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { resetAdminStores } from '../../store-admin.js';

export { jsonAdminRepo as memoryAdminRepo, seedJsonSecurityEvent } from '../../store-admin.js';

registerMemoryReset('admin', resetAdminStores);
