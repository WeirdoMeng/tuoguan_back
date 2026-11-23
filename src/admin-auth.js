'use strict';

const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { allAdminMenuKeys, filterInstitutionMenuKeys } = require('./admin-menus');
const { fail } = require('./validation');

const derive = promisify(scrypt);
const hashPattern = /^scrypt:([a-f0-9]{32}):([a-f0-9]{128})$/;
const credentialPattern = /^[A-Za-z0-9_-]{43}$/;
const usernamePattern = /^[a-z0-9_-]{3,64}$/;
const sessionLifetime = 8 * 60 * 60 * 1000;
const loginWindow = 5 * 60 * 1000;
const minPasswordLength = 8;
const maxPasswordLength = 128;

function validateAdminPassword(password, label) {
  if (typeof password !== 'string' || password.length < minPasswordLength || password.length > maxPasswordLength) {
    fail('INVALID_INPUT', `${label}须为 ${minPasswordLength}–${maxPasswordLength} 个字符。`);
  }
}

async function hashAdminPassword(password, label = '管理员密码') {
  validateAdminPassword(password, label);
  const salt = randomBytes(16);
  return `scrypt:${salt.toString('hex')}:${(await derive(password, salt, 64)).toString('hex')}`;
}

function normalizeAdminUsername(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return usernamePattern.test(normalized) ? normalized : '';
}

async function matchesPassword(password, hash) {
  const parts = hashPattern.exec(hash);
  if (!parts) return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  return timingSafeEqual(expected, await derive(password, salt, 64));
}

function createAdminAuth({ store, username, passwordHash, now }) {
  username = normalizeAdminUsername(username);
  if (!username || typeof passwordHash !== 'string' || !hashPattern.test(passwordHash)) {
    throw new Error('后台管理员账号或密码哈希格式有误。');
  }
  const platform = { username, role: 'platform', organizationIds: [], menuKeys: allAdminMenuKeys };
  const sessions = new Map();
  const attempts = new Map();
  let sweepAt = 0;

  function sweep(time) {
    if (time < sweepAt) return;
    for (const [id, session] of sessions) if (session.expiresAt <= time) sessions.delete(id);
    for (const [ip, attempt] of attempts) if (attempt.until <= time) attempts.delete(ip);
    sweepAt = time + loginWindow;
  }

  function allowAttempt(identity) {
    const time = now();
    sweep(time);
    let item = attempts.get(identity);
    if (!item || item.until <= time) {
      if (attempts.size >= 5000 && !item) return false;
      item = { count: 0, until: time + loginWindow };
      attempts.set(identity, item);
    }
    item.count++;
    return item.count <= 8;
  }

  function key(token) {
    return typeof token === 'string' && credentialPattern.test(token) && createHash('sha256').update(token).digest('hex');
  }

  async function actorFor(session) {
    if (session.username === username) {
      const credential = await store.findPlatformAdminCredential(username);
      return (credential?.authVersion ?? 0) === session.authVersion ? platform : null;
    }
    const account = await store.findAdminAccount(session.username);
    if (!account?.active || account.authVersion !== session.authVersion) return null;
    const { organizationIds, menuKeys } = account;
    return { username: account.username, role: 'institution', organizationIds, menuKeys: filterInstitutionMenuKeys(menuKeys) };
  }

  async function login(name, password) {
    const normalized = normalizeAdminUsername(name);
    if (!normalized || typeof password !== 'string' || password.length > maxPasswordLength) return null;
    const isPlatform = normalized === username;
    const account = isPlatform ? await store.findPlatformAdminCredential(username) : await store.findAdminAccount(normalized);
    if (!await matchesPassword(password, account?.passwordHash ?? passwordHash) || (!isPlatform && !account?.active)) return null;
    const session = { username: normalized, authVersion: account?.authVersion ?? 0, expiresAt: now() + sessionLifetime };
    const actor = await actorFor(session);
    if (!actor) return null;
    const token = randomBytes(32).toString('base64url');
    sessions.set(key(token), session);
    return { token, actor };
  }

  async function actor(token) {
    const id = key(token);
    const session = sessions.get(id);
    if (!session) return null;
    const current = session.expiresAt > now() ? await actorFor(session) : null;
    if (!current) sessions.delete(id);
    return current;
  }

  async function changePassword(token, input) {
    const { currentPassword, newPassword } = input ?? {};
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > maxPasswordLength) {
      fail('INVALID_INPUT', '请填写当前密码。');
    }
    validateAdminPassword(newPassword, '新密码');
    const id = key(token);
    const session = sessions.get(id);
    if (!session || session.expiresAt <= now()) fail('UNAUTHENTICATED', '请先登录管理后台。');
    if (!allowAttempt('password:' + session.username)) fail('RATE_LIMITED', '尝试次数过多，请稍后再修改密码。');

    const isPlatform = session.username === username;
    const account = isPlatform ? await store.findPlatformAdminCredential(username) : await store.findAdminAccount(session.username);
    if ((!isPlatform && !account?.active) || (account?.authVersion ?? 0) !== session.authVersion) {
      fail('UNAUTHENTICATED', '请重新登录管理后台。');
    }
    if (!await matchesPassword(currentPassword, account?.passwordHash ?? passwordHash)) {
      fail('INVALID_CURRENT_PASSWORD', '当前密码不正确。');
    }
    const nextHash = await hashAdminPassword(newPassword);
    if (sessions.get(id) !== session || session.expiresAt <= now()) fail('UNAUTHENTICATED', '请重新登录管理后台。');
    const updated = isPlatform
      ? await store.updatePlatformAdminPassword(username, session.authVersion, nextHash)
      : await store.updateAdminAccount(session.username, account.revision, {
        ...account, passwordHash: nextHash, authVersion: account.authVersion + 1,
      });
    if (!updated) fail('CONFLICT', '账号信息已更新，请重试。');
    sessions.delete(id);
  }

  return {
    allowLogin: (ip) => allowAttempt('login:' + ip),
    login,
    actor,
    changePassword,
    logout: (token) => sessions.delete(key(token)),
    username,
    sessionLifetime,
  };
}

module.exports = { createAdminAuth, hashAdminPassword, normalizeAdminUsername };
