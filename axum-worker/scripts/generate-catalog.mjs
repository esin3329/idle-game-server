// Builds src/stage_catalog_generated.py from the canonical TypeScript sources.
// Needs Node >= 22.13 (module.stripTypeScriptTypes) and no npm packages.
import { readFile, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const repoRoot = new URL('../../', import.meta.url);
const readSource = (path) => readFile(new URL(path, repoRoot), 'utf8');

// stages.ts has no imports, so its stripped source can be evaluated directly.
// The extra export exposes the legacy boss mapping without editing the original.
const stagesSource = stripTypeScriptTypes(await readSource('src/data/stages.ts'));
const moduleSource = `${stagesSource}\nexport { LEGACY_STAGE_BOSS_CODES };\n`;
const { STAGES, getStageBosses, LEGACY_STAGE_BOSS_CODES } = await import(
  `data:text/javascript;base64,${Buffer.from(moduleSource).toString('base64')}`
);

// Last-resort numeric defaults live in the route, written as
// `s.<field> ?? staticStage?.<field> ?? <number>`.
const routeSource = await readSource('src/stages.routes.ts');
const defaults = Object.fromEntries(
  [...routeSource.matchAll(/s\.(\w+) \?\? staticStage\?\.\1 \?\? (\d+)/g)]
    .map(([, field, value]) => [field, Number(value)]),
);
const expected = ['maxKills', 'maxCoreEnergy', 'corePerKill', 'scrapPerKill'];
if (expected.some((field) => !(field in defaults)) || Object.keys(defaults).length !== expected.length) {
  throw new Error(`Unexpected defaults in src/stages.routes.ts: ${JSON.stringify(defaults)}. Update the Python catalog.`);
}

const stageIds = [...STAGES.map((stage) => stage.id), ...Object.keys(LEGACY_STAGE_BOSS_CODES)];
const catalog = {
  stages: STAGES,
  bossesByStageId: Object.fromEntries(stageIds.map((id) => [id, getStageBosses(id)])),
  defaults,
};

await writeFile(new URL('../src/catalog.generated.json', import.meta.url), JSON.stringify(catalog), 'utf8');

