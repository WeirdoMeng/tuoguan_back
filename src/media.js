'use strict';

const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { link, lstat, mkdir, unlink, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { documentId, fail } = require('./validation');
const { collections, getDocument, updateDocument } = require('./business-database');
const { describeHomeworkAsset, inspectHomeworkAttachment } = require('./homework-attachment');

const maxBytes = 8 * 1024 * 1024;
const maxStoryAudioBytes = 24 * 1024 * 1024;
const mealUploadScope = 'meal-content';
const nonceSize = 12;
const tagSize = 16;
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function imageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(pngHeader)) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const head = buffer.toString('ascii', 0, 12);
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp';
  if (head.slice(4, 8) === 'ftyp') {
    const brand = head.slice(8, 12);
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
  }
  return null;
}

function textIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

const mpeg1Rates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2Rates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function mp3FrameLength(buffer, offset) {
  if (offset + 4 > buffer.length) return 0;
  const header = buffer.readUInt32BE(offset);
  const version = (header >>> 19) & 3;
  const layer = (header >>> 17) & 3;
  if (header >>> 21 !== 0x7ff || version === 1 || layer !== 1) return 0;
  const bitrate = (version === 3 ? mpeg1Rates : mpeg2Rates)[(header >>> 12) & 15];
  const sampleRate = [44100, 48000, 32000][(header >>> 10) & 3];
  if (!bitrate || !sampleRate) return 0;
  // MPEG-2 halves both the sampling rate and frame sample count. MPEG-2.5 halves the sampling rate again.
  const multiplier = version === 0 ? 288_000 : 144_000;
  return Math.floor(multiplier * bitrate / sampleRate) + ((header >>> 9) & 1);
}

function isMp3(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return false;
  let offset = 0;
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') {
    const version = buffer[3];
    const size = buffer.subarray(6, 10);
    if (version < 2 || version > 4 || size.some(byte => byte >= 128)) return false;
    offset = 10 + size.reduce((total, byte) => total * 128 + byte, 0) + (version === 4 && (buffer[5] & 0x10) ? 10 : 0);
  }
  const first = mp3FrameLength(buffer, offset);
  const second = first && mp3FrameLength(buffer, offset + first);
  return second > 0 && offset + first + second <= buffer.length;
}

function sealedPayloads(secret, purpose) {
  const tokenPurpose = Buffer.from(purpose);
  const key = createHash('sha256').update(tokenPurpose).update(Buffer.from([0])).update(secret).digest();

  function seal(parts) {
    const nonce = randomBytes(nonceSize);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize });
    cipher.setAAD(tokenPurpose);
    const plain = JSON.stringify(parts);
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64url');
  }

  function open(ticket) {
    if (typeof ticket !== 'string' || !/^[a-zA-Z0-9_-]{40,1024}$/.test(ticket)) return null;
    try {
      const body = Buffer.from(ticket, 'base64url');
      if (body.toString('base64url') !== ticket || body.length <= nonceSize + tagSize) return null;
      const nonce = body.subarray(0, nonceSize);
      const tag = body.subarray(-tagSize);
      const ciphertext = body.subarray(nonceSize, -tagSize);
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize });
      decipher.setAAD(tokenPurpose);
      decipher.setAuthTag(tag);
      return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
    } catch {
      return null;
    }
  }

  return { seal, open };
}

function mediaTickets({ origin, secret, now, purpose, lifetime, endpoint }) {
  const { seal, open } = sealedPayloads(secret, purpose);

  function sign({ organizationId, openid, id }) {
    if (!textIdentifier(organizationId) || !textIdentifier(openid)) throw new TypeError('媒体票据身份无效');
    documentId(id);
    return origin.origin + endpoint + seal([organizationId, openid, id, now() + lifetime]);
  }

  function parseTicket(ticket) {
    const parts = open(ticket);
    if (!Array.isArray(parts) || parts.length !== 4) return null;
    const [organizationId, openid, id, expiresAt] = parts;
    const current = now();
    if (!textIdentifier(organizationId) || !textIdentifier(openid) || typeof id !== 'string' ||
        !/^[a-f0-9]{32}$/.test(id) || !Number.isSafeInteger(expiresAt) || expiresAt <= current || expiresAt > current + lifetime) return null;
    return { organizationId, openid, id };
  }

  return { sign, parseTicket };
}

function createMediaStorage({ directory, publicOrigin, secret, now = Date.now }) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('缺少照片存储目录');
  if (!(typeof secret === 'string' || Buffer.isBuffer(secret)) || !secret.length) {
    throw new TypeError('缺少照片票据密钥');
  }
  const origin = new URL(publicOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password) {
    throw new TypeError('照片访问地址无效');
  }
  const root = path.resolve(directory);
  const images = mediaTickets({ origin, secret, now, purpose: 'mmw private media v1', lifetime: 300_000, endpoint: '/api/v1/media/' });
  const stories = mediaTickets({
    origin, secret, now, purpose: 'mmw private story media v1', lifetime: 3_600_000, endpoint: '/api/v1/stories/media/',
  });
  const recordShares = sealedPayloads(secret, 'mmw public record share v1');

  async function photoPath({ organizationId, id }, create = false) {
    if (!textIdentifier(organizationId)) throw new TypeError('照片所属机构无效');
    documentId(id);
    const namespace = createHash('sha256').update(organizationId).digest('hex');
    const folder = path.join(root, namespace);
    if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
    const details = await lstat(folder);
    if (!details.isDirectory()) throw new Error('照片存储目录无效');
    return { folder, target: path.join(folder, id) };
  }

  async function writeAsset({ organizationId, id, buffer }) {
    const { folder, target } = await photoPath({ organizationId, id }, true);
    const temporary = path.join(folder, '.' + id + '-' + randomBytes(12).toString('hex'));
    try {
      await writeFile(temporary, buffer, { flag: 'wx', mode: 0o600 });
      // A hard link publishes the complete file atomically without replacing a previous photo.
      await link(temporary, target);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async function write(reference) {
    const mime = imageMime(reference.buffer);
    if (!mime || reference.buffer.length > maxBytes) fail('INVALID_UPLOAD', '图片格式无效或单张超过 8 MB');
    await writeAsset(reference);
    return { mime };
  }

  async function writeHomeworkAttachment(reference, { kind, name }) {
    const metadata = inspectHomeworkAttachment(kind, name, reference.buffer);
    await writeAsset(reference);
    return metadata;
  }

  async function writeStoryAudio(reference) {
    if (reference.buffer?.length > maxStoryAudioBytes) fail('STORY_MEDIA_TOO_LARGE', '故事音频请控制在 24 MB 以内。');
    if (!isMp3(reference.buffer)) fail('INVALID_UPLOAD', '请选择有效的 MP3 故事音频。');
    await writeAsset(reference);
  }

  async function resolve(reference) {
    try {
      const { target } = await photoPath(reference);
      if (!(await lstat(target)).isFile()) fail('NOT_FOUND', '照片不存在');
      return target;
    } catch (error) {
      if (error.code === 'ENOENT') fail('NOT_FOUND', '照片不存在');
      throw error;
    }
  }

  async function remove(reference) {
    const { target } = await photoPath(reference);
    await unlink(target);
    await unlink(target + '.poster.jpg').catch(() => {});
  }

  return {
    recordShares,
    sharedMediaUrl: (token, id) => origin.origin + '/api/v1/media/shared/' + token + '/' + id,
    ...images, signStory: stories.sign, parseStoryTicket: stories.parseTicket, write, writeHomeworkAttachment, writeStoryAudio, resolve, remove,
  };
}

function createMedia({ storage, db, organizationId }) {
  async function claim(tx, actor, ids, linkType, linkId) {
    const uploads = [];
    for (const id of ids) uploads.push(await getDocument(tx, collections.uploads, id));
    for (const upload of uploads) {
      if (!upload || upload.state !== 'ready' || !upload.mime) {
        fail('INVALID_UPLOAD', '有附件尚未上传成功，请重新选择');
      }
      if (upload.attachment && linkType !== 'assignment' && linkType !== 'feedback') {
        fail('INVALID_UPLOAD', '这个位置只支持上传照片。');
      }
      const sameRecord = upload.linkType === linkType && upload.linkId === linkId;
      const ownsUpload = upload.adminUpload
        ? typeof actor.adminUsername === 'string' && upload.adminUpload.username === actor.adminUsername
          && (upload.adminUpload.scope === mealUploadScope
            ? linkType === 'weeklyMenu' || linkType === 'post'
            : linkType === 'feedback' && upload.adminUpload.feedbackId === linkId)
        : actor.openid !== undefined && upload.ownerOpenid === actor.openid;
      if (!sameRecord && (upload.linkId || !ownsUpload)) {
        fail('FORBIDDEN', '没有使用该附件的权限');
      }
    }
    for (let index = 0; index < uploads.length; index++) {
      if (!uploads[index].linkId) {
        await updateDocument(tx, collections.uploads, ids[index], { linkType, linkId });
      }
    }
  }

  function sign(id, openid) {
    return storage.sign({ organizationId, openid, id });
  }

  async function read(records, openid, { reader = db, imageUrl = id => sign(id, openid), includeAttachments = false } = {}) {
    const ids = [...new Set(records.flatMap((record) => record.ids || []))];
    const uploads = new Map();
    for (const id of ids) {
      const row = await getDocument(reader, collections.uploads, id);
      if (row && row.state === 'ready' && row.mime) uploads.set(id, row);
    }
    return records.map((record) => (record.ids || []).filter((id) => {
      const upload = uploads.get(id);
      return upload && (includeAttachments || !upload.attachment) && upload.linkId === record.id && upload.linkType === record.type;
    }).map(id => describeHomeworkAsset(id, imageUrl(id), uploads.get(id).attachment)));
  }

  return { claim, read, sign };
}

module.exports = { createMediaStorage, createMedia, imageMime, mealUploadScope, maxStoryAudioBytes };
