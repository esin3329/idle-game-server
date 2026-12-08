/**
 * Hono side of bench-native-stages.mts: the real app on @hono/node-server, started like
 * src/index.ts but without the AI run worker, whose polling would only add noise.
 * Runs the tsc output in BENCH_DIST with plain node, like `npm start`.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';

const dist = process.env.BENCH_DIST;
if (!dist) throw new Error('BENCH_DIST is required; run bench-native-stages.mts instead');
const load = (file: string): Promise<unknown> => import(pathToFileURL(join(dist, file)).href);

const { validateProductionSecrets } =
  await load('shared/validate-secrets.js') as typeof import('../src/shared/validate-secrets.js');
const { app } = await load('app.js') as typeof import('../src/app.js');

validateProductionSecrets();
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: Number(process.env.PORT) });
