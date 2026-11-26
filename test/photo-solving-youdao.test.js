'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { cutYoudao, recognizeYoudao } = require('../src/photo-solving-youdao');

const credentials = { appKey: 'fake-app-key', appSecret: 'fake-app-secret' };
const salt = '01234567-89ab-4cde-8fab-0123456789ab';
const image = { base64: '+/9j/gAAsuEFGHL0G9a2AA==', width: 1000, height: 2000 };
const fixedTime = () => Date.UTC(2026, 0, 1, 0, 0, 0, 999);
const upstream = (response) => ({ fetchImpl: async () => response });

test('有道切题用 UTC 秒与 UUID 进行 v3 签名，覆盖 q 等于和大于 20 字符', async () => {
  const vectors = [
    ['+/9j/gAAsuEFGHL0AA==', '9d37fb949b7d3a19038239b3f586b09afca4834ed2d24c47622e0e4f11be2c69'],
    [image.base64, '974489958ab69102d2306d6730aa9daa279f09424d110e38e0b4f2371fc7203c'],
  ];
  for (const [base64, sign] of vectors) {
    const result = await cutYoudao({ ...image, base64 }, credentials, {
      now: fixedTime, randomUUID: () => salt,
      async fetchImpl(url, options) {
        assert.equal(url, 'https://openapi.youdao.com/cut_question');
        assert.equal(options.method, 'POST');
        assert.equal(options.headers['content-type'], 'application/x-www-form-urlencoded; charset=utf-8');
        assert.equal(options.redirect, 'error');
        assert.equal(options.signal.aborted, false);
        assert.match(options.body.toString(), /^q=%2B%2F/);
        assert.deepEqual(Object.fromEntries(options.body), {
          q: base64, imageType: '1', appKey: credentials.appKey, salt,
          docType: 'json', signType: 'v3', curtime: '1767225600', sign,
        });
        assert(!options.body.toString().includes(credentials.appSecret));
        return Response.json({ errorCode: '0', Result: { regions: [] } });
      },
    });
    assert.deepEqual(result, { boxes: [] });
  }
});

test('有道切题按原图归一化双栏四点坐标，过滤空段和无效坐标，保留返回顺序', async () => {
  const regions = [
    { boundingBox: ' 620,400,900,410,880,800,600,790 ', ocr: '不透传 OCR' },
    { boundingBox: '-20,100,300,100,300,2200,-20,2200' },
    { boundingBox: ',100,300,100,300,400,0,400' },
    { boundingBox: '0x1,100,300,100,300,400,0,400' },
    { boundingBox: '0,100,300,100,300,400,0,Infinity' },
    { boundingBox: '0,100,300,100,300,400,0' },
    { boundingBox: '0,100,300,100,300,400,0,400,100' },
    { boundingBox: '300,100,300,100,300,400,300,400' },
    { boundingBox: '2000,100,2400,100,2400,400,2000,400' },
    { boundingBox: [0, 100, 300, 100, 300, 400, 0, 400] },
    null,
  ];
  const expected = { boxes: [
    { x: 0.6, y: 0.2, width: 0.3, height: 0.2 },
    { x: 0, y: 0.05, width: 0.3, height: 0.95 },
  ] };
  assert.deepEqual(await cutYoudao(image, credentials, upstream(Response.json({ errorCode: '0', Result: { regions } }))), expected);
  assert.deepEqual(await cutYoudao(image, credentials, upstream(Response.json({ errorCode: 0, Result: JSON.stringify({ regions }) }))), expected);
});

test('有道切题区分服务未绑定、无匹配、应用配置错误和图片问题', async () => {
  const cut = (errorCode, status = 200) => cutYoudao(image, credentials,
    upstream(Response.json({ errorCode, msg: 'sensitive upstream payload' }, { status })));
  await assert.rejects(cut('110', 403), { code: 'PHOTO_SOLVING_CUT_DISABLED', message: /暂未开通.*手动框选/ });
  assert.deepEqual(await cut(12006), { boxes: [] });
  for (const code of ['108', '202']) {
    await assert.rejects(cut(code), { code: 'PHOTO_SOLVING_UPSTREAM', message: /应用配置有误.*手动框选/ });
  }
  await assert.rejects(cut('12001'), { code: 'PHOTO_SOLVING_UPSTREAM', message: /无法读取这张照片/ });
  await assert.rejects(cut('411'), { code: 'PHOTO_SOLVING_UPSTREAM', message: /请求较多/ });
  await assert.rejects(cut('unknown'), { code: 'PHOTO_SOLVING_UPSTREAM', message: /^自动切题服务暂时不可用，可手动框选题目。$/ });
});

test('有道切题将 HTTP、响应格式和网络异常降级为安全消息', async () => {
  const invalidResponses = [
    new Response('<h1>internal provider error</h1>', { status: 502 }),
    new Response('x'.repeat(1024 * 1024 + 1)),
    Response.json({ errorCode: '0', Result: { regions: '' } }),
    Response.json({ errorCode: '0', Result: {} }),
    Response.json({ errorCode: '0', Result: { regions: [] } }, { status: 500 }),
    Response.json({ Result: { regions: [] } }),
  ];
  for (const response of invalidResponses) {
    await assert.rejects(cutYoudao(image, credentials, upstream(response)), { code: 'PHOTO_SOLVING_UPSTREAM' });
  }
  await assert.rejects(cutYoudao(image, credentials, upstream(new Response('upstream limit', { status: 429 }))), {
    code: 'PHOTO_SOLVING_UPSTREAM', message: /请求较多/,
  });
  await assert.rejects(cutYoudao(image, credentials, {
    fetchImpl: async () => { throw Object.assign(new Error('sensitive transport details'), { code: 'PHOTO_SOLVING_UPSTREAM' }); },
  }), { code: 'PHOTO_SOLVING_UPSTREAM', message: /^自动切题服务暂时不可用，可手动框选题目。$/ });
});

test('有道切题超时中止请求，缺配置或输入不合格时不向外发送', async () => {
  await assert.rejects(cutYoudao(image, credentials, {
    timeoutMs: 5,
    async fetchImpl(_url, { signal }) {
      await delay(50, undefined, { signal });
      assert.fail('timeout should have aborted the request');
    },
  }), { code: 'PHOTO_SOLVING_TIMEOUT' });

  let requests = 0;
  const options = { fetchImpl: async () => { requests++; } };
  await assert.rejects(cutYoudao(image, { appKey: credentials.appKey }, options), { code: 'PHOTO_SOLVING_CUT_DISABLED' });
  await assert.rejects(cutYoudao({ ...image, width: 0 }, credentials, options), { code: 'INVALID_UPLOAD' });
  await assert.rejects(cutYoudao({ ...image, base64: 'A'.repeat(10_000_000) }, credentials, options), { code: 'IMAGE_TOO_LARGE' });
  assert.equal(requests, 0);
});

test('有道公式识别用 img 进行 v3 签名，保留行和分段顺序并输出 PNG 公式', async () => {
  const result = await recognizeYoudao(image, credentials, {
    now: fixedTime, randomUUID: () => salt,
    async fetchImpl(url, options) {
      assert.equal(url, 'https://openapi.youdao.com/ocr_formula');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['content-type'], 'application/x-www-form-urlencoded; charset=utf-8');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(Object.fromEntries(options.body), {
        img: image.base64, imageType: '1', appKey: credentials.appKey, salt,
        docType: 'json', signType: 'v3', curtime: '1767225600',
        sign: '974489958ab69102d2306d6730aa9daa279f09424d110e38e0b4f2371fc7203c',
      });
      return Response.json({ errorCode: '0', Result: JSON.stringify({ regions: [
        { lines: [[{ type: 'text', text: '计算 ' }, { type: 'formula', text: '\\sqrt{3}' }]] },
        { lines: [{ type: 'text', text: '写出解题过程。' }] },
      ] }) });
    },
  });
  assert.equal(result.lines.length, 2);
  assert.equal(result.lines[0].length, 2);
  assert.deepEqual(result.lines[0][0], { text: '计算 ' });
  assert.deepEqual(result.lines[1], [{ text: '写出解题过程。' }]);
  const { imageBase64, width, height } = result.lines[0][1];
  assert.match(imageBase64, /^data:image\/png;base64,iVBORw0KGgo/);
  assert.ok(Number.isInteger(width) && width > 0);
  assert.ok(Number.isInteger(height) && height > 0);
});

test('有道题目识别限制尺寸和返回项，任一分段或公式失败时该题整体失败', async () => {
  const syntheticText = { type: 'text', text: '已识别题目。' };
  const recognize = (regions) => recognizeYoudao(image, credentials,
    upstream(Response.json({ errorCode: 0, Result: { regions } })));
  for (const regions of [
    [], [{ lines: [[]] }], [{ lines: [[syntheticText, { type: 'unknown', text: 'x' }]] }],
    [{ lines: [[syntheticText, { type: 'formula', text: '\\undefinedFormulaMacro' }]] }],
    [{ lines: Array(65).fill([syntheticText]) }],
    [{ lines: [Array(25).fill({ type: 'formula', text: 'x' })] }],
  ]) {
    await assert.rejects(recognize(regions), { code: 'HANDWRITING_RECOGNIZE_UPSTREAM' });
  }
  const afterLimit = { fetchImpl: async () => assert.fail('有道请求应在校验时被阻止。') };
  await assert.rejects(recognizeYoudao({ ...image, height: 2048 }, credentials, afterLimit), { code: 'IMAGE_TOO_LARGE' });
  await assert.rejects(recognizeYoudao({ ...image, base64: 'A'.repeat(2_000_004) }, credentials, afterLimit), { code: 'IMAGE_TOO_LARGE' });
  await assert.rejects(recognizeYoudao(image, {}, afterLimit), { code: 'HANDWRITING_RECOGNIZE_UNAVAILABLE' });
  await assert.rejects(recognizeYoudao(image, credentials, upstream(new Response(null, { status: 429 }))),
    { code: 'HANDWRITING_RECOGNIZE_RATE_LIMITED' });
});
