'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { link, mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { fail } = require('./validation');

const empty = {
  enabled: false, botId: '', accessKeyId: '', secretAccessKey: '', youdaoAppId: '', youdaoAppSecret: '',
  textinAppId: '', textinSecretCode: '',
};
const algorithm = 'aes-256-gcm';
const nonceSize = 12;
const tagSize = 16;

function describe({ enabled, botId, accessKeyId, secretAccessKey, youdaoAppId, youdaoAppSecret,
  textinAppId, textinSecretCode }) {
  return {
    enabled, botId, accessKeyId, secretAccessKey, secretConfigured: Boolean(secretAccessKey),
    youdaoAppId, youdaoAppSecret, hasYoudaoAppSecret: Boolean(youdaoAppSecret),
    textinAppId, textinSecretCode, hasTextinSecretCode: Boolean(textinSecretCode),
  };
}

function field(value, pattern, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !pattern.test(value.trim())) fail('INVALID_INPUT', `${label}格式不正确。`);
  return value.trim();
}

function merge(current, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    (input.enabled !== undefined && typeof input.enabled !== 'boolean')) {
    fail('INVALID_INPUT', '拍照解题配置格式不正确。');
  }
  const botId = field(input.botId, /^\d{0,32}$/, 'Bot ID') ?? current.botId;
  const accessKeyId = field(input.accessKeyId, /^[A-Za-z0-9_-]{0,256}$/, 'Access Key ID') ?? current.accessKeyId;
  const submittedSecret = field(input.secretAccessKey, /^[\x21-\x7e]{0,256}$/, 'Secret Access Key');
  if (!submittedSecret && current.secretAccessKey && accessKeyId !== current.accessKeyId) {
    fail('INVALID_INPUT', '更换 Access Key ID 时，请同时填写新的 Secret Access Key。');
  }
  const secretAccessKey = submittedSecret || current.secretAccessKey;
  const enabled = input.enabled ?? current.enabled;
  if (enabled && (!botId || !accessKeyId || !secretAccessKey)) fail('INVALID_INPUT', '启用前请完整填写 Bot ID 和火山引擎密钥。');

  const youdaoAppId = field(input.youdaoAppId, /^[A-Za-z0-9_-]{0,128}$/, '有道 App ID') ?? current.youdaoAppId;
  const submittedYoudaoSecret = field(input.youdaoAppSecret, /^[\x21-\x7e]{0,256}$/, '有道 App Secret');
  if (submittedYoudaoSecret && !youdaoAppId) fail('INVALID_INPUT', '请填写与有道 App Secret 对应的 App ID。');
  if (youdaoAppId && !submittedYoudaoSecret && (youdaoAppId !== current.youdaoAppId || !current.youdaoAppSecret)) {
    fail('INVALID_INPUT', '请填写与有道 App ID 对应的 App Secret。');
  }
  const youdaoAppSecret = youdaoAppId ? submittedYoudaoSecret || current.youdaoAppSecret : '';

  const textinAppId = field(input.textinAppId, /^[A-Za-z0-9_-]{0,128}$/, '合合 App ID') ?? current.textinAppId;
  const submittedTextinSecret = field(input.textinSecretCode, /^[\x21-\x7e]{0,256}$/, '合合 Secret Code');
  if (submittedTextinSecret && !textinAppId) fail('INVALID_INPUT', '请填写与合合 Secret Code 对应的 App ID。');
  if (textinAppId && !submittedTextinSecret && (textinAppId !== current.textinAppId || !current.textinSecretCode)) {
    fail('INVALID_INPUT', '请填写与合合 App ID 对应的 Secret Code。');
  }
  const textinSecretCode = textinAppId ? submittedTextinSecret || current.textinSecretCode : '';
  return { enabled, botId, accessKeyId, secretAccessKey, youdaoAppId, youdaoAppSecret,
    textinAppId, textinSecretCode };
}

function createPhotoSolvingSettings(dataDirectory) {
  const directory = join(dataDirectory, 'photo-solving');
  const keyPath = join(directory, 'settings.key');
  const settingsPath = join(directory, 'settings.enc');
  let writes = Promise.resolve();

  async function writeAtomically(path, buffer, install) {
    const temporary = path + '.' + randomBytes(12).toString('hex');
    try {
      await writeFile(temporary, buffer, { flag: 'wx', mode: 0o600 });
      await install(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function keyForWrite() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      return await readFile(keyPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await writeAtomically(keyPath, randomBytes(32), link);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return readFile(keyPath);
  }

  async function read() {
    let packed;
    try {
      packed = await readFile(settingsPath);
    } catch (error) {
      if (error.code === 'ENOENT') return empty;
      fail('PHOTO_SOLVING_STORAGE', '读取拍照解题配置失败。');
    }
    try {
      const key = await readFile(keyPath);
      const decipher = createDecipheriv(algorithm, key, packed.subarray(0, nonceSize), { authTagLength: tagSize });
      decipher.setAuthTag(packed.subarray(nonceSize, nonceSize + tagSize));
      const stored = JSON.parse(Buffer.concat([decipher.update(packed.subarray(nonceSize + tagSize)), decipher.final()]));
      return { ...empty, ...stored };
    } catch {
      fail('PHOTO_SOLVING_STORAGE', '读取拍照解题配置失败。');
    }
  }

  async function save(input) {
    const result = writes.then(async () => {
      const next = merge(await read(), input);
      try {
        const key = await keyForWrite();
        const nonce = randomBytes(nonceSize);
        const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagSize });
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(next), 'utf8'), cipher.final()]);
        await writeAtomically(settingsPath, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]), rename);
      } catch {
        fail('PHOTO_SOLVING_STORAGE', '保存拍照解题配置失败。');
      }
      return describe(next);
    });
    writes = result.catch(() => {});
    return result;
  }

  return { describe: async () => describe(await read()), save, read };
}

module.exports = { createPhotoSolvingSettings };
