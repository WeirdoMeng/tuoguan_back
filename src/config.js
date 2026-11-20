'use strict';

const { existsSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

function loadEnv() {
  const file = path.join(root, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
  return process.env;
}

function dataDirectory(env) {
  return path.resolve(root, env.DATA_DIR || 'data');
}

function wechatCredentials(env) {
  const appId = env.WX_APPID || '';
  const appSecret = env.WX_APP_SECRET || '';
  if (!/^wx[a-fA-F0-9]{16}$/.test(appId) || !/^[A-Fa-f0-9]{32}$/.test(appSecret)) {
    throw new Error('请在服务器中配置当前小程序的 WX_APPID 与 WX_APP_SECRET。');
  }
  return { appId, appSecret };
}

function configFrom(env) {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是有效的端口。');
  const credentials = wechatCredentials(env);
  const ticketKey = env.MEDIA_TICKET_KEY || '';
  if (!/^[a-fA-F0-9]{64}$/.test(ticketKey)) {
    throw new Error('MEDIA_TICKET_KEY 必须是 32 字节随机密钥的 64 位十六进制文本。');
  }

  let url;
  try {
    const address = env.PUBLIC_ORIGIN || (env.NODE_ENV === 'production' ? '' : `http://127.0.0.1:${port}`);
    url = new URL(address);
  } catch {
    throw new Error('请将 PUBLIC_ORIGIN 设置为后端的 HTTPS 根域名。');
  }
  const localHttp = env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('PUBLIC_ORIGIN 必须是 HTTPS 根域名，本机开发可用 http://127.0.0.1。');
  }
  return {
    port,
    host: env.HTTP_HOST || '127.0.0.1',
    directory: dataDirectory(env),
    publicOrigin: url.origin,
    ...credentials,
    ticketKey: Buffer.from(ticketKey, 'hex'),
  };
}

module.exports = { loadEnv, dataDirectory, configFrom, wechatCredentials };
