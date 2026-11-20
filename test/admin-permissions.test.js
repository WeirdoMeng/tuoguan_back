'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const express = require('express');
const { hashAdminPassword } = require('../src/admin-auth');
const { createAdminRouter } = require('../src/admin-http');
const { collections, newId, setDocument } = require('../src/business-database');
const { openStore } = require('../src/store');

test('机构后台权限按机构和菜单隔离，授权变更和停用对已有会话立即生效', async (t) => {
  const store = openStore({ filename: ':memory:' });
  t.after(() => store.close());
  const platform = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') };
  const institution = { username: 'fixture-institution', password: randomBytes(24).toString('base64url') };
  const app = express();
  app.use('/admin-api', createAdminRouter({
    store, username: platform.username, passwordHash: await hashAdminPassword(platform.password),
    secure: false, origins: [],
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port + '/admin-api';

  async function request(method, path, { body, cookie, status = 200, code } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const result = await response.json();
    assert.equal(response.status, status, method + ' ' + path);
    assert.equal(result.ok, status === 200);
    if (code) assert.equal(result.error.code, code);
    return { data: result.data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  const { cookie: platformCookie, data: platformSession } = await request('POST', '/session', { body: platform });
  assert.equal(platformSession.role, 'platform');
  assert.deepEqual(platformSession.menuKeys, ['personnel', 'finance', 'meals', 'tools']);
  for (const id of ['alpha', 'beta']) {
    await request('POST', '/organizations', { cookie: platformCookie, body: { id, name: id } });
  }
  const created = await request('POST', '/accounts', {
    cookie: platformCookie, body: { ...institution, organizationIds: ['alpha'] },
  });
  assert.deepEqual(created.data.account, {
    username: institution.username, role: 'institution', organizationIds: ['alpha'], menuKeys: ['personnel'], active: true,
  });
  const noMenu = { username: 'fixture-no-menu', password: randomBytes(24).toString('base64url') };
  const emptyPermissions = await request('POST', '/accounts', {
    cookie: platformCookie, body: { ...noMenu, organizationIds: ['alpha'], menuKeys: [] },
  });
  assert.deepEqual(emptyPermissions.data.account.menuKeys, []);
  const { data: noMenuSession } = await request('POST', '/session', { body: noMenu });
  assert.deepEqual(noMenuSession.menuKeys, []);

  const { cookie: institutionCookie, data: session } = await request('POST', '/session', { body: institution });
  assert.deepEqual(session, {
    username: institution.username, role: 'institution', organizationIds: ['alpha'], menuKeys: ['personnel'],
  });
  const storedInstitution = await store.findAdminAccount(institution.username);
  await store.updateAdminAccount(institution.username, storedInstitution.revision, {
    ...storedInstitution, menuKeys: ['personnel', 'tools'],
  });
  const legacySession = (await request('GET', '/session', { cookie: institutionCookie })).data;
  assert.deepEqual(legacySession.menuKeys, ['personnel']);
  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { menuKeys: ['tools'] }, status: 400, code: 'INVALID_INPUT',
  });
  const list = await request('GET', '/organizations', { cookie: institutionCookie });
  assert.deepEqual(list.data.items.map(({ id }) => id), ['alpha']);
  await request('GET', '/organizations/alpha', { cookie: institutionCookie });
  await t.test('离线后台提示未连接微信发码服务', async () => {
    const path = '/organizations/alpha/enrollment-codes';
    const auth = { cookie: institutionCookie };
    const { data } = await request('GET', path, auth);
    assert.deepEqual(data, {
      items: [
        { type: 'teacher', configured: false, enabled: false },
        { type: 'parent', configured: false, enabled: false },
      ],
      canGenerate: false,
      mode: 'wechat',
    });
    for (const operation of ['ensure', 'enable', 'view', 'rotate']) {
      await request('POST', path + '/teacher', {
        ...auth, body: { operation }, status: 503, code: 'QR_NOT_CONFIGURED',
      });
    }
    assert.deepEqual((await request('GET', path, auth)).data, data);
  });
  const denied = { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' };
  await request('GET', '/organizations/beta', denied);
  await request('GET', '/accounts', denied);
  await request('PATCH', '/accounts/' + institution.username, { ...denied, body: { organizationIds: ['beta'] } });

  await t.test('管理列表在所属机构内全量筛选后分页', async () => {
    const db = store.scope('alpha');
    for (const suffix of ['甲', '乙']) {
      await setDocument(db, collections.accounts, newId(), { role: 'teacher', active: true, name: '教师' + suffix });
      await setDocument(db, collections.accounts, newId(), { role: 'parent', active: true, parentProfile: { guardian: '家长' + suffix } });
      await setDocument(db, collections.students, newId(), { active: true, name: '学生' + suffix });
      await setDocument(db, collections.enrollmentRequests, newId(), {
        type: 'teacher', status: 'pending', teacher: { name: '申请' + suffix }, createdAt: Date.now(),
      });
    }
    const auth = { cookie: institutionCookie };
    const directory = (await request('GET', '/organizations?page=1&pageSize=1&include=beta', auth)).data;
    assert.deepEqual(directory.items.map(({ id }) => id), ['alpha']);
    assert.equal(directory.total, 1);
    assert.equal(directory.selected, undefined);
    const directoryPage = (await request('GET', '/organizations?page=2&pageSize=1&include=alpha', { cookie: platformCookie })).data;
    assert.deepEqual(directoryPage.items.map(({ id }) => id), ['beta']);
    assert.equal(directoryPage.selected.id, 'alpha');
    const accounts = (await request('GET', '/accounts?page=1&pageSize=1', { cookie: platformCookie })).data;
    assert.equal(accounts.items[0].username, institution.username);
    assert.deepEqual(accounts.organizationNames, { alpha: 'alpha' });
    const summary = (await request('GET', '/organizations/alpha?view=summary', auth)).data;
    assert.deepEqual(summary.counts, { teachers: 2, students: 2, parents: 2, requests: 2, unassigned: 2 });
    for (const kind of ['teachers', 'students', 'parents', 'requests']) {
      const path = '/organizations/alpha/records/' + kind;
      const first = (await request('GET', path + '?page=1&pageSize=1', auth)).data;
      const second = (await request('GET', path + '?page=2&pageSize=1', auth)).data;
      assert.equal(first.items.length, 1);
      assert.equal(first.hasMore, true);
      assert.equal(second.hasMore, false);
      assert.notDeepEqual(first.items, second.items);
    }
    const filtered = (await request('GET', '/organizations/alpha/records/students?page=1&pageSize=1&search=' + encodeURIComponent('学生乙'), auth)).data;
    assert.deepEqual(filtered.items.map(({ name }) => name), ['学生乙']);
    assert.equal(filtered.total, 1);
    const options = (await request('GET', '/organizations/alpha/options/teachers?page=1&pageSize=1', auth)).data;
    assert.equal(options.total, 2);
    assert.equal(options.items.length, 1);
    await request('GET', '/organizations/beta/records/students?page=1', denied);
    await request('GET', '/organizations/alpha/records/students?page=0', { ...auth, status: 400, code: 'INVALID_INPUT' });
  });

  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { organizationIds: ['beta'] },
  });
  await request('GET', '/organizations/alpha', denied);
  await request('GET', '/organizations/beta', { cookie: institutionCookie });
  const reassigned = await request('GET', '/session', { cookie: institutionCookie });
  assert.deepEqual(reassigned.data.organizationIds, ['beta']);

  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { menuKeys: ['unknown'] }, status: 400, code: 'INVALID_INPUT',
  });
  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { menuKeys: [] },
  });
  const revoked = await request('GET', '/session', { cookie: institutionCookie });
  assert.deepEqual(revoked.data.menuKeys, []);
  const directory = await request('GET', '/organizations?page=1&pageSize=10&include=beta', { cookie: institutionCookie });
  assert.deepEqual(directory.data.items, [{ id: 'beta', name: 'beta' }]);
  assert.deepEqual(directory.data.selected, { id: 'beta', name: 'beta' });
  const menuDenied = { cookie: institutionCookie, status: 403, code: 'MENU_FORBIDDEN' };
  for (const path of [
    '/organizations/beta?view=summary', '/organizations/beta/records/students',
    '/organizations/beta/options/teachers', '/organizations/beta/enrollment-codes',
    '/organizations/beta/students/' + '0'.repeat(32) + '/homework',
  ]) {
    await request('GET', path, menuDenied);
  }
  await request('PATCH', '/organizations/beta', { ...menuDenied, body: { name: '测试机构' } });
  await request('POST', '/organizations/beta/teachers', { ...menuDenied, body: {} });
  await request('GET', '/organizations/alpha', denied);
  await request('GET', '/organizations/beta', { cookie: platformCookie });
  const listed = await request('GET', '/accounts', { cookie: platformCookie });
  assert.deepEqual(listed.data.items.find(({ username }) => username === institution.username).menuKeys, []);
  await request('GET', '/organizations/beta/finance/stages', {
    cookie: institutionCookie, status: 403, code: 'FINANCE_FORBIDDEN',
  });
  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { menuKeys: ['finance'] },
  });
  await request('GET', '/organizations/beta?view=summary', menuDenied);
  await request('GET', '/organizations/beta/finance/stages', { cookie: institutionCookie });
  await request('GET', '/organizations/alpha/finance/stages', denied);
  const betaMeals = '/organizations/beta/meals';
  const mealsDenied = { cookie: institutionCookie, status: 403, code: 'MEALS_FORBIDDEN' };
  await request('GET', betaMeals + '/weekly-menu?weekStart=2026-11-16', mealsDenied);
  await request('GET', betaMeals + '/expenses?month=2026-11', mealsDenied);
  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { menuKeys: ['meals'] },
  });
  const mealsSession = await request('GET', '/session', { cookie: institutionCookie });
  assert.deepEqual(mealsSession.data.menuKeys, ['meals']);
  await request('GET', betaMeals + '/weekly-menu?weekStart=2026-11-16', { cookie: institutionCookie });
  await request('GET', betaMeals + '/expenses?month=2026-11', { cookie: institutionCookie });
  await request('GET', '/organizations/alpha/meals/expenses?month=2026-11', denied);
  await request('GET', '/organizations/beta?view=summary', menuDenied);
  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { menuKeys: ['personnel'] },
  });
  await request('GET', '/organizations/beta?view=summary', { cookie: institutionCookie });
  await request('GET', betaMeals + '/expenses?month=2026-11', mealsDenied);
  await request('GET', '/organizations/beta/finance/stages', {
    cookie: institutionCookie, status: 403, code: 'FINANCE_FORBIDDEN',
  });

  await request('PATCH', '/accounts/' + institution.username, {
    cookie: platformCookie, body: { active: false },
  });
  await request('GET', '/session', { cookie: institutionCookie, status: 401, code: 'UNAUTHENTICATED' });
  await request('POST', '/session', { body: institution, status: 401, code: 'UNAUTHENTICATED' });
});

test('旧数据库的机构后台账号迁移后保留默认菜单，清空权限后重启仍为空', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-admin-menus-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const filename = join(directory, 'backend.sqlite');
  const legacy = new DatabaseSync(filename);
  try {
    legacy.exec(`
      CREATE TABLE admin_accounts (
        username TEXT PRIMARY KEY NOT NULL,
        password_hash TEXT NOT NULL,
        organization_ids TEXT NOT NULL,
        active INTEGER NOT NULL,
        auth_version INTEGER NOT NULL,
        revision INTEGER NOT NULL
      ) STRICT
    `);
    legacy.prepare('INSERT INTO admin_accounts VALUES (?, ?, ?, ?, ?, ?)')
      .run('legacy-account', 'fixture-password-hash', '[]', 1, 2, 3);
  } finally {
    legacy.close();
  }

  const store = openStore({ filename });
  try {
    const account = await store.findAdminAccount('legacy-account');
    assert.deepEqual(account.menuKeys, ['personnel']);
    assert.deepEqual(account.organizationIds, []);
    assert.equal(account.active, true);
    assert.equal(account.authVersion, 2);
    assert.equal(account.revision, 3);
    await store.updateAdminAccount(account.username, account.revision, { ...account, menuKeys: [] });
  } finally {
    await store.close();
  }
  const reopened = openStore({ filename });
  try {
    assert.deepEqual((await reopened.findAdminAccount('legacy-account')).menuKeys, []);
  } finally {
    await reopened.close();
  }
});
