'use strict';

const { fail } = require('./validation');
const { hashAdminPassword, normalizeAdminUsername } = require('./admin-auth');
const { institutionAdminMenuKeys, defaultAdminMenuKeys, filterInstitutionMenuKeys } = require('./admin-menus');

const organizationPattern = /^[A-Za-z0-9_-]{1,64}$/;

function accountView(account) {
  const { username, organizationIds, menuKeys, active } = account;
  return { username, role: 'institution', organizationIds, menuKeys: filterInstitutionMenuKeys(menuKeys), active };
}

function accountName(value) {
  const name = normalizeAdminUsername(value);
  if (!name) fail('INVALID_INPUT', '后台账号应包含 3–64 位字母、数字、下划线或连字符');
  return name;
}

function accountForm(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT', '请填写后台账号资料');
  return value;
}

function accountActive(input, fallback) {
  if (!Object.hasOwn(input, 'active')) return fallback;
  if (typeof input.active !== 'boolean') fail('INVALID_INPUT', '账号启用状态格式不正确');
  return input.active;
}

function accountMenuKeys(input, fallback) {
  if (!Object.hasOwn(input, 'menuKeys')) return filterInstitutionMenuKeys(fallback);
  if (!Array.isArray(input.menuKeys) || input.menuKeys.some((key) => !institutionAdminMenuKeys.includes(key))) {
    fail('INVALID_INPUT', '请选择有效的菜单权限');
  }
  return [...new Set(input.menuKeys)];
}

async function passwordHash(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128) {
    fail('INVALID_INPUT', '后台密码须为 12–128 个字符');
  }
  return hashAdminPassword(value);
}

function createAdminAccounts(store, platformUsername) {
  async function organizations(value) {
    if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !organizationPattern.test(id))) {
      fail('INVALID_INPUT', '请选择有效的机构');
    }
    const ids = [...new Set(value)];
    if (!ids.length) return ids;
    const known = new Set((await store.listOrganizations()).map(({ id }) => id));
    if (ids.some((id) => !known.has(id))) fail('INVALID_INPUT', '所选机构不存在，请刷新列表后重试');
    return ids;
  }

  return {
    async listAccounts() {
      return { items: (await store.listAdminAccounts()).map(accountView) };
    },
    async createAccount(input) {
      const data = accountForm(input);
      const username = accountName(data.username);
      if (username === platformUsername) fail('ALREADY_EXISTS', '该账号名已被平台管理员使用');
      const organizationIds = await organizations(data.organizationIds);
      const menuKeys = accountMenuKeys(data, defaultAdminMenuKeys);
      const active = accountActive(data, true);
      const account = await store.createAdminAccount({
        username, passwordHash: await passwordHash(data.password), organizationIds, menuKeys, active,
      });
      if (!account) fail('ALREADY_EXISTS', '后台账号已存在');
      return { account: accountView(account) };
    },
    async updateAccount(name, input) {
      const username = accountName(name);
      if (username === platformUsername) fail('FORBIDDEN', '平台管理员由部署配置管理');
      const data = accountForm(input);
      if (Object.hasOwn(data, 'username') && accountName(data.username) !== username) {
        fail('INVALID_INPUT', '后台登录账号创建后固定');
      }
      const current = await store.findAdminAccount(username);
      if (!current) fail('NOT_FOUND', '后台账号不存在');
      const organizationIds = Object.hasOwn(data, 'organizationIds')
        ? await organizations(data.organizationIds) : current.organizationIds;
      const menuKeys = accountMenuKeys(data, current.menuKeys);
      const active = accountActive(data, current.active);
      const resetPassword = Object.hasOwn(data, 'password');
      const next = await store.updateAdminAccount(username, current.revision, {
        passwordHash: resetPassword ? await passwordHash(data.password) : current.passwordHash,
        organizationIds,
        menuKeys,
        active,
        authVersion: current.authVersion + Number(resetPassword || active !== current.active),
      });
      if (!next) fail('CONFLICT', '后台账号信息已更新，请刷新后重试');
      return { account: accountView(next) };
    },
  };
}

module.exports = { createAdminAccounts };
