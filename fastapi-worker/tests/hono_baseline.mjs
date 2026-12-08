// Prints what the real Hono route answers to an anonymous GET /api/stages.
// stdin: { [caseName]: rows[] | null }. null keeps the JSON-mode repository as is.
// argv[2]: output file, { [caseName]: { status, body } } with the raw response text.
import { readFileSync, writeFileSync } from 'node:fs';
import { Hono } from 'hono';
import { getBattleRepo } from '../../src/provider.ts';
import stagesRoutes from '../../src/stages.routes.ts';

const cases = JSON.parse(readFileSync(0, 'utf8'));
const app = new Hono().route('/api', stagesRoutes);
const repo = await getBattleRepo();
const jsonModeGetStages = repo.getStages;
const results = {};

for (const [name, rows] of Object.entries(cases)) {
  repo.getStages = rows === null ? jsonModeGetStages : async () => rows;
  const response = await app.request('/api/stages');
  results[name] = { status: response.status, body: await response.text() };
}

// A file, so that log lines on stdout cannot corrupt the result.
writeFileSync(process.argv[2], JSON.stringify(results), 'utf8');
