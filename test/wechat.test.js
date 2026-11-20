'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createWeChat } = require('../src/wechat');

const appId = 'wxtest-app';
const appSecret = 'test-secret';
const png = Buffer.from('89504e470d0a1a0a00000001', 'hex');

test('login exchanges the WeChat code and returns only the upstream OpenID', async () => {
  const wechat = createWeChat({ appId, appSecret, fetchImpl: async (url, options) => {
    assert.equal(url.origin, 'https://api.weixin.qq.com');
    assert.equal(url.pathname, '/sns/jscode2session');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      appid: appId,
      secret: appSecret,
      js_code: 'code-for-test',
      grant_type: 'authorization_code',
    });
    assert.equal(options.redirect, 'error');
    return Response.json({ openid: 'trusted-openid', session_key: 'test-only-key' });
  } });
  assert.equal(await wechat.exchangeCode('code-for-test'), 'trusted-openid');
});

test('QR requests share the cached WeChat access token and send the intended Mini Program version', async () => {
  const versions = [];
  let tokenCalls = 0;
  const wechat = createWeChat({ appId, appSecret, fetchImpl: async (url, options) => {
    const payload = JSON.parse(options.body);
    if (url.pathname === '/cgi-bin/stable_token') {
      tokenCalls += 1;
      assert.equal(options.method, 'POST');
      assert.deepEqual(payload, { appid: appId, secret: appSecret, grant_type: 'client_credential', force_refresh: false });
      return Response.json({ access_token: 'cached-token', expires_in: 7200 });
    }
    assert.equal(url.pathname, '/wxa/getwxacodeunlimit');
    assert.equal(url.searchParams.get('access_token'), 'cached-token');
    assert.equal(payload.page, 'pages/index/index');
    assert.equal(payload.check_path, payload.env_version === 'release');
    versions.push(payload.env_version);
    return new Response(png);
  } });
  const results = await Promise.all(['develop', 'trial', 'release'].map((version) => wechat.qrCode('valid-test-scene', version)));
  assert.equal(tokenCalls, 1);
  assert.deepEqual(versions.sort(), ['develop', 'release', 'trial']);
  assert.deepEqual(results[0], { imageBase64: png.toString('base64'), imageMime: 'image/png' });
});

test('an expired token is renewed once and the platform certification error is preserved', async () => {
  const renewals = [];
  const wechat = createWeChat({ appId, appSecret, fetchImpl: async (url, options) => {
    if (url.pathname === '/cgi-bin/stable_token') {
      const force = JSON.parse(options.body).force_refresh;
      renewals.push(force);
      return Response.json({ access_token: force ? 'new-token' : 'old-token', expires_in: 7200 });
    }
    const expired = url.searchParams.get('access_token') === 'old-token';
    return Response.json({ errcode: expired ? 42001 : 85412, errmsg: 'upstream detail' });
  } });
  await assert.rejects(wechat.qrCode('valid-test-scene'), { code: 'QR_AUTH_REQUIRED' });
  assert.deepEqual(renewals, [false, true]);
});

test('login errors use application messages without echoing WeChat request details', async () => {
  const expired = createWeChat({ appId, appSecret, fetchImpl: async () => Response.json({ errcode: 40163 }) });
  await assert.rejects(expired.exchangeCode('expired-login-code'), { code: 'WECHAT_LOGIN' });
  const offline = createWeChat({ appId, appSecret, fetchImpl: async () => { throw new Error(appSecret); } });
  await assert.rejects(offline.exchangeCode('protected-login-code'), (error) => {
    assert.equal(error.code, 'WECHAT_UNAVAILABLE');
    assert.equal(error.message.includes(appSecret), false);
    return true;
  });
});
