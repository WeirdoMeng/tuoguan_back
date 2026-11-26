'use strict';

const { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } = require('node:crypto');

function signMessage(fields) {
  return createHash('sha1').update(fields.sort().join('')).digest();
}

function signatureMatches(signature, token, timestamp, nonce, encrypted) {
  if (typeof signature !== 'string' || !/^[a-f0-9]{40}$/.test(signature) ||
      typeof timestamp !== 'string' || !/^\d{1,16}$/.test(timestamp) ||
      typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(nonce)) return false;
  const fields = [token, timestamp, nonce];
  if (encrypted) fields.push(encrypted);
  const expected = signMessage(fields);
  return timingSafeEqual(Buffer.from(signature, 'hex'), expected);
}

function createMembershipNotification({ appId, notifyToken, encodingAesKey } = {}, now = Date.now) {
  const key = typeof encodingAesKey === 'string' && /^[A-Za-z0-9+/]{43}$/.test(encodingAesKey)
    ? Buffer.from(encodingAesKey + '=', 'base64') : null;
  const configured = /^wx[a-fA-F0-9]{16}$/.test(appId ?? '') && /^[A-Za-z0-9]{3,32}$/.test(notifyToken ?? '') && key?.length === 32;

  function verifyUrl(query) {
    const { signature, timestamp, nonce, echostr } = query;
    if (!configured || typeof echostr !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(echostr) ||
        !signatureMatches(signature, notifyToken, timestamp, nonce)) return null;
    return echostr;
  }

  function readEvent(query, rawBody) {
    if (!configured || typeof rawBody !== 'string') return null;
    try {
      const encrypted = JSON.parse(rawBody)?.Encrypt;
      if (typeof encrypted !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encrypted) ||
          !signatureMatches(query.msg_signature, notifyToken, query.timestamp, query.nonce, encrypted)) return null;
      const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
      decipher.setAutoPadding(false);
      const packet = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]);
      const padding = packet.at(-1);
      if (packet.length % 32 || padding < 1 || padding > 32 || packet.length - padding < 20 ||
          !packet.subarray(-padding).every(value => value === padding)) return null;
      const end = 20 + packet.readUInt32BE(16);
      if (end > packet.length - padding || packet.subarray(end, packet.length - padding).toString('utf8') !== appId) return null;
      const event = JSON.parse(packet.subarray(20, end).toString('utf8'));
      return event?.MsgType === 'event' && typeof event.Event === 'string' ? event : null;
    } catch {
      return null;
    }
  }

  function reply(body) {
    const message = Buffer.from(JSON.stringify(body));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(message.length);
    const packet = Buffer.concat([randomBytes(16), length, message, Buffer.from(appId)]);
    const padding = 32 - packet.length % 32;
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const Encrypt = Buffer.concat([cipher.update(Buffer.concat([packet, Buffer.alloc(padding, padding)])), cipher.final()]).toString('base64');
    const TimeStamp = Math.floor(now() / 1000);
    const Nonce = randomBytes(8).toString('hex');
    const MsgSignature = signMessage([notifyToken, String(TimeStamp), Nonce, Encrypt]).toString('hex');
    return { Encrypt, MsgSignature, TimeStamp, Nonce };
  }

  return { verifyUrl, readEvent, reply };
}

module.exports = { createMembershipNotification };
