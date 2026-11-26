'use strict';

const { createHash, createHmac } = require('node:crypto');
const { loadImage } = require('@napi-rs/canvas');
const { imageMime } = require('./media');
const { fail } = require('./validation');
const { renderAnswerFormulas } = require('./photo-solving-formulas');
const { cutYoudao, recognizeYoudao } = require('./photo-solving-youdao');
const { eraseWritingTextin } = require('./handwriting-erase-textin');

const origin = 'https://mercury.volcengineapi.com';
const version = '2026-01-01';
const signatureRegion = 'cn-north-1';
const service = 'ask_echo';
const cutAction = 'EduQuestionCut';
const maxPhotoSolvingImageBytes = 5 * 1024 * 1024;
const maxCutResponseBytes = 16 * 1024 * 1024;
const maxCutImageSide = 4096;
const maxCutImagePixels = 12_000_000;
const frameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegDimensions(bytes) {
  let offset = 2;
  while (offset < bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda || offset + 2 > bytes.length) break;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) break;
    if (frameMarkers.has(marker) && size >= 8) {
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    offset += size;
  }
  return null;
}

function imageDimensions(bytes, mime) {
  if (mime === 'image/jpeg') return jpegDimensions(bytes);
  if (mime !== 'image/png' || bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function readQuestionImage(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail('INVALID_UPLOAD', '请选择题目照片。');
  if (bytes.length > maxPhotoSolvingImageBytes) fail('IMAGE_TOO_LARGE', '题目图片请控制在 5 MB 以内。');
  const mime = imageMime(bytes);
  const dimensions = imageDimensions(bytes, mime);
  if (!dimensions) fail('INVALID_UPLOAD', '请使用有效的 JPG 或 PNG 图片。');
  const { width, height } = dimensions;
  if (width < 15 || height < 15 || width * height > 36_000_000) fail('INVALID_UPLOAD', '图片宽高须至少为 15 像素，且总像素不能超过 3600 万。');
  return { width, height, mime, base64: bytes.toString('base64') };
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();

// Volcengine TOP signing guide, header authorization for a JSON POST.
function signPhotoSolvingRequest(action, payload, { accessKeyId, secretAccessKey }, timestamp = Date.now()) {
  const url = new URL(origin);
  url.searchParams.set('Action', action);
  url.searchParams.set('Version', version);
  const body = JSON.stringify(payload);
  const payloadHash = sha256(body);
  const date = new Date(timestamp).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const headers = {
    'content-type': 'application/json',
    host: url.host,
    'x-content-sha256': payloadHash,
    'x-date': date,
  };
  const keys = Object.keys(headers);
  const signedHeaders = keys.join(';');
  const canonicalHeaders = keys.map(name => `${name}:${headers[name]}\n`).join('');
  const canonicalRequest = ['POST', '/', url.searchParams.toString(), canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${signatureRegion}/${service}/request`;
  const stringToSign = ['HMAC-SHA256', date, scope, sha256(canonicalRequest)].join('\n');
  const dayKey = hmac(secretAccessKey, day);
  const regionKey = hmac(dayKey, signatureRegion);
  const serviceKey = hmac(regionKey, service);
  const signature = hmac(hmac(serviceKey, 'request'), stringToSign).toString('hex');
  headers.authorization = `HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url, body, headers };
}

function providerPayload(payload) {
  if (payload?.ResponseMetadata?.Error || payload?.error) fail('PHOTO_SOLVING_UPSTREAM', '教育服务未能处理请求，请稍后重试。');
  const result = payload?.Result ?? payload;
  if (!result || result.error || Number(result.BaseResp?.StatusCode || 0) !== 0) {
    fail('PHOTO_SOLVING_UPSTREAM', '教育服务未能处理请求，请稍后重试。');
  }
  return result;
}

function normalizedCutBoxes(results, width, height) {
  if (!Array.isArray(results)) fail('PHOTO_SOLVING_UPSTREAM', '切题服务未返回有效的题目位置。');
  return results.flatMap(result => {
    const points = result?.cut_points;
    if (!Array.isArray(points) || points.length < 2 || points.some(point => !Number.isFinite(point?.x) || !Number.isFinite(point?.y))) return [];
    const xs = points.map(({ x }) => Math.max(0, Math.min(width, x)));
    const ys = points.map(({ y }) => Math.max(0, Math.min(height, y)));
    const left = Math.min(...xs);
    const right = Math.max(...xs);
    const top = Math.min(...ys);
    const bottom = Math.max(...ys);
    if (right <= left || bottom <= top) return [];
    return [{ x: left / width, y: top / height, width: (right - left) / width, height: (bottom - top) / height }];
  });
}

async function readCutPayload(response) {
  if (!response.body) fail('PHOTO_SOLVING_UPSTREAM', '切题服务响应为空，请手动框选题目。');
  let length = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > maxCutResponseBytes) fail('PHOTO_SOLVING_UPSTREAM', '切题结果过大，请手动框选题目。');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}

async function preprocessedPhoto(data) {
  const invalid = () => fail('PHOTO_SOLVING_UPSTREAM', '自动切题返回的图片无法使用，请手动框选题目。');
  if (typeof data !== 'string') return invalid();
  const prefix = /^data:(image\/(?:jpeg|png));base64,/i.exec(data);
  if (!prefix) return invalid();
  return validatedResultImage(data.slice(prefix[0].length), prefix[1].toLowerCase(), invalid);
}

async function validatedResultImage(encoded, declaredMime, invalid) {
  if (encoded.length > 4 * Math.ceil(maxPhotoSolvingImageBytes / 3)) return invalid();
  const bitmap = Buffer.from(encoded, 'base64');
  const mime = imageMime(bitmap);
  const dimensions = imageDimensions(bitmap, mime);
  if (bitmap.length > maxPhotoSolvingImageBytes || encoded !== bitmap.toString('base64') || (declaredMime && mime !== declaredMime) ||
      !dimensions || dimensions.width < 15 || dimensions.height < 15 || dimensions.width > maxCutImageSide ||
      dimensions.height > maxCutImageSide || dimensions.width * dimensions.height > maxCutImagePixels) return invalid();

  const image = await loadImage(bitmap).catch(() => null);
  if (image?.width !== dimensions.width || image?.height !== dimensions.height) return invalid();
  return { ...dimensions, dataUrl: `data:${mime};base64,${encoded}` };
}

function learningSignal(event, choice) {
  return [event, choice?.delta, choice?.message].some(value => value?.learning === true ||
    value?.value_add_signal?.learning === true || value?.value_add_signals?.learning === true ||
    value?.value_added_signal?.learning === true);
}

async function readSseAnswer(body) {
  if (!body) fail('PHOTO_SOLVING_UPSTREAM', '解题服务响应为空，请稍后重试。');
  const decoder = new TextDecoder();
  let pending = '';
  let answer = '';
  let learning = false;
  let finished = false;
  let receivedBytes = 0;
  const consume = frame => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n').trim();
    if (!data) return;
    if (data === '[DONE]') { finished = true; return; }
    const event = providerPayload(JSON.parse(data));
    const choice = event.choices?.[0];
    learning ||= learningSignal(event, choice);
    const part = choice?.delta?.content;
    if (typeof part === 'string') answer += part;
    if (choice?.finish_reason === 'content_filter') fail('PHOTO_SOLVING_FILTERED', '请换一张清晰的题目照片后重试。');
    if (choice?.finish_reason === 'stop') finished = true;
  };
  for await (const bytes of body) {
    receivedBytes += bytes.byteLength;
    if (receivedBytes > 2 * 1024 * 1024) fail('PHOTO_SOLVING_UPSTREAM', '解题内容过长，请改为逐题解答。');
    pending += decoder.decode(bytes, { stream: true });
    let delimiter = /\r?\n\r?\n/.exec(pending);
    while (delimiter && !finished) {
      consume(pending.slice(0, delimiter.index));
      pending = pending.slice(delimiter.index + delimiter[0].length);
      delimiter = /\r?\n\r?\n/.exec(pending);
    }
    if (finished) break;
  }
  if (!finished) consume(pending + decoder.decode());
  answer = answer.trim();
  if (!answer || !finished) fail('PHOTO_SOLVING_UPSTREAM', '解题服务未返回完整答案，请稍后重试。');
  return { answer, learning };
}

function createPhotoSolving({ settings, fetchImpl = fetch, now = Date.now }) {
  async function assertAvailable() {
    const config = await settings.read();
    if (!config.enabled || !config.botId || !config.accessKeyId || !config.secretAccessKey) {
      fail('PHOTO_SOLVING_UNAVAILABLE', '拍照解题尚未启用，请联系管理员。');
    }
    return config;
  }

  async function assertHandwritingEraseAvailable() {
    const { textinAppId, textinSecretCode } = await settings.read();
    if (!textinAppId || !textinSecretCode) {
      fail('HANDWRITING_ERASE_UNAVAILABLE', '合合擦除尚未配置，请联系管理员。');
    }
    return { appKey: textinAppId, appSecret: textinSecretCode };
  }

  async function eraseHandwriting(buffer) {
    readQuestionImage(buffer);
    const account = await assertHandwritingEraseAvailable();
    const erased = await eraseWritingTextin(buffer, account, { fetchImpl });
    const result = await validatedResultImage(erased, null, () => {
      fail('HANDWRITING_ERASE_UPSTREAM', '擦除服务返回的图片无法使用，请重试。');
    });
    return { imageBase64: result.dataUrl };
  }

  async function cutErasedPaper(buffer) {
    const { youdaoAppId, youdaoAppSecret } = await settings.read();
    return cutYoudao(readQuestionImage(buffer), { appKey: youdaoAppId, appSecret: youdaoAppSecret }, { fetchImpl, now });
  }

  async function recognizeErasedQuestion(buffer) {
    const { youdaoAppId, youdaoAppSecret } = await settings.read();
    return recognizeYoudao(readQuestionImage(buffer), { appKey: youdaoAppId, appSecret: youdaoAppSecret }, { fetchImpl, now });
  }

  async function call(action, image, config, makePayload, readResult, timeout) {
    const dataUrl = `data:${image.mime};base64,${image.base64}`;
    const { url, body, headers } = signPhotoSolvingRequest(action, makePayload(dataUrl), config, now());
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await fetchImpl(url, { body, method: 'POST', headers, signal, redirect: 'error' });
      if (!response.ok && action !== cutAction) {
        await response.body?.cancel();
        fail('PHOTO_SOLVING_UPSTREAM', '教育服务暂时不可用，请稍后重试。');
      }
      return await readResult(response);
    } catch (error) {
      if (signal.aborted) fail('PHOTO_SOLVING_TIMEOUT', '处理题目超时，请稍后重试。');
      if (['PHOTO_SOLVING_UPSTREAM', 'PHOTO_SOLVING_FILTERED', 'PHOTO_SOLVING_CUT_DISABLED'].includes(error?.code)) throw error;
      fail('PHOTO_SOLVING_UPSTREAM', '教育服务暂时不可用，请稍后重试。');
    }
  }

  async function cut(buffer) {
    const config = await assertAvailable();
    const image = readQuestionImage(buffer);
    if (config.youdaoAppId && config.youdaoAppSecret) {
      return cutYoudao(image, { appKey: config.youdaoAppId, appSecret: config.youdaoAppSecret }, { fetchImpl, now });
    }
    return call(cutAction, image, config, dataUrl => ({
      image_base64: dataUrl,
      cut_type: 'snap_qa',
      enable_image_dewarp: true,
      enable_orientation_classification: true,
    }), async response => {
      const payload = await readCutPayload(response);
      const error = payload?.ResponseMetadata?.Error;
      if (String(error?.Code) === '700400' || String(error?.CodeN) === '700400') {
        fail('PHOTO_SOLVING_CUT_DISABLED', '自动切题暂未开通，可手动框选题目。');
      }
      if (!response.ok) fail('PHOTO_SOLVING_UPSTREAM', '切题服务暂时不可用，请手动框选题目。');
      const result = providerPayload(payload);
      if (result.preprocessed_image_base64 == null && Array.isArray(result.cut_results) && !result.cut_results.length) {
        return { boxes: [] };
      }
      const { dataUrl, width, height } = await preprocessedPhoto(result.preprocessed_image_base64);
      return { boxes: normalizedCutBoxes(result.cut_results, width, height), preprocessedImageBase64: dataUrl };
    }, 25_000);
  }

  async function solve(buffer) {
    const config = await assertAvailable();
    const image = readQuestionImage(buffer);
    const result = await call('ChatCompletion', image, config, dataUrl => ({
      bot_id: config.botId,
      stream: true,
      messages: [{ role: 'user', content: [
        { type: 'text', text: '请解答图片中的题目，按「解题分析、题目、答案」的顺序使用 Markdown 二级标题，分析中给出清晰的步骤，数学公式使用标准 LaTeX 分隔符。' },
        { type: 'image_url', image_url: { url: dataUrl } },
      ] }],
      extension_options: { learn_mode: 'auto_learning' },
    }), response => readSseAnswer(response.body), 80_000);
    const formulas = await renderAnswerFormulas(result.answer).catch(() => []);
    return formulas.length ? { ...result, formulas } : result;
  }

  return { cut, solve, assertAvailable, assertHandwritingEraseAvailable, eraseHandwriting, cutErasedPaper, recognizeErasedQuestion };
}

module.exports = { createPhotoSolving, maxPhotoSolvingImageBytes, signPhotoSolvingRequest };
