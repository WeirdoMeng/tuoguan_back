'use strict';

const { createHmac } = require('node:crypto');

class WeChatError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const endpoint = 'https://api.weixin.qq.com';
const virtualPaymentQueryPath = '/xpay/query_order';
const openidPattern = /^[A-Za-z0-9_-]{6,128}$/;
const qrVersions = new Set(['develop', 'trial', 'release']);
const pngPrefix = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const hmacSha256 = (key, body) => createHmac('sha256', key).update(body, 'utf8').digest('hex');
const paySignature = (uri, body, key) => hmacSha256(key, `${uri}&${body}`);

// The WeChat API acts on the Mini Program's own AppID. Never use the claimed OpenID from a request body.
function createWeChat({ appId, appSecret, fetchImpl = globalThis.fetch, now = Date.now }) {
  let cachedToken;
  let pendingToken;

  async function call(url, options) {
    try {
      const response = await fetchImpl(url, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error();
      return response;
    } catch {
      throw new WeChatError('WECHAT_UNAVAILABLE', '微信服务暂时不可用，请稍后重试。');
    }
  }

  async function json(response) {
    try {
      return await response.json();
    } catch {
      throw new WeChatError('WECHAT_UNAVAILABLE', '微信服务响应异常，请稍后重试。');
    }
  }

  async function exchangeSession(code) {
    const url = new URL('/sns/jscode2session', endpoint);
    url.search = new URLSearchParams({ appid: appId, secret: appSecret, js_code: code, grant_type: 'authorization_code' });
    const data = await json(await call(url));
    if (typeof data?.openid === 'string' && openidPattern.test(data.openid)) {
      return { openid: data.openid, sessionKey: data.session_key };
    }
    const errorCode = Number(data?.errcode);
    if ([40029, 40163].includes(errorCode)) throw new WeChatError('WECHAT_LOGIN', '微信登录凭证已失效，请重新打开小程序。');
    if ([40013, 40125, 41002, 41004].includes(errorCode)) {
      throw new WeChatError('WECHAT_CONFIG', '小程序的微信登录配置有误，请联系管理员。');
    }
    throw new WeChatError('WECHAT_UNAVAILABLE', '微信登录暂时不可用，请稍后重试。');
  }

  async function exchangeCode(code) {
    return (await exchangeSession(code)).openid;
  }

  async function requestToken(force) {
    const tokenResponse = await call(new URL('/cgi-bin/stable_token', endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credential', appid: appId, secret: appSecret, force_refresh: force }),
    });
    const data = await json(tokenResponse);
    const lifetime = Number(data?.expires_in) * 1000;
    if (!data || typeof data.access_token !== 'string' || !data.access_token || !Number.isFinite(lifetime) || lifetime <= 0) {
      throw new WeChatError('QR_GENERATION_FAILED', '无法获取微信接口凭证，请检查小程序配置。');
    }
    cachedToken = { value: data.access_token, expiresAt: now() + lifetime - Math.min(120000, lifetime / 2) };
    return cachedToken.value;
  }

  function accessToken(force = false) {
    if (!force && cachedToken && cachedToken.expiresAt > now()) return Promise.resolve(cachedToken.value);
    if (pendingToken) return pendingToken;
    pendingToken = requestToken(force).finally(() => { pendingToken = null; });
    return pendingToken;
  }

  async function fetchQr(token, scene, envVersion) {
    const url = new URL('/wxa/getwxacodeunlimit', endpoint);
    url.searchParams.set('access_token', token);
    const response = await call(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scene, page: 'pages/index/index', env_version: envVersion, check_path: envVersion === 'release' }),
    });
    let image;
    try {
      image = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new WeChatError('WECHAT_UNAVAILABLE', '微信服务响应异常，请稍后重试。');
    }
    if (image.subarray(0, 8).equals(pngPrefix)) return { imageBase64: image.toString('base64'), imageMime: 'image/png' };
    if (image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) {
      return { imageBase64: image.toString('base64'), imageMime: 'image/jpeg' };
    }
    try {
      return { errorCode: Number(JSON.parse(image.toString('utf8')).errcode) };
    } catch {
      return { errorCode: 0 };
    }
  }

  async function qrCode(scene, envVersion = 'release') {
    if (!qrVersions.has(envVersion)) throw new WeChatError('INVALID_INPUT', '请选择有效的小程序版本。');
    const token = await accessToken();
    let result = await fetchQr(token, scene, envVersion);
    if ([40001, 42001].includes(result.errorCode)) {
      const replacement = cachedToken?.value !== token ? await accessToken() : await accessToken(true);
      result = await fetchQr(replacement, scene, envVersion);
    }
    if (result.imageBase64) return result;
    if (result.errorCode === 85412) {
      throw new WeChatError('QR_AUTH_REQUIRED', '微信要求完成小程序认证后才能生成绑定二维码。');
    }
    throw new WeChatError('QR_GENERATION_FAILED', '生成小程序码失败，请检查微信认证和对应版本。');
  }

  async function virtualPaymentRequest(uri, payload, appKey) {
    const body = JSON.stringify(payload);
    const request = async (token) => {
      const url = new URL(uri, endpoint);
      url.searchParams.set('access_token', token);
      if (appKey) url.searchParams.set('pay_sig', paySignature(uri, body, appKey));
      const response = await call(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body, 'utf8')) },
        body,
      });
      if (appKey) return json(response);
      // 发货确认没有定义响应体，但微信仍可用 JSON 报告错误。
      try {
        const content = await response.text();
        return content.trim() ? JSON.parse(content) : {};
      } catch {
        throw new WeChatError('PAYMENT_UPSTREAM', '微信发货确认响应异常，请稍后重试。');
      }
    };
    const token = await accessToken();
    let result = await request(token);
    if ([40001, 42001].includes(Number(result?.errcode))) {
      const replacement = cachedToken?.value !== token ? await accessToken() : await accessToken(true);
      result = await request(replacement);
    }
    if (uri === virtualPaymentQueryPath && Number(result?.errcode) === 268490002 && typeof result?.errmsg === 'string' &&
        /^数据不存在(?:\s*[,，]?\s+rid:\s*[a-z\d-]+)?$/i.test(result.errmsg.trim())) {
      return { orderMissing: true };
    }
    if (!result || typeof result !== 'object' || Array.isArray(result) || Number(result.errcode ?? 0) !== 0) {
      throw new WeChatError('PAYMENT_UPSTREAM', '微信订单服务暂时不可用，请稍后重试。');
    }
    return result;
  }

  return {
    exchangeCode,
    exchangeSession,
    qrCode,
    queryVirtualPayment: ({ openid, id }, appKey) => virtualPaymentRequest(virtualPaymentQueryPath, {
      openid, env: 0, order_id: id,
    }, appKey),
    confirmVirtualDelivery: (wxOrderId) => virtualPaymentRequest('/xpay/notify_provide_goods', { wx_order_id: wxOrderId, env: 0 }),
  };
}

module.exports = { createWeChat, WeChatError, openidPattern, hmacSha256, paySignature };
