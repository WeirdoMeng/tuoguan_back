'use strict';

const { join } = require('node:path');
const { createEncryptedSettings } = require('./encrypted-settings');
const { fail } = require('./validation');

const appIdPattern = /^wx[0-9A-Fa-f]{16}$/;
const offerIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const appKeyPattern = /^[\x21-\x7e]{0,256}$/;
const productIdPattern = /^[A-Za-z0-9_-]{0,128}$/;
const notifyTokenPattern = /^[A-Za-z0-9]{3,32}$/;
const encodingAesKeyPattern = /^[A-Za-z0-9+/]{43}$/;
const defaultMembershipPriceFen = 3990;
const defaultRewardPopupDailyLimit = 1;

function isMembershipPrice(priceFen) {
  return Number.isSafeInteger(priceFen) && priceFen > 0;
}

function isRewardPopupDailyLimit(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPaymentConfigured({ offerId, appKey, productId, priceFen = defaultMembershipPriceFen,
  notifyToken, encodingAesKey, paymentDisabled }) {
  return Boolean(!paymentDisabled && offerId && appKey && productId && isMembershipPrice(priceFen) &&
    notifyTokenPattern.test(notifyToken ?? '') && encodingAesKeyPattern.test(encodingAesKey ?? ''));
}

function createToolMembershipSettings(dataDirectory, config = {}) {
  const store = createEncryptedSettings(join(dataDirectory, 'tool-membership'), {
    defaults: {}, errorCode: 'TOOL_MEMBERSHIP_STORAGE', label: '微信虚拟支付配置',
  });
  const base = {
    ...config, appId: config.appId || '', offerId: config.offerId || '', appKey: config.appKey || '',
    productId: config.productId || '', priceFen: config.priceFen ?? defaultMembershipPriceFen,
    rewardPopupEnabled: config.rewardPopupEnabled ?? false,
    rewardPopupDailyLimit: config.rewardPopupDailyLimit ?? defaultRewardPopupDailyLimit,
  };

  function effective(stored) {
    if (!base.appId || stored.appId !== base.appId) return base;
    return {
      ...base, offerId: stored.offerId, appKey: stored.appKey,
      productId: stored.productId ?? base.productId, priceFen: stored.priceFen ?? base.priceFen,
      notifyToken: stored.notifyToken ?? base.notifyToken, encodingAesKey: stored.encodingAesKey ?? base.encodingAesKey,
      rewardPopupEnabled: stored.rewardPopupEnabled ?? base.rewardPopupEnabled,
      rewardPopupDailyLimit: stored.rewardPopupDailyLimit ?? base.rewardPopupDailyLimit,
    };
  }

  function describe(settings) {
    const { appId, offerId, appKey, productId, priceFen, notifyToken, encodingAesKey,
      rewardPopupEnabled, rewardPopupDailyLimit } = settings;
    return {
      appId, offerId, appKey, productId, priceFen, hasAppKey: Boolean(appKey),
      notifyToken: notifyToken ?? '', encodingAesKey: encodingAesKey ?? '',
      hasNotifyToken: notifyTokenPattern.test(notifyToken ?? ''),
      hasEncodingAesKey: encodingAesKeyPattern.test(encodingAesKey ?? ''),
      rewardPopupEnabled, rewardPopupDailyLimit,
      paymentAvailable: isPaymentConfigured(settings),
    };
  }

  function field(value, pattern, label) {
    if (typeof value !== 'string' || !pattern.test(value.trim())) fail('INVALID_INPUT', `${label} 格式不正确。`);
    return value.trim();
  }

  function replaceSecret(value, pattern, label) {
    if (value === undefined || (typeof value === 'string' && !value.trim())) return undefined;
    return field(value, pattern, label);
  }

  async function save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('INVALID_INPUT', '微信虚拟支付配置格式不正确。');
    }
    const appId = field(input.appId, appIdPattern, 'AppID');
    const offerId = field(input.offerId, offerIdPattern, 'OfferID');
    const appKey = field(input.appKey === undefined ? '' : input.appKey, appKeyPattern, 'AppKey');
    const productId = input.productId === undefined ? undefined : field(input.productId, productIdPattern, '道具 ID');
    const notifyToken = replaceSecret(input.notifyToken, notifyTokenPattern, '消息推送 Token');
    const encodingAesKey = replaceSecret(input.encodingAesKey, encodingAesKeyPattern, 'EncodingAESKey');
    const { priceFen, rewardPopupEnabled, rewardPopupDailyLimit } = input;
    if (priceFen !== undefined && !isMembershipPrice(priceFen)) {
      fail('INVALID_INPUT', '会员价格须为以分计的正整数。');
    }
    if (rewardPopupEnabled !== undefined && typeof rewardPopupEnabled !== 'boolean') {
      fail('INVALID_INPUT', '广告关闭后会员弹窗的开关格式不正确。');
    }
    if (rewardPopupDailyLimit !== undefined && !isRewardPopupDailyLimit(rewardPopupDailyLimit)) {
      fail('INVALID_INPUT', '会员弹窗每日次数须为非负整数。');
    }
    if (appId !== base.appId) {
      fail('INVALID_INPUT', 'AppID 必须与当前环境的小程序登录 AppID（WX_APPID）一致。');
    }
    const saved = await store.update(stored => {
      const current = effective(stored);
      if (!appKey && (offerId !== current.offerId || !current.appKey)) {
        fail('INVALID_INPUT', '请填写与 OfferID 对应的现网 AppKey。');
      }
      const existing = stored.appId === appId ? stored : {};
      return {
        appId, offerId, appKey: appKey || current.appKey,
        productId: productId ?? existing.productId, priceFen: priceFen ?? existing.priceFen,
        notifyToken: notifyToken ?? existing.notifyToken, encodingAesKey: encodingAesKey ?? existing.encodingAesKey,
        rewardPopupEnabled: rewardPopupEnabled ?? existing.rewardPopupEnabled,
        rewardPopupDailyLimit: rewardPopupDailyLimit ?? existing.rewardPopupDailyLimit,
      };
    });
    return describe(effective(saved));
  }

  const read = async () => effective(await store.read());
  return { read, describe: async () => describe(await read()), save };
}

module.exports = { createToolMembershipSettings, isPaymentConfigured, isMembershipPrice, defaultMembershipPriceFen,
  isRewardPopupDailyLimit, defaultRewardPopupDailyLimit };
