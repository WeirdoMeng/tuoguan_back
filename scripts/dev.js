'use strict';

const { randomBytes, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const { rename, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isIPv4 } = require('node:net');
const { networkInterfaces } = require('node:os');
const { join } = require('node:path');
const express = require('express');
const { loadEnv, readEnv, toolMembershipConfig, wechatCredentials } = require('../src/config');
const { createHttpApp } = require('../src/http');
const { createPhotoSolving } = require('../src/photo-solving');
const { createPhotoSolvingSettings } = require('../src/photo-solving-settings');
const { createMediaStorage } = require('../src/media');
const { createToolMembership } = require('../src/tool-membership');
const { createToolMembershipSettings } = require('../src/tool-membership-settings');
const { openStore } = require('../src/store');
const { parentLinkId } = require('../src/enrollment');
const { createWeChat, WeChatError } = require('../src/wechat');

const loopback = '127.0.0.1';
const port = 3000;
const devKeyHeader = 'x-tuoguan-dev-key';
const directory = join(__dirname, '..', 'data', 'dev');
const organization = { id: 'local-demo', name: '本地联调托管中心' };
const identities = new Map([
  ['teacher', { openid: 'local-demo-teacher', label: '老师' }],
  ['parent', { openid: 'local-demo-parent', label: '家长' }],
  ['guest', { openid: 'local-demo-guest', label: '待登记用户' }],
]);
const demoStudentId = '8a70bfe416734132a9b37e6f4a5f6072';
const offlineQrMessage = '本机离线联调无法生成真实微信小程序码。使用已配置微信凭据的服务并完成微信认证后可扫码绑定。';

function devOptions(args) {
  if (args.length <= 1 && !args[0]?.startsWith('--')) {
    const role = args[0] || 'teacher';
    const selected = identities.get(role === 'owner' ? 'teacher' : role);
    if (!selected) throw new Error('本机角色可选 teacher、parent 或 guest');
    return { selected, host: loopback, lan: false };
  }
  if (args.length !== 2 || args[0] !== '--lan') {
    throw new Error('Wi-Fi 模式用法为 npm run dev -- --lan <私有 IPv4>');
  }
  const host = args[1];
  if (!isIPv4(host)) throw new Error('Wi-Fi 模式需要本机的私有 IPv4 地址');
  const [first, second] = host.split('.').map(Number);
  if (!(first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168))) {
    throw new Error('Wi-Fi 模式只接受 RFC1918 私有 IPv4 地址');
  }
  const isLocal = Object.values(networkInterfaces()).flat().some((info) => info?.address === host && !info.internal);
  if (!isLocal) throw new Error('Wi-Fi 地址需要属于本机当前的网络接口');
  return { host, lan: true };
}

async function publishLanKey(host, key) {
  const path = join(directory, 'lan-' + host + '.key');
  const temporary = path + '.' + process.pid + '.tmp';
  try {
    await writeFile(temporary, key + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return path;
}

async function seed(store) {
  if (!await store.findOrganization(organization.id)) {
    try {
      await store.createOrganization({ ...organization, reuseArchivedCode: false });
    } catch (error) {
      if (error.code !== 'ORGANIZATION_EXISTS') throw error;
      // Keep an archived demo out of the active data when starting the local service.
      if (!await store.findOrganization(organization.id)) return;
    }
  }
  await store.scope(organization.id).runTransaction(async (tx) => {
    const student = tx.collection('mmw_students').doc(demoStudentId);
    if ((await student.get()).data) return;
    const teacherOpenid = identities.get('teacher').openid;
    const parentOpenid = identities.get('parent').openid;
    const family = { contact1: '13000000000', contact2: '', guardian: '演示家长' };
    const createdAt = Date.now();
    await student.set({ data: {
      name: '演示学生', age: 8, school: '演示小学', grade: '二年级', ...family,
      active: true, teacherOpenid, createdAt, updatedAt: createdAt,
    } });
    const accounts = tx.collection('mmw_accounts');
    await accounts.doc(teacherOpenid).set({ data: { role: 'teacher', active: true, name: '演示老师', createdAt } });
    await accounts.doc(parentOpenid).set({ data: { role: 'parent', active: true, createdAt } });
    await tx.collection('mmw_parent_links').doc(parentLinkId(parentOpenid, demoStudentId)).set({ data: {
      ...family, parentOpenid, studentId: demoStudentId, active: true,
      createdAt, updatedAt: createdAt, guardianConsentAt: createdAt,
    } });
  }).catch((error) => {
    if (error.code !== 'NOT_FOUND') throw error;
  });
}

function report(error) {
  console.error('本机联调服务错误', error.code || error.message || 'INTERNAL');
}

async function main() {
  const { selected, host, lan } = devOptions(process.argv.slice(2));
  const environment = lan ? loadEnv() : process.env;
  if (environment.NODE_ENV === 'production') throw new Error('本机联调脚本不能在生产模式启动');
  const exchangeCode = lan
    ? createWeChat(wechatCredentials(environment)).exchangeCode
    : async () => selected.openid;
  const origin = 'http://' + host + ':' + port;
  const allowedHosts = new Set([host + ':' + port]);
  if (!lan) allowedHosts.add('localhost:' + port);
  const key = lan ? randomBytes(32).toString('base64url') : null;
  const keyBytes = lan ? Buffer.from(key, 'ascii') : null;
  const paymentSettings = createToolMembershipSettings(directory, {
    ...toolMembershipConfig(lan ? environment : readEnv()), paymentDisabled: true,
  });
  const store = openStore({ filename: join(directory, 'tuoguan.sqlite') });
  const wechat = {
    exchangeCode,
    async qrCode() { throw new WeChatError('QR_GENERATION_FAILED', offlineQrMessage); },
  };
  const toolMembership = createToolMembership({ store, wechat, readConfig: paymentSettings.read, onError: report });
  const issuedSessions = new Set();
  let server;
  let keyPath;
  let stopping;
  function stop() {
    if (!stopping) {
      stopping = (async () => {
        try {
          if (keyPath) await rm(keyPath, { force: true });
        } finally {
          if (server?.listening) await new Promise((resolve) => server.close(resolve));
          await store.close();
        }
      })();
    }
    return stopping;
  }
  try {
    if (!lan && selected !== identities.get('guest')) await seed(store);
    const app = createHttpApp({
      store: {
        ...store,
        async createSession(openid) {
          const result = await store.createSession(openid);
          issuedSessions.add(result.session.id);
          return result;
        },
        async getSession(token) {
          const session = await store.getSession(token);
          return session && issuedSessions.has(session.id) ? session : null;
        },
      },
      wechat,
      toolMembership,
      mediaStorage: createMediaStorage({ directory: join(directory, 'media'), publicOrigin: origin, secret: randomBytes(32) }),
      photoSolving: createPhotoSolving({ settings: createPhotoSolvingSettings(directory) }),
      onError: report,
    });

    const localApp = express();
    localApp.disable('x-powered-by');
    if (lan) {
      localApp.use('/api/v1/session', (req, res, next) => {
        const headers = req.headersDistinct[devKeyHeader] || [];
        if (headers.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(headers[0]) &&
            timingSafeEqual(Buffer.from(headers[0], 'ascii'), keyBytes)) return next();
        return res.status(403).set('Cache-Control', 'no-store').json({
          ok: false, error: { code: 'DEV_KEY_REQUIRED', message: 'Wi-Fi 联调需要当前启动生成的密钥。' },
        });
      });
    }
    localApp.use('/api/v1/actions', (_req, res, next) => {
      const sendJson = res.json;
      res.json = function sendLocalJson(body) {
        if (body?.error?.code === 'QR_GENERATION_FAILED') body.error.message = offlineQrMessage;
        return sendJson.call(this, body);
      };
      next();
    });
    localApp.use(app);
    server = createServer((req, res) => {
      const hosts = req.headersDistinct.host || [];
      if (hosts.length === 1 && allowedHosts.has(hosts[0].toLowerCase())) return localApp(req, res);
      res.writeHead(421, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: { code: 'LOCAL_HOST_REQUIRED', message: '请使用本机联调地址。' } }));
    });
    const listening = once(server, 'listening');
    server.listen(port, host);
    await listening;
    if (lan) keyPath = await publishLanKey(host, key);
    const shutdown = () => stop().catch(report);
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    if (lan) console.log('Wi-Fi 真机联调已启动，使用真实微信身份', origin);
    else console.log('本机离线联调已启动', origin, '当前演示身份', selected.label);
    if (keyPath) console.log('Wi-Fi 联调密钥文件位于', keyPath);
    console.log(offlineQrMessage);
  } catch (error) {
    await stop();
    throw error;
  }
}

main().catch((error) => {
  report(error);
  process.exitCode = 1;
});
