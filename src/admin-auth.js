'use strict';

const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { allAdminMenuKeys, filterInstitutionMenuKeys } = require('./admin-menus');

const derive = promisify(scrypt);
const hashPattern = /^scrypt:([a-f0-9]{32}):([a-f0-9]{128})$/;
const credentialPattern = /^[A-Za-z0-9_-]{43}$/;
const usernamePattern = /^[a-z0-9_-]{3,64}$/;
const sessionLifetime = 8 * 60 * 60 * 1000;
const loginWindow = 5 * 60 * 1000;

async function hashAdminPassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('管理员密码须为 12–128 个字符。');
  }
  const salt = randomBytes(16);
  return `scrypt:${salt.toString('hex')}:${(await derive(password, salt, 64)).toString('hex')}`;
}

function normalizeAdminUsername(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return usernamePattern.test(normalized) ? normalized : '';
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

  function allowLogin(ip) {
    const time = now();
    sweep(time);
    let item = attempts.get(ip);
    if (!item || item.until <= time) {
      if (attempts.size >= 5000 && !item) return false;
      item = { count: 0, until: time + loginWindow };
      attempts.set(ip, item);
    }
    item.count++;
    return item.count <= 8;
  }

  function key(token) {
    return typeof token === 'string' && credentialPattern.test(token) && createHash('sha256').update(token).digest('hex');
  }

  async function actorFor(session) {
    if (session.username === username) return platform;
    const account = await store.findAdminAccount(session.username);
    if (!account?.active || account.authVersion !== session.authVersion) return null;
    const { organizationIds, menuKeys } = account;
    return { username: account.username, role: 'institution', organizationIds, menuKeys: filterInstitutionMenuKeys(menuKeys) };
  }

  async function login(name, password) {
    const normalized = normalizeAdminUsername(name);
    if (!normalized || typeof password !== 'string' || password.length > 128) return null;
    const isPlatform = normalized === username;
    const account = isPlatform ? null : await store.findAdminAccount(normalized);
    const parts = hashPattern.exec(account?.passwordHash || passwordHash);
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const checked = await derive(password, salt, 64);
    if (!timingSafeEqual(expected, checked) || (!isPlatform && !account?.active)) return null;
    const session = { username: normalized, authVersion: account?.authVersion, expiresAt: now() + sessionLifetime };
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

  return {
    allowLogin,
    login,
    actor,
    logout: (token) => sessions.delete(key(token)),
    username,
    sessionLifetime,
  };
}

module.exports = { createAdminAuth, hashAdminPassword, normalizeAdminUsername };
