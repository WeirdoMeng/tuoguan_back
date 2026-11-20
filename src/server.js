'use strict';

const { mkdir } = require('node:fs/promises');
const path = require('node:path');
const { loadEnv, configFrom } = require('./config');
const { openStore } = require('./store');
const { createWeChat } = require('./wechat');
const { createMediaStorage } = require('./media');
const { createHttpApp } = require('./http');
const { createAdminRouter } = require('./admin-http');

async function main() {
  const environment = loadEnv();
  const config = configFrom(environment);
  await mkdir(config.directory, { recursive: true, mode: 0o700 });
  const store = openStore({ filename: path.join(config.directory, 'tuoguan.sqlite') });
  const wechat = createWeChat(config);
  const mediaStorage = createMediaStorage({
    directory: path.join(config.directory, 'media'),
    publicOrigin: config.publicOrigin,
    secret: config.ticketKey,
  });
  const adminRouter = environment.ADMIN_USERNAME || environment.ADMIN_PASSWORD_HASH
    ? createAdminRouter({
      store,
      username: environment.ADMIN_USERNAME,
      passwordHash: environment.ADMIN_PASSWORD_HASH,
      qrCode: wechat.qrCode,
      mediaStorage,
      secure: config.publicOrigin.startsWith('https:'),
      origins: [config.publicOrigin],
    })
    : undefined;
  const adminWebDirectory = environment.ADMIN_WEB_DIR ? path.resolve(environment.ADMIN_WEB_DIR) : undefined;
  const app = createHttpApp({ store, wechat, mediaStorage, adminRouter, adminWebDirectory, onError: (error) => {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,70}$/.test(error.code) ? error.code : 'INTERNAL';
    console.error('请求处理失败', code);
  } });
  const server = app.listen(config.port, config.host, () => {
    console.log(`托管服务已启动，监听 ${config.host}:${config.port}`);
  });
  server.on('error', async (error) => {
    process.exitCode = 1;
    console.error('服务监听失败', error.code || 'LISTEN_ERROR');
    await store.close();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => server.close(async () => { await store.close(); }));
  }
}

main().catch((error) => {
  console.error('启动失败', error.message);
  process.exitCode = 1;
});
