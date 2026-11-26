'use strict';

const { BusinessError, fail } = require('./validation');

const endpoint = 'https://api.textin.com/ai/service/v1/handwritten_erase';
const upstreamError = 'HANDWRITING_ERASE_UPSTREAM';
const unavailableError = 'HANDWRITING_ERASE_UNAVAILABLE';
const upstreamMessage = '合合暂时无法擦除手写内容，请稍后重试。';
const rateLimitMessage = '擦除请求较多，请稍后重试。';
const maxResponseBytes = 16 * 1024 * 1024;
const imageErrors = new Set(['40301', '40302', '40303', '40304', '40305']);
const unavailableMessages = {
  40101: '合合擦除凭据未配置，请联系管理员。',
  40102: '合合擦除凭据校验失败，请联系管理员。',
  40103: '当前服务出口未加入合合 IP 白名单，请联系管理员。',
  40003: '合合擦除额度不足，请联系管理员。',
  40007: '合合擦除服务暂不可用，请联系管理员。',
  40008: '合合账号尚未开通手写擦除，请联系管理员。',
};

async function readReply(response) {
  if (!response.body) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxResponseBytes) fail(upstreamError, upstreamMessage);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    return null;
  }
}

async function eraseWritingTextin(bytes, { appKey, appSecret }, { fetchImpl = fetch, timeoutMs = 25_000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-ti-app-id': appKey, 'x-ti-secret-code': appSecret },
      body: bytes,
      signal,
      redirect: 'error',
    });
    if (response.status === 429) {
      await response.body?.cancel();
      fail('HANDWRITING_ERASE_RATE_LIMITED', rateLimitMessage);
    }
    const payload = await readReply(response);
    const code = String(payload?.code ?? '');
    if (code === '40306') fail('HANDWRITING_ERASE_RATE_LIMITED', rateLimitMessage);
    if (Object.hasOwn(unavailableMessages, code)) fail(unavailableError, unavailableMessages[code]);
    if (imageErrors.has(code)) fail('INVALID_UPLOAD', '合合无法读取这张试卷，请换一张清晰的图片。');
    if ([401, 403].includes(response.status)) fail(unavailableError, unavailableMessages[40102]);
    const image = payload?.result?.image;
    if (!response.ok || code !== '200' || typeof image !== 'string' || !image.trim()) {
      fail(upstreamError, upstreamMessage);
    }
    return image;
  } catch (error) {
    if (signal.aborted) fail('HANDWRITING_ERASE_TIMEOUT', '擦除超时，请重试。');
    if (error instanceof BusinessError) throw error;
    fail(upstreamError, upstreamMessage);
  }
}

module.exports = { eraseWritingTextin };
