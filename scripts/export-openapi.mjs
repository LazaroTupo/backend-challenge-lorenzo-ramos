// Regenera docs/openapi.yaml a partir de los esquemas de las rutas (la misma
// fuente que valida las peticiones y que sirve Swagger UI en /docs).
//   npm run openapi
import { writeFileSync } from 'node:fs';
import { buildApp } from '../dist/app.js';
import { pool } from '../dist/db.js';

const app = await buildApp({ logLevel: 'silent' });
await app.ready();
writeFileSync(new URL('../docs/openapi.yaml', import.meta.url), app.swagger({ yaml: true }));
await app.close();
await pool.end();
console.log('docs/openapi.yaml updated');
