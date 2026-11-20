'use strict';

const { toBuffer } = require('qrcode');
const { wechatCredentials } = require('../src/config');
const { createWeChat } = require('../src/wechat');

async function localQrCode(scene) {
  const image = await toBuffer('tuoguan-dev:' + scene, { type: 'png', width: 320 });
  return { imageBase64: image.toString('base64'), imageMime: 'image/png' };
}

function registrationQrConfig(env, fetchImpl) {
  if (!env.WX_APPID && !env.WX_APP_SECRET) return { qrCode: localQrCode, qrMode: 'local' };
  const { qrCode } = createWeChat({ ...wechatCredentials(env), fetchImpl });
  return { qrCode, qrMode: 'wechat' };
}

module.exports = { localQrCode, registrationQrConfig };
