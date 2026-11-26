'use strict';

const { createHash, randomUUID: defaultUUID } = require('node:crypto');
const { renderAnswerFormulas } = require('./photo-solving-formulas');
const { BusinessError, fail } = require('./validation');

const cutEndpoint = 'https://openapi.youdao.com/cut_question';
const recognitionEndpoint = 'https://openapi.youdao.com/ocr_formula';
const maxEncodedImageLength = 10_000_000;
const maxResponseBytes = 1024 * 1024;
const maxRecognitionEncodedImageLength = 2_000_000;
const maxRecognitionImageSide = 2047;
const maxRecognitionLines = 64;
const maxRecognitionSegments = 128;
const maxRecognitionFormulas = 24;
const maxRecognitionBytes = 512 * 1024;
const upstreamMessage = '自动切题服务暂时不可用，可手动框选题目。';
const frequencyMessage = '自动切题请求较多，可稍后重试或手动框选题目。';
const recognitionError = 'HANDWRITING_RECOGNIZE_UPSTREAM';
const recognitionMessage = '题目识别失败，将保留原题图片。';
const configurationErrors = new Set(['108', '111', '202', '203', '205', '206', '207']);
const frequencyErrors = new Set(['411', '412', '1411', '5411', '10411']);
const imageErrors = new Set(['12001', '12002', '12004', '12005']);
const decimal = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;

function signedForm(base64, { appKey, appSecret }, salt, timestamp, imageField = 'q') {
  const curtime = String(Math.floor(timestamp / 1000));
  const input = base64.length > 20 ? base64.slice(0, 10) + base64.length + base64.slice(-10) : base64;
  const sign = createHash('sha256').update(appKey + input + salt + curtime + appSecret, 'utf8').digest('hex');
  return new URLSearchParams({ [imageField]: base64, appKey, salt, signType: 'v3', curtime, sign, imageType: '1', docType: 'json' });
}

async function responseJson(response, limit, errorCode, message) {
  if (!response.body) fail(errorCode, message);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) fail(errorCode, message);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

function questionBoxes(regions, width, height) {
  if (!Array.isArray(regions)) fail('PHOTO_SOLVING_UPSTREAM', upstreamMessage);
  return regions.flatMap(region => {
    if (typeof region?.boundingBox !== 'string') return [];
    const parts = region.boundingBox.split(',').map(value => value.trim());
    if (parts.length !== 8 || parts.some(value => !decimal.test(value))) return [];
    const coordinates = parts.map(Number);
    if (!coordinates.every(Number.isFinite)) return [];
    const x = [coordinates[0], coordinates[2], coordinates[4], coordinates[6]];
    const y = [coordinates[1], coordinates[3], coordinates[5], coordinates[7]];
    const left = Math.max(0, Math.min(...x));
    const right = Math.min(width, Math.max(...x));
    const top = Math.max(0, Math.min(...y));
    const bottom = Math.min(height, Math.max(...y));
    return right > left && bottom > top ? [{ x: left / width, y: top / height,
      width: (right - left) / width, height: (bottom - top) / height }] : [];
  });
}

async function cutYoudao({ base64, width, height }, { appKey, appSecret }, {
  fetchImpl = fetch, now = Date.now, randomUUID = defaultUUID, timeoutMs = 25_000,
} = {}) {
  if (!appKey || !appSecret) fail('PHOTO_SOLVING_CUT_DISABLED', '自动切题暂未配置，可手动框选题目。');
  if (typeof base64 !== 'string' || !base64 || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    fail('INVALID_UPLOAD', '请选择有效的题目照片。');
  }
  if (base64.length >= maxEncodedImageLength) fail('IMAGE_TOO_LARGE', '题目图片过大，请缩小后重试。');

  const body = signedForm(base64, { appKey, appSecret }, randomUUID(), now());
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(cutEndpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body, signal, redirect: 'error',
    });
    if (response.status === 429) {
      await response.body?.cancel();
      fail('PHOTO_SOLVING_UPSTREAM', frequencyMessage);
    }
    const payload = await responseJson(response, maxResponseBytes, 'PHOTO_SOLVING_UPSTREAM', upstreamMessage);
    const code = String(payload?.errorCode ?? '');
    if (code === '110') fail('PHOTO_SOLVING_CUT_DISABLED', '自动切题暂未开通，可手动框选题目。');
    if (configurationErrors.has(code)) fail('PHOTO_SOLVING_UPSTREAM', '自动切题应用配置有误，可手动框选题目。');
    if (frequencyErrors.has(code)) fail('PHOTO_SOLVING_UPSTREAM', frequencyMessage);
    if (imageErrors.has(code)) fail('PHOTO_SOLVING_UPSTREAM', '切题服务无法读取这张照片，可手动框选题目。');
    if (!response.ok) fail('PHOTO_SOLVING_UPSTREAM', upstreamMessage);
    if (code === '12006') return { boxes: [] };
    if (code !== '0') fail('PHOTO_SOLVING_UPSTREAM', upstreamMessage);
    const result = typeof payload.Result === 'string' ? JSON.parse(payload.Result) : payload.Result;
    return { boxes: questionBoxes(result?.regions, width, height) };
  } catch (error) {
    if (signal.aborted) fail('PHOTO_SOLVING_TIMEOUT', '自动切题超时，可手动框选题目。');
    if (error instanceof BusinessError) throw error;
    fail('PHOTO_SOLVING_UPSTREAM', upstreamMessage);
  }
}

async function recognitionLines(regions) {
  if (!Array.isArray(regions)) fail(recognitionError, recognitionMessage);
  const lines = [];
  const formulas = [];
  let segmentCount = 0;
  let responseBytes = 0;
  for (const region of regions) {
    if (!Array.isArray(region?.lines)) fail(recognitionError, recognitionMessage);
    for (const line of region.lines) {
      const parts = Array.isArray(line) ? line : [line];
      segmentCount += parts.length;
      if (!parts.length || lines.length >= maxRecognitionLines || segmentCount > maxRecognitionSegments) {
        fail(recognitionError, recognitionMessage);
      }
      lines.push(parts.map(part => {
        if (typeof part?.text !== 'string' || !part.text.trim()) fail(recognitionError, recognitionMessage);
        if (part.type === 'text') {
          responseBytes += Buffer.byteLength(part.text);
          return { text: part.text };
        }
        if (part.type !== 'formula' || formulas.length >= maxRecognitionFormulas) fail(recognitionError, recognitionMessage);
        const source = `\\[${part.text.trim()}\\]`;
        formulas.push(source);
        return { source };
      }));
    }
  }
  if (!lines.length || responseBytes > maxRecognitionBytes) fail(recognitionError, recognitionMessage);
  const images = new Map((await renderAnswerFormulas(formulas.join('\n'))).map(image => [image.source, image]));
  return lines.map(line => line.map(part => {
    if ('text' in part) return part;
    const image = images.get(part.source);
    if (!image || (responseBytes += image.src.length) > maxRecognitionBytes) fail(recognitionError, recognitionMessage);
    return { imageBase64: image.src, width: image.width, height: image.height };
  }));
}

async function recognizeYoudao({ base64, width, height }, { appKey, appSecret }, {
  fetchImpl = fetch, now = Date.now, randomUUID = defaultUUID, timeoutMs = 25_000,
} = {}) {
  if (!appKey || !appSecret) fail('HANDWRITING_RECOGNIZE_UNAVAILABLE', '题目识别暂未配置，将保留原题图片。');
  if (typeof base64 !== 'string' || !base64 || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    fail('INVALID_UPLOAD', '请选择有效的题目照片。');
  }
  if (base64.length > maxRecognitionEncodedImageLength || Math.max(width, height) > maxRecognitionImageSide) {
    fail('IMAGE_TOO_LARGE', '题目图片最长边须小于 2048 像素，编码后不超过 2 MB。');
  }

  const body = signedForm(base64, { appKey, appSecret }, randomUUID(), now(), 'img');
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(recognitionEndpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body, signal, redirect: 'error',
    });
    if (response.status === 429) {
      await response.body?.cancel();
      fail('HANDWRITING_RECOGNIZE_RATE_LIMITED', '题目识别请求较多，将保留原题图片。');
    }
    const payload = await responseJson(response, maxResponseBytes, recognitionError, recognitionMessage);
    const code = String(payload?.errorCode ?? '');
    if (frequencyErrors.has(code)) fail('HANDWRITING_RECOGNIZE_RATE_LIMITED', '题目识别请求较多，将保留原题图片。');
    if (!response.ok || code !== '0') fail(recognitionError, recognitionMessage);
    const result = typeof payload.Result === 'string' ? JSON.parse(payload.Result) : payload.Result;
    return { lines: await recognitionLines(result?.regions) };
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    if (signal.aborted) fail('HANDWRITING_RECOGNIZE_TIMEOUT', '题目识别超时，将保留原题图片。');
    fail(recognitionError, recognitionMessage);
  }
}

module.exports = { cutYoudao, recognizeYoudao };
