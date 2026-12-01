'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const express = require('express');
const { openStore } = require('../src/store');
const { hashAdminPassword } = require('../src/admin-auth');
const { createAdminRouter } = require('../src/admin-http');
const { createMediaStorage } = require('../src/media');
const { createPhotoSolvingSettings } = require('../src/photo-solving-settings');
const { createToolMembershipSettings } = require('../src/tool-membership-settings');
const { loadEnv, toolMembershipConfig } = require('../src/config');
const { registrationQrConfig } = require('./local-registration-qr');
const { createSecurityLog } = require('../src/security-log');
const { createSecurityLogQuery } = require('../src/security-log-query');

const directory = join(__dirname, '..', 'data', 'dev');
const credentialsPath = join(directory, 'admin-login.txt');

async function localPassword() {
  try {
    await readFile(credentialsPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const password = randomBytes(24).toString('base64url');
    await writeFile(credentialsPath, `username=admin\npassword=${password}\n`, { flag: 'wx', mode: 0o600 });
  }
  const match = /^username=admin\r?\npassword=([A-Za-z0-9_-]{32})\r?\n?$/.exec(await readFile(credentialsPath, 'utf8'));
  if (!match) throw new Error('本机后台凭据文件格式无效。');
  return match[1];
}

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('本机后台联调入口仅用于开发。');
  const environment = loadEnv();
  const qrConfig = registrationQrConfig(environment);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const initialPassword = await localPassword();
  const passwordHash = await hashAdminPassword(initialPassword);
  const store = openStore({ filename: join(directory, 'tuoguan.sqlite') });
  const mediaStorage = createMediaStorage({
    directory: join(directory, 'media'), publicOrigin: 'http://127.0.0.1:3001', secret: randomBytes(32),
  });
  const app = express();
  const logDirectory = join(directory, 'security-logs');
  const logKey = createHash('sha256').update('mmw local audit log\0').update(initialPassword).digest();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (req.get('host') !== '127.0.0.1:3001') return res.sendStatus(421);
    next();
  });
  app.use(createSecurityLog({ directory: logDirectory, key: logKey, publicOrigin: 'http://127.0.0.1:3001' }));
  app.use('/admin-api', createAdminRouter({
    store, username: 'admin', passwordHash, secure: false, mediaStorage,
    photoSolvingSettings: createPhotoSolvingSettings(directory),
    toolMembershipSettings: createToolMembershipSettings(directory, {
      ...toolMembershipConfig(environment), paymentDisabled: true,
    }),
    ...qrConfig,
    securityLogQuery: createSecurityLogQuery({ directory: logDirectory, key: logKey }),
    securityLogKey: logKey,
    origins: ['http://127.0.0.1:5173', 'http://localhost:5173'],
  }));
  const server = app.listen(3001, '127.0.0.1', () => {
    console.log('本机后台接口 http://127.0.0.1:3001');
    console.log('本机登录凭据文件 ' + credentialsPath);
  });
  server.once('error', (error) => {
    console.error('后台监听失败', error.code);
    process.exitCode = 1;
    void store.close();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => server.close(() => { void store.close(); }));
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
