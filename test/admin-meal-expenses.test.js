'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { hashAdminPassword } = require('../src/admin-auth');
const { createAdminRouter } = require('../src/admin-http');
const { createAdminMealExpenses } = require('../src/admin-meal-expenses');
const { collections, getDocument } = require('../src/business-database');
const { createHttpApp } = require('../src/http');
const { createMediaStorage } = require('../src/media');
const { openStore } = require('../src/store');

const receiptImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwAB/4JNP2UAAAAASUVORK5CYII=', 'base64');
const scope = '/organizations/alpha/meals/expenses';
const miniScope = '/api/v1/meal-expenses';
const firstExpense = {
  date: '2026-11-03', category: 'ingredients', amount: 12580, merchant: '食材 Market', handler: '经手人甲', note: '采购青菜',
  requestId: 'meal-expense-1',
};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-meal-expenses-'));
  const store = openStore({ filename: ':memory:' });
  let clock = Date.parse('2026-10-31T16:01:00.000Z');
  const now = () => clock;
  const credentials = { username: 'fixture-platform', password: randomBytes(24).toString('base64url') };
  const adminOptions = {
    store, username: credentials.username, passwordHash: await hashAdminPassword(credentials.password),
    secure: false, origins: [], now,
  };
  await store.createOrganization({ id: 'alpha', name: '甲机构', ownerOpenid: 'fixture-teacher' });
  await store.createOrganization({ id: 'beta', name: '乙机构', ownerOpenid: 'fixture-teacher' });

  const mediaStorage = createMediaStorage({
    directory, publicOrigin: 'http://127.0.0.1', secret: randomBytes(32), now,
  });
  const adminRouter = createAdminRouter({ ...adminOptions, mediaStorage });
  const app = createHttpApp({ store, wechat: { exchangeCode: async () => 'fixture-teacher' }, mediaStorage, adminRouter, now });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    try {
      await new Promise(resolve => server.close(resolve));
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port;

  function request(method, path, { cookie, token, organization = 'alpha', body, form } = {}) {
    return fetch(address + path, {
      method, body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(token ? { authorization: 'Bearer ' + token, 'x-organization-id': organization } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      signal: AbortSignal.timeout(5000),
    });
  }

  async function call(method, path, { status = 200, ...options } = {}) {
    const response = await request(method, path.startsWith('/api/') ? path : '/admin-api' + path, options);
    const data = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(data));
    assert.equal(data.ok, status === 200);
    return { ...data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  const { cookie: platform } = await call('POST', '/session', { body: credentials });
  async function account(username, menuKeys, organizationIds = ['alpha']) {
    const user = { username, password: randomBytes(24).toString('base64url') };
    await call('POST', '/accounts', { cookie: platform, body: { ...user, organizationIds, menuKeys } });
    const login = async () => (await call('POST', '/session', { body: user })).cookie;
    return { cookie: await login(), login };
  }
  const getImage = (path, cookie) => fetch(address + path, {
    headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(5000),
  });

  function upload(cookie, scopePath = scope, bytes = receiptImage, status = 200, token) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/png' }), 'receipt.png');
    return call('POST', scopePath + '/photos', { cookie, form, status, token });
  }

  return {
    store, platform, account, call, request, upload, getImage, mediaStorage,
    advance: ms => { clock += ms; },
  };
}

test('餐食支出按北京月份、类别和凭证状态汇总，跨页统计及保存重试一致', async t => {
  const { store, platform: cookie, call, upload } = await fixture(t);
  const add = async body => (await call('POST', scope, { cookie, body })).data.expense;
  const { id: receipt } = (await upload(cookie)).data;
  const firstInput = { ...firstExpense, assetIds: [receipt] };
  const first = await add(firstInput);
  assert.equal(first.revision, 1);
  assert.equal(first.createdBy, 'fixture-platform');
  assert.equal((await add(firstInput)).id, first.id);
  await call('POST', scope, { cookie, body: { ...firstInput, amount: 999 }, status: 409 });
  const second = await add({ ...firstExpense, requestId: 'meal-expense-2', date: '2026-11-15', category: 'supplies', amount: 2300 });
  await add({ ...firstExpense, requestId: 'meal-expense-3', date: '2026-10-31', amount: 1000 });
  await call('POST', scope, { cookie, body: { ...firstExpense, requestId: 'amount-too-large', amount: Number.MAX_SAFE_INTEGER }, status: 400 });
  await call('POST', scope, { cookie, body: { ...firstExpense, requestId: 'invalid-fraction', amount: 0.1 }, status: 400 });
  await call('GET', scope + '?month=2026-13', { cookie, status: 400 });
  const { data: result } = await call('GET', scope + '?page=1&pageSize=1', { cookie });
  assert.equal(result.total, 2);
  assert.equal(result.items[0].id, second.id);
  assert.equal(result.hasMore, true);
  assert.equal(result.summary.total, 14880);
  assert.deepEqual(result.summary.categories.find(item => item.category === 'ingredients'), { category: 'ingredients', amount: 12580, count: 1 });
  const { data: filtered } = await call('GET', scope + '?category=ingredients&search=market', { cookie });
  assert.equal(filtered.summary.count, 1);
  assert.equal(filtered.items[0].id, first.id);
  const withProof = (await call('GET', scope + '?receiptStatus=with&pageSize=1', { cookie })).data;
  assert.equal(withProof.total, 1);
  assert.equal(withProof.hasMore, false);
  assert.deepEqual(withProof.items.map(item => item.id), [first.id]);
  assert.equal(withProof.summary.total, firstExpense.amount);
  const withoutProof = (await call('GET', scope + '?receiptStatus=without&search=market', { cookie })).data;
  assert.deepEqual(withoutProof.items.map(item => item.id), [second.id]);
  assert.equal(withoutProof.summary.total, 2300);
  const exportFilter = { month: '2026-11', receiptStatus: 'with' };
  const exported = await createAdminMealExpenses({ store }).exportRecords('alpha', exportFilter, 'fixture-platform');
  assert.equal(exported.filters.receiptStatus, 'with');
  assert.deepEqual(exported.records.map(record => record._id), [first.id]);
  assert.deepEqual(exported.summary, withProof.summary);
  await call('GET', scope + '?receiptStatus=invalid', { cookie, status: 400 });
  const path = scope + '/' + first.id;
  const patch = { revision: first.revision, requestId: 'adjust-expense-1', category: 'other', amount: 15000 };
  const { data: changed } = await call('PATCH', path, { cookie, body: patch });
  assert.equal(changed.expense.revision, 2);
  assert.equal(changed.expense.createdBy, 'fixture-platform');
  assert.equal(changed.expense.updatedBy, changed.expense.createdBy);
  assert.deepEqual((await call('PATCH', path, { cookie, body: patch })).data, changed);
  await call('PATCH', path, { cookie, body: { ...patch, requestId: 'stale-update', amount: 10 }, status: 409 });
  await call('DELETE', path + '?revision=1', { cookie, status: 409 });
  const { data: removed } = await call('DELETE', path + '?revision=2', { cookie });
  assert.deepEqual(removed, { id: first.id, removed: true });
  await call('GET', path, { cookie, status: 404 });
  assert.equal((await call('GET', scope, { cookie })).data.summary.total, 2300);
  assert.equal((await getDocument(store.scope('alpha'), collections.mealExpenses, first.id)).archivedBy, 'fixture-platform');
});

test('小程序餐食费用教师授权、凭证和台账与网页同步，访问按机构校验', async t => {
  const { store, platform, account, call, request, upload } = await fixture(t);
  const teacherPath = '/organizations/alpha/teachers/fixture-teacher';
  const { data: { token } } = await call('POST', '/api/v1/session', { body: { code: 'fixture', organizationId: 'alpha' } });
  const readSession = () => call('POST', '/api/v1/actions', { token, body: { action: 'getSession' } });
  assert.equal((await readSession()).data.teacher.canManageMealExpenses, false);
  const mini = (method, suffix = '', options = {}) => call(method, miniScope + suffix, { token, ...options });
  const grant = (cookie, permission) => call('PATCH', teacherPath, { cookie, body: { canManageMealExpenses: true }, ...permission });
  const personnel = await account('fixture-personnel', ['personnel', 'finance']);
  const meals = await account('fixture-meals', ['meals']);
  const scoped = await account('fixture-personnel-meals', ['personnel', 'meals']);
  assert.equal((await mini('GET', '', { status: 403 })).error.code, 'MEAL_EXPENSES_FORBIDDEN');
  assert.equal((await grant(personnel.cookie, { status: 403 })).error.code, 'MEAL_EXPENSES_FORBIDDEN');
  assert.equal((await grant(meals.cookie, { status: 403 })).error.code, 'MENU_FORBIDDEN');
  await call('PATCH', teacherPath, { cookie: platform, body: { name: '测试教师', canManageFinance: true } });
  assert.equal((await mini('GET', '', { status: 403 })).error.code, 'MEAL_EXPENSES_FORBIDDEN');
  assert.equal((await grant(scoped.cookie)).data.teacher.canManageMealExpenses, true);
  assert.equal((await readSession()).data.teacher.canManageMealExpenses, true);

  const { data: draft } = await upload(null, miniScope, receiptImage, 200, token);
  assert.equal(draft.url, miniScope + '/photos/' + draft.id);
  const webPhoto = '/admin-api' + scope + '/photos/' + draft.id;
  assert.equal((await request('GET', webPhoto, { cookie: platform })).status, 404);
  assert.equal((await request('GET', draft.url, { token })).status, 200);
  await call('POST', scope, { cookie: platform, body: { ...firstExpense, assetIds: [draft.id] }, status: 400 });
  const input = { ...firstExpense, assetIds: [draft.id] };
  const { data: { expense: fromMini } } = await mini('POST', '', { body: input });
  assert.equal(fromMini.createdBy, '测试教师');
  assert.equal((await mini('POST', '', { body: input })).data.expense.id, fromMini.id);
  const { data: { expense: fromWeb } } = await call('POST', scope, { cookie: platform, body: { ...firstExpense, amount: 100 } });
  assert.notEqual(fromWeb.id, fromMini.id);
  assert.equal((await mini('GET', '/' + fromWeb.id)).data.expense.amount, 100);
  const downloaded = await request('GET', webPhoto, { cookie: platform });
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), receiptImage);

  const update = { revision: 1, requestId: 'change-amount', amount: 2200 };
  await mini('PATCH', '/' + fromMini.id, { body: update });
  await call('PATCH', teacherPath, { cookie: platform, body: { name: '改名教师' } });
  assert.equal((await mini('PATCH', '/' + fromMini.id, { body: update })).data.expense.revision, 2);
  const { data: webList } = await call('GET', scope, { cookie: platform });
  assert.equal(webList.summary.total, 2300);
  assert.equal(webList.items.find(item => item.id === fromMini.id).images[0].url, webPhoto);
  const query = '?month=2026-11&search=market&category=ingredients&pageSize=1';
  const filenames = [
    await request('GET', '/admin-api' + scope + '/workbook' + query, { cookie: platform }),
    await request('GET', miniScope + '/workbook' + query, { token }),
  ];
  for (const file of filenames) {
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(file.headers.get('content-disposition'), /attachment.*\.xlsx/);
    assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  }
  await mini('DELETE', '/' + fromWeb.id + '?revision=1');
  await call('GET', scope + '/' + fromWeb.id, { cookie: platform, status: 404 });
  await mini('GET', '', { organization: 'beta', status: 409 });
  const { session: betaSession, token: betaToken } = await store.createSession('fixture-teacher');
  assert.ok(await store.setSessionOrganization(betaSession.id, 'beta'));
  assert.equal((await mini('GET', '', { token: betaToken, organization: 'beta', status: 403 })).error.code, 'MEAL_EXPENSES_FORBIDDEN');
  await call('PATCH', '/organizations/beta/teachers/fixture-teacher', { cookie: platform, body: { canManageMealExpenses: true } });
  await mini('GET', '/' + fromMini.id, { token: betaToken, organization: 'beta', status: 404 });
  assert.equal((await request('GET', draft.url, { token: betaToken, organization: 'beta' })).status, 404);

  await call('PATCH', teacherPath, { cookie: platform, body: { status: 'disabled' } });
  assert.equal((await mini('GET', '/workbook', { status: 403 })).error.code, 'MEAL_EXPENSES_FORBIDDEN');
  await call('PATCH', teacherPath, { cookie: platform, body: { status: 'active', canManageMealExpenses: false } });
  assert.equal((await request('GET', draft.url, { token })).status, 403);
});

test('费用凭证只在同机构餐食权限内流转，临时凭证与小程序和餐食图片隔离', async t => {
  const { store, account, call, upload, getImage, mediaStorage, advance } = await fixture(t);
  const managerAccount = await account('fixture-meal-manager', ['meals']);
  const manager = managerAccount.cookie;
  const { cookie: sameOrg } = await account('fixture-meal-colleague', ['meals']);
  const { cookie: personnel } = await account('fixture-personnel-only', ['personnel']);
  const { cookie: outside } = await account('fixture-meals-beta', ['meals'], ['beta']);
  await call('GET', scope, { status: 401 });
  await call('GET', scope, { cookie: personnel, status: 403 });
  await call('GET', scope, { cookie: outside, status: 403 });
  await call('GET', '/organizations/alpha/records/teachers', { cookie: manager, status: 403 });
  const { data: draft } = await upload(manager);
  assert.equal((await getImage(draft.url, sameOrg)).status, 404);
  assert.equal((await getImage(draft.url, manager)).status, 200);
  await upload(manager, scope, Buffer.concat([receiptImage, Buffer.alloc(2097152)]), 413);
  await call('POST', scope, {
    cookie: sameOrg, body: { ...firstExpense, assetIds: [draft.id] }, status: 400,
  });
  const { data: { expense } } = await call('POST', scope, {
    cookie: manager, body: { ...firstExpense, assetIds: [draft.id] },
  });
  assert.deepEqual(expense.images, [draft]);
  const photo = await getImage(draft.url, sameOrg);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), receiptImage);
  assert.equal((await getImage(draft.url, personnel)).status, 403);
  assert.equal((await getImage(draft.url, outside)).status, 403);
  assert.equal((await getImage('/admin-api/organizations/alpha/meals/photos/' + draft.id, manager)).status, 404);
  assert.equal(await getDocument(store.scope('alpha'), collections.uploads, draft.id), null);
  const appMediaPath = new URL(mediaStorage.sign({ organizationId: 'alpha', openid: 'fixture-teacher', id: draft.id })).pathname;
  assert.equal((await getImage(appMediaPath)).status, 404);
  await call('POST', scope, {
    cookie: manager, body: { ...firstExpense, requestId: 'duplicate-receipt-owner', assetIds: [draft.id] }, status: 400,
  });
  await call('POST', scope, {
    cookie: manager, body: { ...firstExpense, requestId: 'over-five', assetIds: Array(6).fill(draft.id) }, status: 400,
  });
  const { data: withoutReceipt } = await call('PATCH', scope + '/' + expense.id, {
    cookie: manager, body: { revision: expense.revision, assetIds: [] },
  });
  assert.deepEqual(withoutReceipt.expense.images, []);
  assert.equal((await getImage(draft.url, manager)).status, 404);

  const { data: abandoned } = await upload(manager);
  advance(25 * 60 * 60 * 1000);
  const refreshed = await managerAccount.login();
  assert.equal((await getImage(abandoned.url, refreshed)).status, 404);
  await upload(refreshed);
  await assert.rejects(mediaStorage.resolve({ id: abandoned.id, organizationId: 'alpha' }), { code: 'NOT_FOUND' });
});
