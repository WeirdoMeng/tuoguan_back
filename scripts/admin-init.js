'use strict';

const { randomBytes } = require('node:crypto');
const { mkdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { loadEnv, dataDirectory } = require('../src/config');
const { hashAdminPassword } = require('../src/admin-auth');

async function main() {
  const username = process.argv[2] || 'admin';
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(username)) throw new Error('用户名须为 3–64 个字母、数字、下划线或短横线。');
  const directory = dataDirectory(loadEnv());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const password = randomBytes(24).toString('base64url');
  const hash = await hashAdminPassword(password);
  const file = join(directory, `admin-setup-${Date.now()}.txt`);
  await writeFile(file, `ADMIN_USERNAME=${username}\nADMIN_PASSWORD_HASH=${hash}\n登录密码=${password}\n`, { flag: 'wx', mode: 0o600 });
  console.log('已生成管理员配置与登录密码文件 ' + file);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
