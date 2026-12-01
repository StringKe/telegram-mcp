import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Effect } from 'effect';

import { credentialsFile } from './config.ts';

const file = await Effect.runPromise(credentialsFile);

console.log('到 https://my.telegram.org -> API development tools 建一个应用，拿到 api_id 与 api_hash。');

const apiId = (prompt('api_id:') ?? '').trim();
const apiHash = (prompt('api_hash:') ?? '').trim();

if (!/^\d+$/.test(apiId) || apiHash === '') {
    console.error('api_id 要是正整数，api_hash 不能为空，没有写入。');
    process.exit(1);
}

mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
await Bun.write(file, `${JSON.stringify({ api_id: Number(apiId), api_hash: apiHash }, null, 4)}\n`);
chmodSync(file, 0o600);
console.log(`已写入 ${file}（权限 600）。环境变量 TELEGRAM_API_ID / TELEGRAM_API_HASH 都设了时优先用环境变量。`);
