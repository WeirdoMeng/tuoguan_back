'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, createDecipheriv, createHash, createHmac } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createHttpApp } = require('../src/http');
const { createEnrollment } = require('../src/enrollment');
const { photoSolvingAllowance } = require('../src/photo-solving-allowance');
const { openStore } = require('../src/store');
const { createToolMembership, reconciliationInterval } = require('../src/tool-membership');
const { createToolMembershipSettings } = require('../src/tool-membership-settings');
const { createWeChat } = require('../src/wechat');
const { createAdminRouter } = require('../src/admin-http');
const { hashAdminPassword } = require('../src/admin-auth');

const config = {
  appId: 'wx1234567890abcdef',
  offerId: 'test-offer',
  appKey: 'test-app-key',
  productId: 'test-membership',
  notifyToken: 'TestNotifyToken',
  encodingAesKey: Buffer.alloc(32, 177).toString('base64').replace(/=$/, ''),
};
const sessionKey = 'test-session-key';
const member = 'test-member';
const another = 'test-other';
const path = '/api/v1/tools/membership/';

function sha1(fields) {
  return createHash('sha1').update(fields.sort().join('')).digest('hex');
}

function encrypt(event, appId = config.appId, encodingAesKey = config.encodingAesKey) {
  const message = Buffer.from(JSON.stringify(event));
  const prefix = Buffer.alloc(20);
  prefix.writeUInt32BE(message.length, 16);
  const packet = Buffer.concat([prefix, message, Buffer.from(appId)]);
  const pad = 32 - packet.length % 32;
  const key = Buffer.from(encodingAesKey + '=', 'base64');
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(Buffer.concat([packet, Buffer.alloc(pad, pad)])), cipher.final()]).toString('base64');
}

function readReply({ Encrypt, MsgSignature, TimeStamp, Nonce }, credentials) {
  assert.equal(MsgSignature, sha1([credentials.notifyToken, String(TimeStamp), Nonce, Encrypt]));
  const key = Buffer.from(credentials.encodingAesKey + '=', 'base64');
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const packet = Buffer.concat([decipher.update(Buffer.from(Encrypt, 'base64')), decipher.final()]);
  const end = 20 + packet.readUInt32BE(16);
  assert.equal(packet.subarray(end, packet.length - packet.at(-1)).toString(), credentials.appId);
  return JSON.parse(packet.subarray(20, end));
}

async function fixture(t, enabled = true, readConfig, { filename = ':memory:', withAdmin = false } = {}) {
  const store = openStore({ filename });
  const tokens = Object.fromEntries(await Promise.all([member, another].map(async (openid) => [openid, (await store.createSession(openid)).token])));
  const platform = new Map();
  const acknowledged = [];
  const queriedKeys = [];
  const errors = [];
  let weChatAvailable = true;
  let ackAvailable = true;
  let time = Date.UTC(2026, 10, 26);
  const now = () => time;
  const wechat = {
    async exchangeSession(code) { return { openid: code === 'other-code' ? another : member, sessionKey }; },
    async queryVirtualPayment(order, appKey) {
      if (!weChatAvailable) throw new Error('service unavailable');
      assert.equal(order.openid, member);
      queriedKeys.push(appKey);
      const response = platform.get(order.id);
      return response === null ? { orderMissing: true } : { order: response ?? { status: 0 } };
    },
    async confirmVirtualDelivery(id) {
      if (!ackAvailable) throw new Error('delivery unavailable');
      acknowledged.push(id);
    },
  };
  const membershipConfig = enabled ? config : {};
  const toolMembership = createToolMembership({ store, wechat, config: membershipConfig, readConfig, now,
    onError: (error) => errors.push(error.code) });
  const adminLogin = { username: 'fixture-admin', password: 'fixture-admin-password' };
  const adminRouter = withAdmin ? createAdminRouter({
    store, username: adminLogin.username, passwordHash: await hashAdminPassword(adminLogin.password),
    toolMembership, origins: [], secure: false, now,
  }) : undefined;
  const server = createHttpApp({ store, wechat, membershipConfig, readMembershipConfig: readConfig, toolMembership, adminRouter, now,
    onError: (error) => errors.push(error.code) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  let closing;
  const close = () => closing ??= new Promise(resolve => server.close(resolve)).then(() => store.close());
  t.after(close);
  const origin = 'http://127.0.0.1:' + server.address().port;

  async function request(route, body, openid = member, organizationId) {
    const headers = { 'content-type': 'application/json' };
    if (openid) headers.authorization = 'Bearer ' + tokens[openid];
    if (organizationId) headers['x-organization-id'] = organizationId;
    const response = await fetch(origin + route, { method: 'POST', headers, body: JSON.stringify(body) });
    return { http: response.status, ...(await response.json()) };
  }
  const post = (route, body = {}, openid) => request(path + route, body, openid);
  const action = (name, body = {}, openid, organizationId) =>
    request('/api/v1/actions', { ...body, action: name }, openid, organizationId);
  function paid(id, changes = {}) {
    platform.set(id, {
      order_id: id, env_type: 1, order_type: 0, status: 2,
      order_fee: 3990, paid_fee: 3990, left_fee: 3990, wx_order_id: '微信订单-' + id, ...changes,
    });
  }
  function clientTime() {
    return { timestamp: String(time / 1000), nonce: 'testNonce2026' };
  }
  async function notify(event, { appId, invalid = false, credentials = config } = {}) {
    const { timestamp, nonce } = clientTime();
    const Encrypt = encrypt(event, appId ?? credentials.appId, credentials.encodingAesKey);
    const hash = sha1([credentials.notifyToken, timestamp, nonce, Encrypt]);
    const query = new URLSearchParams({ timestamp, nonce, msg_signature: invalid ? '0'.repeat(40) : hash });
    const response = await fetch(origin + path + 'notify?' + query, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ Encrypt }) });
    return { http: response.status, ...(response.ok && readReply(await response.json(), credentials)) };
  }

  return { post, action, paid, notify, toolMembership, acknowledged, queriedKeys, errors, origin, clientTime, store, close, adminLogin,
    missing: id => platform.set(id, null),
    setTime: at => { time = at; },
    advance: () => { time += reconciliationInterval; },
    suspendWeChat: (value) => { weChatAvailable = !value; },
    suspendAck: (value) => { ackAvailable = !value; },
  };
}

test('membership status works without an organization and checkout stays disabled without payment settings', async t => {
  const f = await fixture(t, false);
  assert.deepEqual((await f.post('status')).data, { lifetimeMember: false, paymentAvailable: false, priceFen: 3990, pendingOutTradeNo: '' });
  assert.equal((await f.post('status', {}, null)).http, 401);
  assert.equal((await f.post('create-order', { code: 'fixture-code' })).error.code, 'PAYMENT_UNAVAILABLE');
});

test('未绑定时开通的会员在同一微信绑定家长后继续免工具广告', async t => {
  const f = await fixture(t);
  const organization = { id: 'fixture-membership-center', name: '测试机构', ownerOpenid: 'test-teacher' };
  await f.store.createOrganization(organization);
  const db = f.store.scope(organization.id);
  await db.collection('mmw_config').doc('utility-tools').set({ data: { enabled: true, adsEnabled: true } });
  await f.store.updatePlatformToolCatalog({ revision: 0, categories: [{
    id: 'practice', name: '练习工具', parentVisible: true, teacherVisible: true,
    tools: [{ key: 'sst-make', parentVisible: true, teacherVisible: true, adEnabled: true, adProbability: 100 }],
  }] });
  const adEnabled = async (openid, organizationId) => {
    const response = await f.action('listTools', {}, openid, organizationId);
    assert.equal(response.http, 200);
    return response.data.categories[0].tools[0].adEnabled;
  };

  assert.equal((await f.action('getSession')).data.role, 'guest');
  assert.equal(await adEnabled(), true);
  const publicBanners = (await f.action('getBannerSettings')).data.banners;
  assert.equal(publicBanners.tools, true);
  assert.equal(publicBanners.profile, true);
  assert.equal(publicBanners.toolDetail, true);
  const { data: { outTradeNo } } = await f.post('create-order', { code: 'fixture-code' });
  f.paid(outTradeNo);
  assert.equal((await f.post('confirm-order', { outTradeNo })).data.lifetimeMember, true);
  assert.equal(await adEnabled(), false);
  assert.deepEqual((await f.action('getBannerSettings')).data.banners,
    Object.fromEntries(Object.keys(publicBanners).map(key => [key, false])));

  const enrollment = createEnrollment({ db, organization, qrCode: async () => ({
    imageBase64: 'dGVzdA==', imageMime: 'image/png',
  }) });
  const { token } = await enrollment.configureCode('parent', { operation: 'view', envVersion: 'trial' });
  const registration = await f.action('enrollmentSubmit', {
    token, type: 'parent', guardianConsent: true,
    student: { name: '测试学生', age: 8, school: '测试学校', grade: '二年级' },
    parent: { guardian: '测试家长', contact1: '13000000100' },
  });
  assert.equal(registration.http, 200, registration.error?.message);
  await enrollment.resolveRequest(registration.data.requestId, { decision: 'new' });
  const { data: session } = await f.action('getSession');
  assert.equal(session.role, 'parent');
  assert.equal(session.organization.id, organization.id);
  assert.equal((await f.post('status')).data.lifetimeMember, true);
  assert.equal(await adEnabled(member, organization.id), false);
  assert.equal(await adEnabled(another), true);
});

test('广告关闭后的会员弹窗读取实时开关，限已登录且可购买的非会员和本地预览', async t => {
  let settings = config;
  const f = await fixture(t, true, async () => settings);
  const check = async (openid) => (await f.post('reward-popup', {}, openid)).data;
  assert.equal((await f.post('reward-popup', {}, null)).http, 401);
  assert.deepEqual(await check(), { show: false });
  settings = { ...config, rewardPopupEnabled: true, rewardPopupDailyLimit: 0 };
  assert.deepEqual(await check(), { show: false });
  settings = { rewardPopupEnabled: true, priceFen: 1590 };
  assert.deepEqual(await check(), { show: false });
  settings = { ...settings, paymentDisabled: true };
  assert.deepEqual(await check(), { show: true, priceFen: 1590, paymentAvailable: false });
  assert.deepEqual(await check(), { show: false });
  assert.equal((await f.post('create-order', { code: 'fixture-code', expectedPriceFen: 1590 })).error.code, 'PAYMENT_UNAVAILABLE');

  settings = { ...config, rewardPopupEnabled: true, rewardPopupDailyLimit: 3 };
  const { data: { outTradeNo } } = await f.post('create-order', { code: 'fixture-code' });
  f.paid(outTradeNo);
  assert.equal((await f.post('confirm-order', { outTradeNo })).data.lifetimeMember, true);
  assert.deepEqual(await check(), { show: false });
  assert.deepEqual(await check(another), { show: true, priceFen: 3990, paymentAvailable: true });
});

test('后台发放的会员权益应用于小程序广告和支付，取消后恢复配置', async t => {
  const settings = { ...config, rewardPopupEnabled: true, rewardPopupDailyLimit: 1 };
  const f = await fixture(t, true, async () => settings);
  const id = 'fixture-manual-membership';
  await f.store.createOrganization({ id, name: '测试机构' });
  const db = f.store.scope(id);
  for (const [collection, key, data] of [
    ['mmw_accounts', member, { role: 'parent', active: true }],
    ['mmw_students', 'fixture-child', { name: '测试学生', active: true }],
    ['mmw_parent_links', 'fixture-link', { parentOpenid: member, studentId: 'fixture-child', active: true }],
    ['mmw_config', 'utility-tools', { enabled: true, adsEnabled: true, banners: { profile: true } }],
  ]) await db.collection(collection).doc(key).set({ data });
  await f.store.updatePlatformToolCatalog({ revision: 0, categories: [{
    id: 'practice', name: '练习工具', parentVisible: true, teacherVisible: true,
    tools: [{ key: 'sst-make', parentVisible: true, teacherVisible: true, adEnabled: true, adProbability: 100 }],
  }] });
  const banner = async () => (await f.action('getBannerSettings', {}, member, id)).data.banners.profile;
  const rewarded = async () => (await f.action('listTools', {}, member, id)).data.categories[0].tools[0].adEnabled;
  assert.equal(await banner(), true);
  assert.equal(await rewarded(), true);

  const grants = f.store.toolMembershipGrants;
  const issued = await grants.create({ organizationId: id, parentId: member }, Date.now());
  assert.equal((await f.post('status')).data.lifetimeMember, true);
  assert.equal((await f.post('status', {}, another)).data.lifetimeMember, false);
  assert.equal(await banner(), false);
  assert.equal(await rewarded(), false);
  assert.deepEqual((await f.post('reward-popup')).data, { show: false });
  assert.deepEqual((await f.post('create-order')).data, { lifetimeMember: true, outTradeNo: '', payment: null });
  assert.equal((await f.store.toolMembershipOrders.report({})).total, 0);

  await grants.revoke(issued.id, Date.now());
  assert.equal((await f.post('status')).data.lifetimeMember, false);
  assert.equal(await banner(), true);
  assert.equal(await rewarded(), true);
  assert.deepEqual((await f.post('reward-popup')).data, { show: true, priceFen: 3990, paymentAvailable: true });
});

test('会员弹窗按微信账号跨连接共用当日配额，在北京时间午夜恢复', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-reward-popup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'orders.sqlite');
  let settings = { ...config, rewardPopupEnabled: true, rewardPopupDailyLimit: 2 };
  const start = () => fixture(t, true, async () => settings, { filename });
  const first = await start();
  const second = await start();
  const beforeMidnight = Date.parse('2026-11-26T23:59:59.999+08:00');
  first.setTime(beforeMidnight);
  second.setTime(beforeMidnight);
  const responses = await Promise.all([first, second, first, second, first, second].map(device => device.post('reward-popup')));
  const offer = { show: true, priceFen: 3990, paymentAvailable: true };
  assert.equal(responses.every(reply => reply.http === 200), true);
  assert.deepEqual(responses.map(reply => reply.data).filter(result => result.show), [offer, offer]);
  assert.deepEqual((await second.post('reward-popup', {}, another)).data, offer);
  await Promise.all([first.close(), second.close()]);

  const reopened = await start();
  reopened.setTime(beforeMidnight);
  assert.deepEqual((await reopened.post('reward-popup')).data, { show: false });
  settings = { ...settings, priceFen: 2990 };
  reopened.setTime(beforeMidnight + 1);
  assert.deepEqual((await reopened.post('reward-popup')).data, { ...offer, priceFen: 2990 });
});

test('checkout and pending reconciliation read saved payment settings without restarting', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-payment-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initial = { ...config, offerId: '', appKey: '' };
  const settings = createToolMembershipSettings(directory, initial);
  const f = await fixture(t, true, settings.read);
  assert.equal((await f.post('status')).data.paymentAvailable, false);
  assert.equal((await f.post('create-order', { code: 'fixture-code' })).error.code, 'PAYMENT_UNAVAILABLE');

  await settings.save({ appId: config.appId, offerId: config.offerId, appKey: config.appKey });
  const { data: readyStatus } = await f.post('status');
  assert.equal(readyStatus.paymentAvailable, true);
  assert.equal(JSON.stringify(readyStatus).includes(config.appKey), false);
  const { data } = await f.post('create-order', { code: 'fixture-code' });
  assert.equal(JSON.parse(data.payment.signData).offerId, config.offerId);
  assert.equal(JSON.parse(data.payment.signData).productId, config.productId);
  assert.equal(data.payment.paySig, createHmac('sha256', config.appKey)
    .update('requestVirtualPayment&' + data.payment.signData).digest('hex'));
  assert.equal(JSON.stringify(data).includes(config.appKey), false);

  const rotatedKey = 'fixture-rotated-signing-key';
  await settings.save({ ...config, appKey: rotatedKey });
  assert.equal((await createToolMembershipSettings(directory, initial).read()).appKey, rotatedKey);
  f.advance();
  await f.toolMembership.reconcilePending();
  assert.deepEqual(f.queriedKeys, [rotatedKey]);
  f.paid(data.outTradeNo);
  assert.equal((await f.post('confirm-order', { outTradeNo: data.outTradeNo })).data.lifetimeMember, true);
  assert.deepEqual(f.queriedKeys, [rotatedKey, rotatedKey]);

  await writeFile(join(directory, 'tool-membership', 'settings.enc'), 'invalid-ciphertext');
  const memberStatus = (await f.post('status')).data;
  assert.equal(memberStatus.lifetimeMember, true);
  assert.equal(memberStatus.paymentAvailable, false);
});

test('configured push credentials enable and rotate live URL verification and encrypted callbacks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-membership-push-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { notifyToken, encodingAesKey, ...withoutPush } = config;
  const settings = createToolMembershipSettings(directory, withoutPush);
  const f = await fixture(t, false, settings.read);
  const challenge = (token) => {
    const { timestamp, nonce } = f.clientTime();
    const query = new URLSearchParams({ timestamp, nonce, echostr: 'wxChallenge', signature: sha1([token, timestamp, nonce]) });
    return fetch(f.origin + path + 'notify?' + query);
  };

  assert.equal((await challenge(notifyToken)).status, 403);
  assert.equal((await f.post('status')).data.paymentAvailable, false);
  const unconfigured = await settings.describe();
  assert.equal(unconfigured.notifyToken, '');
  assert.equal(unconfigured.encodingAesKey, '');
  const initial = await settings.save(config);
  assert.equal(initial.hasNotifyToken, true);
  assert.equal(initial.hasEncodingAesKey, true);
  assert.equal(initial.notifyToken, notifyToken);
  assert.equal(initial.encodingAesKey, encodingAesKey);
  assert.equal(await (await challenge(notifyToken)).text(), 'wxChallenge');
  const status = (await f.post('status')).data;
  assert.equal(status.paymentAvailable, true);
  assert.equal(status.notifyToken, undefined);
  assert.equal(status.encodingAesKey, undefined);
  const { data } = await f.post('create-order', { code: 'fixture-code' });
  assert.equal(JSON.stringify(data).includes(notifyToken), false);
  assert.equal(JSON.stringify(data).includes(encodingAesKey), false);

  const rotated = { ...config, notifyToken: 'FixtureRotatedPush', encodingAesKey: Buffer.alloc(32, 9).toString('base64').slice(0, -1) };
  await settings.save(rotated);
  assert.equal((await challenge(notifyToken)).status, 403);
  assert.equal(await (await challenge(rotated.notifyToken)).text(), 'wxChallenge');

  const { outTradeNo, payment } = data;
  const event = { MsgType: 'event', Event: 'xpay_goods_deliver_notify', OpenId: member, OutTradeNo: outTradeNo, Env: 0,
    GoodsInfo: { ProductId: config.productId, Quantity: 1, Attach: JSON.parse(payment.signData).attach, OrigPrice: 3990, ActualPrice: 3990 } };
  f.paid(outTradeNo);
  assert.equal((await f.notify(event)).http, 403);
  assert.equal((await f.notify(event, { credentials: { ...config, notifyToken: rotated.notifyToken } })).http, 403);
  assert.equal((await f.notify(event, { credentials: rotated })).ErrCode, 0);
  assert.equal((await f.post('status')).data.lifetimeMember, true);
});

test('membership pricing follows saved checkout settings and preserves earlier order snapshots', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-membership-pricing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const settings = createToolMembershipSettings(directory, config);
  const f = await fixture(t, true, settings.read);
  const credentials = { appId: config.appId, offerId: config.offerId };
  const old = await f.post('create-order', { code: 'fixture-code', expectedPriceFen: 3990 });
  assert.equal(old.http, 200);
  const oldOrder = JSON.parse(old.data.payment.signData);
  assert.equal(oldOrder.goodsPrice, 3990);
  assert.equal(oldOrder.productId, config.productId);

  const latest = await settings.save({ ...credentials, productId: 'new-membership-sku', priceFen: 2785 });
  assert.equal(latest.paymentAvailable, true);
  const { data: status } = await f.post('status');
  assert.equal(status.priceFen, 2785);
  assert.equal(status.productId, undefined);
  assert.equal(status.appKey, undefined);
  const stale = await f.post('create-order', { code: 'fixture-code', expectedPriceFen: 3990 });
  assert.equal(stale.http, 409);
  assert.equal(stale.error.code, 'PAYMENT_PRICE_CHANGED');
  const legacy = await f.post('create-order', { code: 'fixture-code' });
  assert.equal(legacy.http, 409);
  assert.equal(legacy.error.code, 'PAYMENT_PRICE_CHANGED');
  assert.equal((await f.post('status')).data.pendingOutTradeNo, old.data.outTradeNo);
  assert.equal((await f.post('create-order', { code: 'fixture-code', expectedPriceFen: '2785' })).error.code, 'INVALID_INPUT');

  const fresh = await f.post('create-order', { code: 'other-code', expectedPriceFen: 2785 }, another);
  assert.equal(fresh.http, 200);
  const freshOrder = JSON.parse(fresh.data.payment.signData);
  assert.equal(freshOrder.goodsPrice, 2785);
  assert.equal(freshOrder.productId, latest.productId);
  assert.equal(fresh.data.payment.paySig, createHmac('sha256', config.appKey)
    .update('requestVirtualPayment&' + fresh.data.payment.signData).digest('hex'));

  f.paid(old.data.outTradeNo);
  const event = { MsgType: 'event', Event: 'xpay_goods_deliver_notify', OpenId: member, OutTradeNo: old.data.outTradeNo, Env: 0,
    GoodsInfo: { ProductId: oldOrder.productId, Quantity: 1, Attach: oldOrder.attach, OrigPrice: 3990, ActualPrice: 3990 } };
  assert.equal((await f.notify(event)).ErrCode, 0);
  assert.equal((await f.post('status')).data.lifetimeMember, true);

  await settings.save({ ...credentials, productId: '' });
  assert.deepEqual((await f.post('status', {}, another)).data, {
    lifetimeMember: false, paymentAvailable: false, priceFen: 2785, pendingOutTradeNo: fresh.data.outTradeNo,
  });
  assert.equal((await f.post('create-order', { code: 'other-code', expectedPriceFen: 2785 }, another)).error.code, 'PAYMENT_UNAVAILABLE');
});

test('checkout signs the exact 3990-fen order and checks authenticated identity, payment and retries', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('create-order', { code: 'other-code' })).http, 403);
  const { data } = await f.post('create-order', { code: 'fixture-code', priceFen: 1, openid: another });
  const { outTradeNo, payment } = data;
  const order = JSON.parse(payment.signData);
  assert.deepEqual(order, {
    offerId: config.offerId, buyQuantity: 1, env: 0, currencyType: 'CNY', productId: config.productId,
    goodsPrice: 3990, outTradeNo, attach: order.attach,
  });
  assert.match(outTradeNo, /^T[A-Za-z0-9]{7,31}$/);
  assert.equal(payment.paySig, createHmac('sha256', config.appKey).update('requestVirtualPayment&' + payment.signData).digest('hex'));
  assert.equal(payment.signature, createHmac('sha256', sessionKey).update(payment.signData).digest('hex'));
  assert.equal((await f.post('status')).data.pendingOutTradeNo, outTradeNo);
  assert.equal((await f.post('confirm-order', { outTradeNo }, another)).http, 404);
  assert.deepEqual((await f.post('confirm-order', { outTradeNo, paid: true })).data, { lifetimeMember: false, status: 'pending' });
  f.suspendWeChat(true);
  assert.equal((await f.post('create-order', { code: 'fixture-code' })).error.code, 'PAYMENT_UPSTREAM');
  f.suspendWeChat(false);
  f.paid(outTradeNo, { paid_fee: 1 });
  assert.equal((await f.post('confirm-order', { outTradeNo })).error.code, 'PAYMENT_ORDER_MISMATCH');
  f.paid(outTradeNo);
  f.suspendAck(true);
  assert.deepEqual((await f.post('confirm-order', { outTradeNo })).data, { lifetimeMember: true, status: 'delivered' });
  assert.equal((await f.post('status', {}, another)).data.lifetimeMember, false);
  assert.deepEqual((await f.post('create-order', { code: 'fixture-code' })).data, { lifetimeMember: true, outTradeNo: '', payment: null });
  assert.deepEqual(f.errors, ['PAYMENT_DELIVERY_ACK_PENDING']);
  f.suspendAck(false);
  f.advance();
  await f.toolMembership.reconcilePending();
  assert.deepEqual(f.acknowledged, ['微信订单-' + outTradeNo]);
});

test('微信查单返回 JSON 透传字段时，关闭的订单可以重新下单，付款仍校验 attach', async t => {
  const f = await fixture(t);
  const { data: first } = await f.post('create-order', { code: 'fixture-code' });
  const { attach } = JSON.parse(first.payment.signData);
  f.paid(first.outTradeNo, { status: 6, paid_fee: undefined, left_fee: undefined, biz_meta: JSON.stringify({ attach }) });

  const retry = await f.post('create-order', { code: 'fixture-code' });
  assert.equal(retry.http, 200);
  assert.notEqual(retry.data.outTradeNo, first.outTradeNo);
  assert.equal((await f.store.toolMembershipOrders.read(first.outTradeNo)).state, 'closed');
  assert.equal(await f.store.hasToolMembership(member), false);
  assert.deepEqual(f.acknowledged, []);

  const { outTradeNo, payment } = retry.data;
  f.paid(outTradeNo, { biz_meta: JSON.stringify({ attach }) });
  assert.equal((await f.post('confirm-order', { outTradeNo })).error.code, 'PAYMENT_ORDER_MISMATCH');
  assert.equal(await f.store.hasToolMembership(member), false);
  f.paid(outTradeNo, { biz_meta: JSON.stringify({ attach: JSON.parse(payment.signData).attach }) });
  assert.deepEqual((await f.post('confirm-order', { outTradeNo })).data, { lifetimeMember: true, status: 'delivered' });
  assert.deepEqual(f.acknowledged, ['微信订单-' + outTradeNo]);
});

test('微信查不到未支付的旧单时允许重试，迟到的付款仍按原单确认', async t => {
  const f = await fixture(t);
  const { data: first } = await f.post('create-order', { code: 'fixture-code' });
  f.missing(first.outTradeNo);
  assert.deepEqual((await f.post('confirm-order', { outTradeNo: first.outTradeNo })).data, {
    lifetimeMember: false, status: 'pending',
  });

  const retry = await f.post('create-order', { code: 'fixture-code' });
  assert.equal(retry.http, 200);
  assert.notEqual(retry.data.outTradeNo, first.outTradeNo);
  assert.equal((await f.store.toolMembershipOrders.read(first.outTradeNo)).state, 'pending');
  assert.equal(await f.store.hasToolMembership(member), false);
  assert.deepEqual(f.acknowledged, []);

  const { productId, attach } = JSON.parse(first.payment.signData);
  const event = { MsgType: 'event', Event: 'xpay_goods_deliver_notify', OpenId: member, OutTradeNo: first.outTradeNo, Env: 0,
    GoodsInfo: { ProductId: productId, Quantity: 1, Attach: attach, OrigPrice: 3990, ActualPrice: 3990 } };
  assert.equal((await f.notify(event)).ErrCode, 1);
  f.paid(first.outTradeNo);
  assert.equal((await f.notify(event)).ErrCode, 0);
  assert.equal(await f.store.hasToolMembership(member), true);
});

test('encrypted WeChat push validates message and app, applies one grant and preserves refunds against late delivery', async t => {
  const f = await fixture(t);
  const { data } = await f.post('create-order', { code: 'fixture-code' });
  const { outTradeNo, payment } = data;
  const { timestamp, nonce } = f.clientTime();
  const query = new URLSearchParams({ timestamp, nonce, echostr: 'wxChallenge', signature: sha1([config.notifyToken, timestamp, nonce]) });
  const response = await fetch(f.origin + path + 'notify?' + query);
  assert.equal(await response.text(), 'wxChallenge');
  const event = { MsgType: 'event', Event: 'xpay_goods_deliver_notify', OpenId: member, OutTradeNo: outTradeNo, Env: 0,
    GoodsInfo: { ProductId: config.productId, Quantity: 1, Attach: JSON.parse(payment.signData).attach, OrigPrice: 3990, ActualPrice: 3990 } };
  f.paid(outTradeNo);
  assert.equal((await f.notify(event, { invalid: true })).http, 403);
  assert.equal((await f.notify(event, { appId: 'wxabcdef1234567890' })).http, 403);
  assert.equal((await f.notify({ ...event, OpenId: another })).ErrCode, 1);
  assert.equal((await f.post('status')).data.lifetimeMember, false);
  const retries = await Promise.all([f.notify(event), f.notify(event)]);
  assert.deepEqual(retries.map(result => result.ErrCode), [0, 0]);
  assert.deepEqual(f.acknowledged, []);
  assert.equal((await f.post('status')).data.lifetimeMember, true);
  f.paid(outTradeNo, { status: 5, left_fee: 0 });
  assert.equal((await f.notify({ ...event, Event: 'xpay_refund_notify', RetCode: 0 })).ErrCode, 0);
  f.paid(outTradeNo);
  assert.equal((await f.notify(event)).ErrCode, 0);
  assert.deepEqual((await f.post('confirm-order', { outTradeNo })).data, { lifetimeMember: false, status: 'refunded' });
});

test('已开通订单可定时补查漏收退款并手动同步累计退款金额', async t => {
  const f = await fixture(t, true, undefined, { withAdmin: true });
  const { data: { outTradeNo } } = await f.post('create-order', { code: 'fixture-code' });
  f.paid(outTradeNo);
  assert.equal((await f.post('confirm-order', { outTradeNo })).data.lifetimeMember, true);
  f.paid(outTradeNo, { status: 8, left_fee: 2990 });
  const initialQueries = f.queriedKeys.length;
  f.advance();
  await f.toolMembership.reconcilePending();
  assert.equal(f.queriedKeys.length, initialQueries);
  f.setTime(Date.UTC(2026, 10, 27));
  await f.toolMembership.reconcilePending();
  assert.equal((await f.post('status')).data.lifetimeMember, false);
  assert.equal((await f.store.toolMembershipOrders.report({ keyword: outTradeNo })).summary.netFen, 2990);
  f.paid(outTradeNo, { status: 5, left_fee: 0 });
  const adminApi = (path, headers, body) => fetch(f.origin + '/admin-api' + path, { method: 'POST', headers, body });
  const syncPath = `/tool-membership/orders/${outTradeNo}/sync`;
  assert.equal((await adminApi(syncPath)).status, 401);
  const login = await adminApi('/session', { 'content-type': 'application/json' }, JSON.stringify(f.adminLogin));
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const sync = await adminApi(syncPath, { cookie });
  assert.deepEqual(await sync.json(), { ok: true, data: { status: 'refunded' } });
  const { items, summary } = await f.store.toolMembershipOrders.report({ keyword: outTradeNo });
  assert.equal(items[0].refundedFen, 3990);
  assert.equal(summary.netFen, 0);
  assert.equal(f.acknowledged.length, 1);
  f.setTime(Date.UTC(2026, 10, 28));
  await f.toolMembership.reconcilePending();
  assert.equal(f.queriedKeys.length, initialQueries + 2);
});

test('查单保存实际付款时间及累计部分退款，旧退款消息不会减少已核对金额', async t => {
  const f = await fixture(t);
  const { data: { outTradeNo } } = await f.post('create-order', { code: 'fixture-code' });
  const paidTime = Number(f.clientTime().timestamp) + 1;
  const report = () => f.store.toolMembershipOrders.report({ keyword: outTradeNo });
  const refund = { MsgType: 'event', Event: 'xpay_refund_notify', OpenId: member, MchOrderId: outTradeNo, RetCode: 0 };

  f.paid(outTradeNo, { paid_time: paidTime });
  assert.equal((await f.post('confirm-order', { outTradeNo })).data.lifetimeMember, true);
  const original = (await report()).items[0];
  assert.equal(original.paidAt, paidTime * 1000);
  assert.equal(original.paidFen, 3990);
  assert.equal(original.refundedFen, 0);

  f.paid(outTradeNo, { status: 8, left_fee: 2990 });
  assert.equal((await f.notify(refund)).ErrCode, 0);
  assert.equal((await report()).summary.refundFen, 1000);
  assert.equal((await f.post('status')).data.lifetimeMember, false);
  f.paid(outTradeNo, { status: 8, left_fee: 1490, paid_time: paidTime + 60 });
  assert.equal((await f.notify(refund)).ErrCode, 0);
  f.paid(outTradeNo, { status: 8, left_fee: 2990 });
  assert.equal((await f.notify(refund)).ErrCode, 0);
  f.suspendWeChat(true);
  assert.equal((await f.post('confirm-order', { outTradeNo })).data.lifetimeMember, false);

  const updated = await report();
  assert.equal(updated.summary.netFen, 1490);
  assert.equal(updated.summary.activeMemberCount, 0);
  assert.deepEqual(updated.items[0], { ...original, state: 'refunded', refundedFen: 2500 });
  assert.equal(f.acknowledged.length, 1);
});

test('会员订单金额迁移保留旧订单，金额未知的退款暂停计算净实收', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-membership-report-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'legacy.sqlite');
  const legacy = new DatabaseSync(filename);
  legacy.exec(`CREATE TABLE tool_membership_orders (
    id TEXT PRIMARY KEY NOT NULL, openid TEXT NOT NULL, product_id TEXT NOT NULL,
    price_fen INTEGER NOT NULL, attach TEXT NOT NULL, state TEXT NOT NULL, wx_order_id TEXT UNIQUE,
    created_at INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT INTO tool_membership_orders (id, openid, product_id, price_fen, attach, state, wx_order_id, created_at)
    VALUES ('Tlegacy01', 'buyer paid', 'old-product', 1190, 'fixture-proof', 'delivered', 'fixture-paid', 1),
           ('Tlegacy02', 'buyer refunded', 'old-product', 1980, 'fixture-proof', 'refunded', 'fixture-refund', 2);`);
  legacy.close();
  const store = openStore({ filename });
  t.after(() => store.close());
  const report = await store.toolMembershipOrders.report({});
  assert.deepEqual(report.items.map(({ paidFen, paidAt, refundedFen }) => ({ paidFen, paidAt, refundedFen })), [
    { paidFen: null, paidAt: null, refundedFen: null },
    { paidFen: 1190, paidAt: null, refundedFen: 0 },
  ]);
  assert.deepEqual(report.summary, { orderCount: 2, paidOrderCount: 2, refundedOrderCount: 1, pendingOrderCount: 0,
    activeMemberCount: 1, grossFen: 1190, refundFen: 0, netFen: null, unknownRefundCount: 1 });
});

test('server uses signed WeChat query and sends delivery acknowledgements only by trusted platform order ID', async () => {
  let queryReply = { errcode: 0, order: { status: 0 } };
  const wechat = createWeChat({ ...config, appSecret: 'test-secret', fetchImpl: async (url, options) => {
    if (url.pathname === '/cgi-bin/stable_token') return Response.json({ access_token: 'test-access-token', expires_in: 7200 });
    const body = JSON.parse(options.body);
    assert.equal(url.searchParams.get('access_token'), 'test-access-token');
    assert.equal(options.headers['content-length'], String(Buffer.byteLength(options.body, 'utf8')));
    if (url.pathname === '/xpay/query_order') {
      assert.deepEqual(body, { openid: member, env: 0, order_id: 'test-order' });
      assert.equal(url.searchParams.get('pay_sig'), createHmac('sha256', config.appKey)
        .update(url.pathname + '&' + options.body).digest('hex'));
      return Response.json(queryReply);
    }
    assert.equal(url.pathname, '/xpay/notify_provide_goods');
    assert.deepEqual(body, { wx_order_id: '微信单号', env: 0 });
    assert.equal(url.searchParams.has('pay_sig'), false);
    return new Response('');
  } });
  const query = () => wechat.queryVirtualPayment({ openid: member, id: 'test-order' }, config.appKey);
  assert.deepEqual(await query(), queryReply);
  for (const errmsg of ['数据不存在', '数据不存在 rid: 6928aaaa-a1b2c3d4-ffff0000']) {
    queryReply = { errcode: 268490002, errmsg };
    assert.deepEqual(await query(), { orderMissing: true });
  }
  for (const reply of [
    { errcode: 268490002, errmsg: 'order_id格式错误' },
    { errcode: 268490002 },
    { errcode: 268490003, errmsg: '数据不存在' },
  ]) {
    queryReply = reply;
    await assert.rejects(query, { code: 'PAYMENT_UPSTREAM' });
  }
  assert.deepEqual(await wechat.confirmVirtualDelivery('微信单号'), {});
});

test('lifetime membership overrides both fixed and pending rewarded ad gates without using quota or skipping permits', async () => {
  for (const kind of ['photoSolvingAd', 'handwritingEraseAd']) {
    const imageOperation = kind === 'photoSolvingAd' ? 'solve' : 'erase';
    let permit = { state: 'ad_required', categoryId: 'category', organizationId: 'organization', rewardUses: 5 };
    const records = {
      read: async () => ({ freeUsed: 1, rewardUses: 0 }),
      write: async () => assert.fail('member must not be charged a quota'),
      readSubmission: async () => permit,
      writeSubmission: async (_id, _submission, data) => { permit = { ...permit, ...data }; },
    };
    const request = { actor: { openid: member, role: 'parent' }, lifetimeMember: true, organizationId: 'organization', categoryId: 'category',
      submissionId: 'test-submission-00001', time: 1000,
      tool: { adEnabled: true, adProbability: 100, [kind]: { freeUses: 1, rewardUses: 5 } } };
    assert.equal(await photoSolvingAllowance(records, { ...request, operation: imageOperation }), undefined);
    assert.equal((await photoSolvingAllowance(records, { ...request, operation: 'prepare' })).exempt, true);
    permit = null;
    await assert.rejects(photoSolvingAllowance(records, { ...request, operation: imageOperation }),
      { code: kind === 'photoSolvingAd' ? 'PHOTO_SOLVING_PERMIT_REQUIRED' : 'HANDWRITING_ERASE_PERMIT_REQUIRED' });
  }
});
