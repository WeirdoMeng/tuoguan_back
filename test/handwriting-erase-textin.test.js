'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { eraseWritingTextin } = require('../src/handwriting-erase-textin');

const account = { appKey: 'fixture-app-id', appSecret: 'fixture-secret-code' };
const encodedPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aowQAAAAASUVORK5CYII=';
const png = Buffer.from(encodedPng, 'base64');
const invalidUpstream = { code: 'HANDWRITING_ERASE_UPSTREAM', message: /^合合暂时无法擦除手写内容，请稍后重试。$/ };

function eraseWithReply(response) {
  return eraseWritingTextin(png, account, { fetchImpl: async () => response });
}

test('合合擦除向固定地址 POST 图片原始字节和凭据，禁止重定向', async () => {
  let requests = 0;
  const result = await eraseWritingTextin(png, account, {
    async fetchImpl(url, options) {
      requests += 1;
      assert.equal(url, 'https://api.textin.com/ai/service/v1/handwritten_erase');
      assert.equal(options.method, 'POST');
      assert.deepEqual(options.headers, {
        'content-type': 'application/octet-stream',
        'x-ti-app-id': account.appKey,
        'x-ti-secret-code': account.appSecret,
      });
      assert.equal(options.body, png);
      assert.equal(options.redirect, 'error');
      assert.equal(options.signal.aborted, false);
      return Response.json({ code: 200, result: { image: encodedPng, detail: 'fixture-internal-detail' } });
    },
  });
  assert.equal(result, encodedPng);
  assert.equal(requests, 1);
});

test('合合擦除区分凭据、IP 白名单、额度、服务开通和图片格式错误', async () => {
  const unavailable = {
    40101: /凭据未配置/,
    40102: /凭据校验失败/,
    40103: /未加入合合 IP 白名单/,
    40003: /额度不足/,
    40007: /服务暂不可用/,
    40008: /尚未开通手写擦除/,
  };
  for (const [code, message] of Object.entries(unavailable)) {
    await assert.rejects(
      eraseWithReply(Response.json({ code, message: 'fixture-private-provider-detail' })),
      { code: 'HANDWRITING_ERASE_UNAVAILABLE', message },
    );
  }
  for (const code of [40301, 40302, 40303, 40304, 40305]) {
    await assert.rejects(
      eraseWithReply(Response.json({ code, message: 'fixture-private-provider-detail' })),
      { code: 'INVALID_UPLOAD', message: /无法读取这张试卷/ },
    );
  }
  await assert.rejects(eraseWithReply(new Response('fixture-private-auth-detail', { status: 401 })), {
    code: 'HANDWRITING_ERASE_UNAVAILABLE', message: /凭据校验失败/,
  });
  await assert.rejects(eraseWithReply(Response.json({ code: 'unknown' }, { status: 403 })), {
    code: 'HANDWRITING_ERASE_UNAVAILABLE', message: /凭据校验失败/,
  });
});

test('合合擦除识别 HTTP 和业务限流', async () => {
  for (const response of [new Response('fixture-limit', { status: 429 }), Response.json({ code: 40306 })]) {
    await assert.rejects(eraseWithReply(response), { code: 'HANDWRITING_ERASE_RATE_LIMITED', message: /擦除请求较多/ });
  }
});

test('合合擦除拒绝无清图或异常回包，错误和日志不泄露图片、凭据及上游正文', async (t) => {
  const logs = ['log', 'error', 'warn', 'debug', 'info'].map(method => t.mock.method(console, method, () => {}));
  for (const response of [
    Response.json({ code: 200, result: {} }),
    Response.json({ code: '200', result: { image: '   ' } }),
    Response.json({ code: 200, result: { image: 123 } }),
    Response.json({ code: 'unknown', result: { image: encodedPng } }),
    Response.json({ code: 200, result: { image: encodedPng } }, { status: 502 }),
    new Response('fixture-private-provider-detail'),
    new Response(null, { status: 204 }),
  ]) {
    await assert.rejects(eraseWithReply(response), invalidUpstream);
  }
  await assert.rejects(eraseWritingTextin(png, account, {
    async fetchImpl() { throw new Error(account.appSecret + encodedPng + 'fixture-private-transport-error'); },
  }), invalidUpstream);
  assert.ok(logs.every(log => log.mock.callCount() === 0));
});

test('合合擦除超时中止请求并返回本地消息', async () => {
  await assert.rejects(eraseWritingTextin(png, account, {
    timeoutMs: 5,
    async fetchImpl(_url, options) {
      await delay(70, undefined, { signal: options.signal });
      assert.fail('合合擦除请求在超时时未被中止。');
    },
  }), { code: 'HANDWRITING_ERASE_TIMEOUT', message: /^擦除超时，请重试。$/ });
});
