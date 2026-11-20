'use strict';

const { mkdir } = require('node:fs/promises');
const path = require('node:path');
const { loadEnv, dataDirectory } = require('../src/config');
const { openStore } = require('../src/store');

async function main() {
  const args = process.argv.slice(2);
  const [id, name] = args;
  if (args.length !== 2 || !/^[a-zA-Z0-9_-]{1,64}$/.test(id || '') || !name?.trim() || name.trim().length > 60) {
    throw new Error('用法：npm run org:add -- <机构编号> "<机构名称>"');
  }
  const directory = dataDirectory(loadEnv());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = openStore({ filename: path.join(directory, 'tuoguan.sqlite') });
  try {
    await store.createOrganization({ id, name: name.trim() });
    console.log(`机构已创建：${name.trim()} (${id})`);
  } finally {
    await store.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
