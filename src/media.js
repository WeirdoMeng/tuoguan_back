'use strict';

const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { link, lstat, mkdir, unlink, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { documentId, fail } = require('./validation');
const { collections, getDocument, updateDocument } = require('./business-database');

const maxBytes = 8 * 1024 * 1024;
const mealUploadScope = 'meal-content';
const lifetime = 300 * 1000;
const nonceSize = 12;
const tagSize = 16;
const tokenPurpose = Buffer.from('mmw private media v1');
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
  const key = createHash('sha256').update(tokenPurpose).update(Buffer.from([0])).update(secret).digest();

  function sign({ organizationId, openid, id }) {
    if (!textIdentifier(organizationId) || !textIdentifier(openid)) throw new TypeError('照片票据身份无效');
    documentId(id);
    const nonce = randomBytes(nonceSize);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize });
    cipher.setAAD(tokenPurpose);
    const plain = JSON.stringify([organizationId, openid, id, now() + lifetime]);
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const ticket = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64url');
    return origin.origin + '/api/v1/media/' + ticket;
  }

  function parseTicket(ticket) {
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
      const parts = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
      if (!Array.isArray(parts) || parts.length !== 4) return null;
      const [organizationId, openid, id, expiresAt] = parts;
      const current = now();
      if (!textIdentifier(organizationId) || !textIdentifier(openid) ||
          !Number.isSafeInteger(expiresAt) || expiresAt <= current || expiresAt > current + lifetime) {
        return null;
      }
      documentId(id);
      return { organizationId, openid, id };
    } catch {
      return null;
    }
  }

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

  async function write({ organizationId, id, buffer }) {
    const mime = imageMime(buffer);
    if (!mime || buffer.length > maxBytes) fail('INVALID_UPLOAD', '图片格式无效或单张超过 8 MB');
    const { folder, target } = await photoPath({ organizationId, id }, true);
    const temporary = path.join(folder, '.' + id + '-' + randomBytes(12).toString('hex'));
    try {
      await writeFile(temporary, buffer, { flag: 'wx', mode: 0o600 });
      // A hard link publishes the complete file atomically without replacing a previous photo.
      await link(temporary, target);
    } finally {
      await unlink(temporary).catch(() => {});
    }
    return { mime };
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
  }

  return { sign, parseTicket, write, resolve, remove };
}

function createMedia({ storage, db, organizationId }) {
  async function claim(tx, actor, ids, linkType, linkId) {
    const uploads = [];
    for (const id of ids) uploads.push(await getDocument(tx, collections.uploads, id));
    for (const upload of uploads) {
      if (!upload || upload.state !== 'ready' || !upload.mime) {
        fail('INVALID_UPLOAD', '有照片尚未上传成功，请重新选择');
      }
      const sameRecord = upload.linkType === linkType && upload.linkId === linkId;
      const ownsUpload = upload.adminUpload
        ? typeof actor.adminUsername === 'string' && upload.adminUpload.username === actor.adminUsername
          && (upload.adminUpload.scope === mealUploadScope
            ? linkType === 'weeklyMenu' || linkType === 'post'
            : linkType === 'feedback' && upload.adminUpload.feedbackId === linkId)
        : actor.openid !== undefined && upload.ownerOpenid === actor.openid;
      if (!sameRecord && (upload.linkId || !ownsUpload)) {
        fail('FORBIDDEN', '没有使用这张照片的权限');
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

  async function read(records, openid, { reader = db, imageUrl = id => sign(id, openid) } = {}) {
    const ids = [...new Set(records.flatMap((record) => record.ids || []))];
    const uploads = new Map();
    for (const id of ids) {
      const row = await getDocument(reader, collections.uploads, id);
      if (row && row.state === 'ready' && row.mime) uploads.set(id, row);
    }
    return records.map((record) => (record.ids || []).filter((id) => {
      const upload = uploads.get(id);
      return upload && upload.linkId === record.id && upload.linkType === record.type;
    }).map((id) => ({ id, url: imageUrl(id) })));
  }

  return { claim, read, sign };
}

module.exports = { createMediaStorage, createMedia, imageMime, mealUploadScope };
