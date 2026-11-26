'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { link, mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { fail } = require('./validation');

const algorithm = 'aes-256-gcm';
const nonceSize = 12;
const tagSize = 16;

function createEncryptedSettings(directory, { defaults, errorCode, label }) {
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
      if (error.code === 'ENOENT') return defaults;
      fail(errorCode, `读取${label}失败。`);
    }
    try {
      const key = await readFile(keyPath);
      const decipher = createDecipheriv(algorithm, key, packed.subarray(0, nonceSize), { authTagLength: tagSize });
      decipher.setAuthTag(packed.subarray(nonceSize, nonceSize + tagSize));
      const stored = JSON.parse(Buffer.concat([decipher.update(packed.subarray(nonceSize + tagSize)), decipher.final()]));
      return { ...defaults, ...stored };
    } catch {
      fail(errorCode, `读取${label}失败。`);
    }
  }

  function update(merge) {
    const result = writes.then(async () => {
      const next = merge(await read());
      try {
        const key = await keyForWrite();
        const nonce = randomBytes(nonceSize);
        const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagSize });
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(next), 'utf8'), cipher.final()]);
        await writeAtomically(settingsPath, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]), rename);
      } catch {
        fail(errorCode, `保存${label}失败。`);
      }
      return next;
    });
    writes = result.catch(() => {});
    return result;
  }

  return { read, update };
}

module.exports = { createEncryptedSettings };
