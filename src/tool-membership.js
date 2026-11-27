'use strict';

const { randomBytes } = require('node:crypto');
const { fail } = require('./validation');
const { hmacSha256, paySignature } = require('./wechat');
const { isPaymentConfigured, isMembershipPrice, defaultMembershipPriceFen,
  isRewardPopupDailyLimit, defaultRewardPopupDailyLimit } = require('./tool-membership-settings');

const orderIdPattern = /^T[A-Za-z0-9]{7,31}$/;
const pendingWindow = 7 * 24 * 60 * 60 * 1000;
const reconciliationInterval = 5 * 60 * 1000;
const refundRecheckInterval = 24 * 60 * 60 * 1000;
const shanghaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });

function matchesPaymentMetadata(metadata, attach) {
  if (!metadata || metadata === attach) return true;
  if (typeof metadata !== 'string') return false;
  try {
    return JSON.parse(metadata)?.attach === attach;
  } catch {
    return false;
  }
}

function createToolMembership({ store, wechat, config = {}, readConfig = () => config, now = Date.now, onError = () => {} }) {
  const orders = store.toolMembershipOrders;
  const creating = new Set();
  const supported = typeof wechat.exchangeSession === 'function' && typeof wechat.queryVirtualPayment === 'function';

  async function paymentConfig() {
    try {
      return await readConfig();
    } catch (error) {
      onError(error);
      return {};
    }
  }

  async function status(openid) {
    const lifetimeMember = await store.hasToolMembership(openid);
    const pending = lifetimeMember ? [] : await orders.pendingFor(openid);
    const settings = await paymentConfig();
    const priceFen = settings.priceFen ?? defaultMembershipPriceFen;
    const paymentAvailable = supported && isPaymentConfigured(settings);
    return { lifetimeMember, paymentAvailable, priceFen, pendingOutTradeNo: pending[0]?.id || '' };
  }

  async function rewardPopup(openid) {
    const settings = await paymentConfig();
    const { rewardPopupEnabled, rewardPopupDailyLimit = defaultRewardPopupDailyLimit,
      priceFen = defaultMembershipPriceFen } = settings;
    const paymentAvailable = supported && isPaymentConfigured(settings);
    if (rewardPopupEnabled !== true || !isRewardPopupDailyLimit(rewardPopupDailyLimit) || rewardPopupDailyLimit === 0 ||
        (!paymentAvailable && settings.paymentDisabled !== true)) return { show: false };
    const show = await orders.claimRewardPopup(openid, shanghaiDate.format(now()), rewardPopupDailyLimit);
    return show ? { show, priceFen, paymentAvailable } : { show };
  }

  async function reconcile(order, appKey, { notification, recheckRefund = false } = {}) {
    if (order.state === 'refunded' && !recheckRefund) return 'refunded';
    if (!appKey) fail('PAYMENT_UNAVAILABLE', '支付服务暂未开通。');
    let lookup;
    try {
      lookup = await wechat.queryVirtualPayment(order, appKey);
    } catch {
      fail('PAYMENT_UPSTREAM', '暂时无法确认微信支付结果，请稍后再试。');
    } finally {
      await orders.markChecked(order.id, now());
    }
    if (lookup?.orderMissing) {
      // 未在微信建单的本地订单仍可接收后续查单和支付通知。
      if (order.state === 'pending' && !order.wxOrderId && !notification) return 'pending';
      fail('PAYMENT_UPSTREAM', '暂时无法确认微信支付结果，请稍后再试。');
    }
    const payment = lookup?.order;
    if (payment?.status === 0 && (!payment.order_id || payment.order_id === order.id)) return order.state;
    const { order_id, env_type, order_type, status, order_fee, paid_fee, paid_time, left_fee, wx_order_id, biz_meta } = payment || {};
    if (order_id !== order.id || env_type !== 1 || ![0, 7].includes(order_type) ||
        !matchesPaymentMetadata(biz_meta, order.attach)) {
      fail('PAYMENT_ORDER_MISMATCH', '微信订单信息与本次开通订单不一致。');
    }
    if (status === 1) return order.state;
    if (status === 6) return (await orders.settle(order, { state: 'closed', wxOrderId: wx_order_id || null }, now())).state;
    if (![2, 3, 4, 5, 8].includes(status) || order_fee !== order.priceFen ||
        typeof wx_order_id !== 'string' || !wx_order_id || wx_order_id.length > 128) {
      fail('PAYMENT_ORDER_MISMATCH', '微信订单状态或金额异常，请联系管理员。');
    }
    const paidFen = Number.isSafeInteger(paid_fee) && paid_fee > 0 && paid_fee <= order.priceFen
      ? paid_fee : order.paidFen;
    const hasRefund = Number.isSafeInteger(left_fee) && left_fee >= 0 && left_fee < (paidFen ?? order.priceFen);
    const refunded = status === 5 || status === 8 || hasRefund;
    if (!refunded && paid_fee !== order.priceFen) {
      fail('PAYMENT_ORDER_MISMATCH', '微信实付金额与开通金额不一致。');
    }
    const state = refunded ? 'refunded' : (status === 4 ? 'delivered' : 'awaiting_ack');
    const paidAt = Number.isSafeInteger(paid_time) && paid_time > 0 && paid_time <= 8640000000000 ? paid_time * 1000 : null;
    const refundedFen = hasRefund && paidFen != null ? paidFen - left_fee : null;
    const result = await orders.settle(order, { state, wxOrderId: wx_order_id, paidFen, paidAt, refundedFen }, now());
    if (result.state !== 'awaiting_ack' || notification) return result.state;
    try {
      await wechat.confirmVirtualDelivery(wx_order_id);
    } catch {
      // 已确认的会员权益仍然有效，定时查单会重试发货确认。
      onError({ code: 'PAYMENT_DELIVERY_ACK_PENDING' });
      return result.state;
    }
    return (await orders.settle(order, { state: 'delivered', wxOrderId: wx_order_id }, now())).state;
  }

  async function createOrder(openid, code, expectedPriceFen) {
    if (await store.hasToolMembership(openid)) return { lifetimeMember: true, outTradeNo: '', payment: null };
    const settings = await paymentConfig();
    if (!supported || !isPaymentConfigured(settings)) fail('PAYMENT_UNAVAILABLE', '会员支付暂未开通。');
    const { offerId, appKey, productId, priceFen = defaultMembershipPriceFen } = settings;
    if (expectedPriceFen !== undefined && !isMembershipPrice(expectedPriceFen)) {
      fail('INVALID_INPUT', '待确认的会员价格格式不正确。');
    }
    const quotedPrice = expectedPriceFen ?? defaultMembershipPriceFen;
    if (quotedPrice !== priceFen) {
      fail('PAYMENT_PRICE_CHANGED', expectedPriceFen === undefined
        ? '会员价格已更新，请更新小程序后再开通。' : '会员价格已更新，请核对新价格后再开通。');
    }
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(code)) {
      fail('INVALID_INPUT', '微信支付登录凭证有误，请重试。');
    }
    if (creating.has(openid)) fail('PAYMENT_IN_PROGRESS', '支付订单正在处理中，请稍后再试。');
    creating.add(openid);
    try {
      const pending = await orders.pendingFor(openid);
      const outcomes = await Promise.allSettled(pending.map((order) => reconcile(order, appKey)));
      if (await store.hasToolMembership(openid)) return { lifetimeMember: true, outTradeNo: '', payment: null };
      const unresolved = outcomes.find(result => result.status === 'rejected');
      if (unresolved) throw unresolved.reason;
      let session;
      try {
        session = await wechat.exchangeSession(code);
      } catch (error) {
        if (error.code === 'WECHAT_LOGIN') fail('PAYMENT_LOGIN_EXPIRED', '微信支付登录凭证已过期，请重试。');
        fail('PAYMENT_UPSTREAM', '微信支付登录暂时不可用，请稍后重试。');
      }
      if (session?.openid !== openid || typeof session.sessionKey !== 'string' || !session.sessionKey) {
        fail('FORBIDDEN', '请使用当前微信账号开通会员。');
      }
      const createdAt = now();
      const id = `T${createdAt.toString(36)}${randomBytes(10).toString('hex')}`;
      const attach = randomBytes(16).toString('hex');
      const signData = JSON.stringify({
        offerId, buyQuantity: 1, env: 0, currencyType: 'CNY', productId, goodsPrice: priceFen, outTradeNo: id, attach,
      });
      if (!await orders.create({ id, openid, productId, priceFen, attach, createdAt })) {
        return { lifetimeMember: true, outTradeNo: '', payment: null };
      }
      return { lifetimeMember: false, outTradeNo: id, payment: {
        signData,
        mode: 'short_series_goods',
        paySig: paySignature('requestVirtualPayment', signData, appKey),
        signature: hmacSha256(session.sessionKey, signData),
      } };
    } finally {
      creating.delete(openid);
    }
  }

  async function confirmOrder(openid, id) {
    if (typeof id !== 'string' || !orderIdPattern.test(id)) fail('INVALID_INPUT', '开通订单号无效。');
    const order = await orders.read(id);
    if (!order || order.openid !== openid) fail('NOT_FOUND', '没有找到会员开通订单。');
    const state = await reconcile(order, (await paymentConfig()).appKey);
    return { lifetimeMember: await store.hasToolMembership(openid), status: state === 'awaiting_ack' ? 'delivered' : state };
  }

  async function syncOrder(id) {
    if (typeof id !== 'string' || !orderIdPattern.test(id)) fail('INVALID_INPUT', '开通订单号无效。');
    const order = await orders.read(id);
    if (!order) fail('NOT_FOUND', '没有找到会员开通订单。');
    const { appKey, paymentDisabled } = await paymentConfig();
    if (paymentDisabled || !appKey || typeof wechat.queryVirtualPayment !== 'function') {
      fail('PAYMENT_UNAVAILABLE', '当前环境无法向微信查单。');
    }
    return { status: await reconcile(order, appKey, { recheckRefund: true }) };
  }

  async function notify(event) {
    if (event.Event === 'xpay_subscribe_ios_refund_query_notify') {
      return { ErrCode: 0, ErrMsg: 'success', IosRefundQueryResponse: {
        result_code: 0, result_info: '建议由平台审核退款', evidence: '终身会员订单退款确认后，会同步调整对应会员权益。',
      } };
    }
    const delivery = event.Event === 'xpay_goods_deliver_notify';
    const refund = event.Event === 'xpay_refund_notify' && Number(event.RetCode) === 0;
    if (!delivery && !refund) return null;
    const id = event.OutTradeNo || event.MchOrderId;
    const order = typeof id === 'string' && orderIdPattern.test(id) ? await orders.read(id) : null;
    const notificationEnv = event.Env;
    if (!order || order.openid !== event.OpenId ||
        ((delivery || notificationEnv !== undefined) && notificationEnv !== 0 && notificationEnv !== '0')) {
      fail('PAYMENT_ORDER_MISMATCH', '支付通知与会员订单不一致。');
    }
    if (delivery) {
      const goods = event.GoodsInfo;
      if (!goods || goods.ProductId !== order.productId || Number(goods.Quantity) !== 1 || goods.Attach !== order.attach ||
          Number(goods.OrigPrice) !== order.priceFen || Number(goods.ActualPrice) !== order.priceFen) {
        fail('PAYMENT_ORDER_MISMATCH', '支付通知商品或金额不一致。');
      }
    }
    const state = await reconcile(order, (await paymentConfig()).appKey, { notification: true, recheckRefund: refund });
    if (state !== 'refunded' && (!delivery || !['delivered', 'awaiting_ack'].includes(state))) {
      fail('PAYMENT_PENDING', '等待微信同步订单状态。');
    }
    return { ErrCode: 0, ErrMsg: 'success' };
  }

  let checking = false;
  async function reconcilePending() {
    if (checking) return;
    checking = true;
    try {
      const { appKey, paymentDisabled } = await paymentConfig();
      if (!appKey || paymentDisabled) return;
      const current = now();
      const pending = await orders.due(current - reconciliationInterval, current - pendingWindow);
      const refunds = await orders.refundsDue(current - refundRecheckInterval);
      const results = await Promise.allSettled([
        ...pending.map(order => reconcile(order, appKey)),
        ...refunds.map(order => reconcile(order, appKey, { recheckRefund: true })),
      ]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) onError(failed.reason);
    } finally {
      checking = false;
    }
  }

  return { status, rewardPopup, createOrder, confirmOrder, syncOrder, notify, reconcilePending };
}

module.exports = { createToolMembership, reconciliationInterval };
