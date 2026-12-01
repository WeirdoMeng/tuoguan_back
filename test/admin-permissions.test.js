'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const express = require('express');
const { hashAdminPassword } = require('../src/admin-auth');
const { createAdminRouter } = require('../src/admin-http');
const { createPhotoSolvingSettings } = require('../src/photo-solving-settings');
const { createToolMembershipSettings } = require('../src/tool-membership-settings');
const { collections, newId, setDocument } = require('../src/business-database');
const { openStore } = require('../src/store');

test('机构后台权限按机构和菜单隔离，授权变更和停用对已有会话立即生效', async (t) => {
  const photoSolvingDirectory = await mkdtemp(join(tmpdir(), 'tuoguan-photo-solving-admin-'));
  t.after(() => rm(photoSolvingDirectory, { recursive: true, force: true }));
  const store = openStore({ filename: ':memory:' });
  t.after(() => store.close());
  const platform = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') };
  const institution = { username: 'fixture-institution', password: randomBytes(24).toString('base64url') };
  const wxAppId = 'wx1234567890abcdef';
  const initialPushSettings = {
    notifyToken: 'FixtureToken',
    encodingAesKey: Buffer.alloc(32).toString('base64').slice(0, -1),
  };
  const toolMembershipSettings = createToolMembershipSettings(photoSolvingDirectory, {
    appId: wxAppId, productId: 'legacy-membership', ...initialPushSettings, paymentDisabled: true,
  });
  const app = express();
  app.use('/admin-api', createAdminRouter({
    store, username: platform.username, passwordHash: await hashAdminPassword(platform.password),
    secure: false, origins: [], photoSolvingSettings: createPhotoSolvingSettings(photoSolvingDirectory), toolMembershipSettings,
    securityLogQuery: async () => ({ items: [], nextCursor: null }),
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
    return { data: result.data, cookie: response.headers.get('set-cookie')?.split(';')[0],
      cacheControl: response.headers.get('cache-control') };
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
  await t.test('日志查询沿用超级管理员权限并禁止缓存', async () => {
    await request('GET', '/security-logs', { status: 401 });
    await request('GET', '/security-logs', { cookie: institutionCookie, status: 403 });
    const result = await request('GET', '/security-logs', { cookie: platformCookie });
    assert.deepEqual(result.data, { items: [], nextCursor: null });
    assert.equal(result.cacheControl, 'private, no-store');
  });
  await t.test('会员订单仅向超级管理员开放，并按北京时间筛选、分页汇总', async () => {
    const path = '/tool-membership/orders';
    const auth = { cookie: platformCookie };
    await request('GET', path, { status: 401, code: 'UNAUTHENTICATED' });
    await request('GET', path, { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' });
    assert.deepEqual((await request('GET', path, auth)).data.items, []);
    const orders = store.toolMembershipOrders;
    const dayStart = Date.parse('2026-11-26T00:00:00+08:00');
    const fixtures = [
      { id: 'Tolder', openid: 'buyer-c', createdAt: dayStart - 1, state: 'closed' },
      { id: 'Tfirst', openid: 'buyer-a', createdAt: dayStart, state: 'delivered', paidFen: 3990 },
      { id: 'Tsecond', openid: 'buyer-a', createdAt: dayStart + 1, state: 'awaiting_ack', paidFen: 3990 },
      { id: 'Tthird', openid: 'buyer-b', createdAt: dayStart + 86400000 - 1, state: 'refunded', paidFen: 3900, refundedFen: 750 },
      { id: 'Tfourth', openid: 'buyer-d', createdAt: dayStart + 86400000, state: 'pending' },
    ].map(order => ({ ...order, productId: 'member-fixture', priceFen: 3990, attach: 'internal-fixture-proof' }));
    for (const order of fixtures) assert.equal(await orders.create(order), true);
    for (const order of fixtures.filter(item => item.state !== 'pending')) {
      await orders.settle(order, { state: order.state, paidFen: order.paidFen, refundedFen: order.refundedFen,
        wxOrderId: `WX-${order.id}`, paidAt: order.paidFen ? order.createdAt + 1000 : null }, dayStart + 86401000);
    }

    const options = 'startDate=2026-11-26&endDate=2026-11-26&pageSize=1';
    const { data, cacheControl } = await request('GET', `${path}?${options}`, auth);
    assert.equal(cacheControl, 'private, no-store');
    assert.deepEqual(data, {
      items: [{ id: 'Tthird', openid: 'buyer-b', productId: 'member-fixture', priceFen: 3990, state: 'refunded',
        wxOrderId: 'WX-Tthird', createdAt: fixtures[3].createdAt, paidAt: fixtures[3].createdAt + 1000,
        paidFen: 3900, refundedFen: 750, students: [], teachers: [] }],
      total: 3, page: 1, pageSize: 1,
      summary: { orderCount: 3, paidOrderCount: 3, refundedOrderCount: 1, pendingOrderCount: 0,
        activeMemberCount: 1, grossFen: 11880, refundFen: 750, netFen: 11130, unknownRefundCount: 0 },
    });
    const nextPage = (await request('GET', `${path}?${options}&page=2`, auth)).data;
    assert.equal(nextPage.items[0].id, 'Tsecond');
    assert.deepEqual(nextPage.summary, data.summary);
    const overrun = (await request('GET', `${path}?${options}&page=4`, auth)).data;
    assert.deepEqual(overrun.items, []);
    assert.deepEqual(overrun.summary, data.summary);
    assert.equal((await request('GET', `${path}?pageSize=101`, auth)).data.pageSize, 100);
    assert.equal((await request('GET', `${path}?keyword=wx-tthird&state=refunded`, auth)).data.items[0].id, 'Tthird');
    assert.equal((await request('GET', `${path}?keyword=buyer-a&state=delivered`, auth)).data.total, 1);
    assert.equal((await request('GET', `${path}?keyword=member-fixture`, auth)).data.total, 5);
    assert.equal((await request('GET', `${path}?keyword=%25`, auth)).data.total, 0);
    for (const params of ['page=-1', 'state=paid', 'keyword=x&keyword=y']) {
      await request('GET', `${path}?${params}`, { ...auth, status: 400, code: 'INVALID_INPUT' });
    }
    for (const params of ['startDate=2026-02-29', 'startDate=2026-11-27&endDate=2026-11-26']) {
      await request('GET', `${path}?${params}`, { ...auth, status: 400, code: 'INVALID_DATE' });
    }
  });
  await t.test('会员订单按下单家长显示当前跨机构的学生及其绑定资料', async (t) => {
    const organizationIds = ['orders-alpha', 'orders-beta', 'orders-archived'];
    for (const id of organizationIds) await store.createOrganization({ id, name: id });
    t.after(async () => {
      for (const id of organizationIds) await store.archiveOrganization(id);
    });
    const [alpha, beta, archived] = organizationIds.map(id => store.scope(id));
    const buyer = 'buyer-bound';
    const otherBuyer = 'buyer-another-guardian';
    const fixtures = [buyer, buyer, 'buyer-teacher', 'buyer-disabled', 'buyer-enrollment-only', 'buyer-unbound', otherBuyer];
    for (const [index, openid] of fixtures.entries()) {
      await store.toolMembershipOrders.create({ id: 'Tstudents' + index, openid, productId: 'student-fixture',
        priceFen: 3990, attach: 'fixture-attach', createdAt: index + 1 });
    }
    async function student(db, id, name, fields) {
      await setDocument(db, collections.students, id, { name, active: true, contact1: 'private-fixture-field', ...fields });
    }
    async function link(db, parentOpenid, studentId, id, fields = {}) {
      await setDocument(db, collections.parentLinks, id, { parentOpenid, studentId, active: true, ...fields });
    }
    for (const db of [alpha, beta, archived]) {
      await setDocument(db, collections.accounts, buyer, { role: 'parent' });
      await student(db, 'shared-id', db === alpha ? 'Amy' : db === beta ? 'Chloe' : 'Archived organization child');
      await link(db, buyer, 'shared-id', 'shared-link');
    }
    await setDocument(alpha, collections.accounts, buyer, { role: 'parent', parentProfile: {
      guardianName: '档案家长', relationship: '档案关系', guardian: '档案称呼', contact1: '13100000001', contact2: '13100000002',
    } });
    const latest = { guardianName: '当前家长', relationship: '妈妈', contact1: '13100000101', contact2: '' };
    await link(alpha, buyer, 'shared-id', 'shared-link', { guardianName: '早期姓名', createdAt: 1, updatedAt: 5 });
    await link(alpha, buyer, 'shared-id', 'duplicate-link-z', { guardianName: '旧创建时间姓名', createdAt: 1, updatedAt: 10 });
    await link(alpha, buyer, 'shared-id', 'duplicate-link-a', { guardianName: '旧编号姓名', createdAt: 2, updatedAt: 10 });
    await link(alpha, buyer, 'shared-id', 'duplicate-link-b', { ...latest, createdAt: 2, updatedAt: 10 });
    await link(beta, buyer, 'shared-id', 'shared-link', { guardian: '旧版称呼', contact1: '13100000201' });
    const alternate = { guardianName: '另一家长', relationship: '爸爸', contact1: '13100000301', contact2: '' };
    await setDocument(alpha, collections.accounts, otherBuyer, { role: 'parent' });
    await link(alpha, otherBuyer, 'shared-id', 'other-buyer-link', { ...alternate, createdAt: 20, updatedAt: 25 });
    await student(alpha, 'sibling-id', 'Ben');
    await link(alpha, buyer, 'sibling-id', 'sibling-link', { relationship: '姨妈' });
    await student(alpha, 'inactive-id', 'Inactive child', { active: false });
    await link(alpha, buyer, 'inactive-id', 'inactive-student-link');
    await student(alpha, 'archived-id', 'Archived child', { archivedAt: 1 });
    await link(alpha, buyer, 'archived-id', 'archived-student-link');
    await student(alpha, 'inactive-link-id', 'Inactive link child');
    await link(alpha, buyer, 'inactive-link-id', 'inactive-link', { active: false });
    await student(beta, 'wrong-org-id', 'Child in a different organization');
    await link(alpha, buyer, 'wrong-org-id', 'wrong-org-link');
    await setDocument(alpha, collections.accounts, 'buyer-teacher', { role: 'teacher', active: true, name: '测试教师甲' });
    await setDocument(beta, collections.accounts, 'buyer-teacher', { role: 'teacher', active: true, name: '测试教师乙' });
    await setDocument(archived, collections.accounts, 'buyer-teacher', { role: 'teacher', active: true, name: '停办机构教师' });
    await setDocument(beta, collections.accounts, 'buyer-unbound', { role: 'teacher', active: false, name: '停用教师' });
    await setDocument(alpha, collections.accounts, 'buyer-disabled', { role: 'parent', active: false });
    await setDocument(beta, collections.accounts, 'buyer-disabled', { role: 'parent', archivedAt: 1 });
    await link(alpha, 'buyer-teacher', 'shared-id', 'teacher-link');
    await link(alpha, 'buyer-disabled', 'shared-id', 'disabled-account-link');
    await link(beta, 'buyer-disabled', 'shared-id', 'archived-account-link');
    await setDocument(alpha, collections.enrollmentRequests, 'fixture-pending', {
      type: 'parent', openid: 'buyer-enrollment-only', status: 'pending', studentId: 'shared-id',
    });
    await store.archiveOrganization('orders-archived');

    const path = '/tool-membership/orders?keyword=student-fixture';
    const auth = { cookie: platformCookie };
    await request('GET', path, { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' });
    const data = (await request('GET', path, auth)).data;
    assert.equal(data.total, fixtures.length);
    assert.equal(data.summary.orderCount, fixtures.length);
    const amy = { id: 'shared-id', name: 'Amy', organizationId: 'orders-alpha', organizationName: 'orders-alpha',
      parent: { ...latest, guardian: '' } };
    const ben = { id: 'sibling-id', name: 'Ben', organizationId: 'orders-alpha', organizationName: 'orders-alpha',
      parent: { guardianName: '档案家长', relationship: '姨妈', guardian: '', contact1: '13100000001', contact2: '13100000002' } };
    const chloe = { id: 'shared-id', name: 'Chloe', organizationId: 'orders-beta', organizationName: 'orders-beta',
      parent: { guardianName: '', relationship: '', guardian: '旧版称呼', contact1: '13100000201', contact2: '' } };
    const alternateAmy = { ...amy, parent: { ...alternate, guardian: '' } };
    assert.deepEqual(data.items.map(order => order.students), [[alternateAmy], [], [], [], [], [amy, ben, chloe], [amy, ben, chloe]]);
    const teachers = [
      { name: '测试教师甲', organizationId: 'orders-alpha', organizationName: 'orders-alpha' },
      { name: '测试教师乙', organizationId: 'orders-beta', organizationName: 'orders-beta' },
    ];
    assert.deepEqual(data.items.map(order => order.teachers), [[], [], [], [], teachers, [], []]);

    const search = async (keyword, options = {}) => {
      const query = new URLSearchParams({ keyword, ...options });
      return (await request('GET', '/tool-membership/orders?' + query, auth)).data;
    };
    const expectedOrderIds = ['Tstudents6', 'Tstudents1', 'Tstudents0'];
    assert.deepEqual((await search('测试教师乙')).items.map(order => order.id), ['Tstudents2']);
    for (const keyword of [' aMY ', '13100000']) {
      const firstPage = await search(keyword, { state: 'pending', pageSize: 1 });
      const secondPage = await search(keyword, { state: 'pending', pageSize: 1, page: 2 });
      assert.equal(firstPage.total, expectedOrderIds.length);
      assert.equal(firstPage.summary.pendingOrderCount, expectedOrderIds.length);
      assert.deepEqual(firstPage.summary, secondPage.summary);
      assert.equal(firstPage.items[0].id, expectedOrderIds[0]);
      assert.equal(secondPage.items[0].id, expectedOrderIds[1]);
    }
    for (const keyword of ['当前家长', '档案家长', '旧版称呼', '13100000002', 'Chloe']) {
      assert.deepEqual((await search(keyword)).items.map(order => order.id), expectedOrderIds.slice(1));
    }
    for (const keyword of ['旧编号姓名', 'private-fixture-field', 'Archived organization child', 'Inactive child', 'Inactive link child',
      '停办机构教师', '停用教师']) {
      assert.equal((await search(keyword)).total, 0);
    }
    assert.equal((await search('Amy', { state: 'refunded' })).total, 0);

    await link(alpha, buyer, 'sibling-id', 'sibling-link', { active: false });
    await link(alpha, buyer, 'shared-id', 'duplicate-link-b', { ...latest, relationship: '', createdAt: 2, updatedAt: 20 });
    await student(beta, 'shared-id', 'Chloe updated');
    const refreshed = (await request('GET', path + '&page=7&pageSize=1', auth)).data;
    assert.equal(refreshed.items[0].id, 'Tstudents0');
    assert.deepEqual(refreshed.items[0].students, [
      { ...amy, parent: { ...amy.parent, relationship: '' } }, { ...chloe, name: 'Chloe updated' },
    ]);
    assert.deepEqual(refreshed.summary, data.summary);
    assert.equal((await search('Ben')).total, 0);
    assert.equal((await search('Chloe updated')).total, 2);
  });
  await t.test('超级管理员按机构筛选家长、发放和取消会员资格，付费订单独立', async (t) => {
    const path = '/tool-membership/grants';
    const auth = { cookie: platformCookie };
    const [organizationId, secondOrg] = ['grants-alpha', 'grants-beta'];
    for (const id of [organizationId, secondOrg]) await store.createOrganization({ id, name: id });
    t.after(() => store.archiveOrganization(secondOrg));
    const parentId = 'grant-fixture-parent';
    const paidParent = 'grant-fixture-paid-parent';
    const studentId = newId();
    const parent = { guardianName: '张家长', contact1: '13100000801', contact2: '13100000802' };
    async function bind(org, openid, childId, name, fields = {}) {
      const db = store.scope(org);
      await setDocument(db, collections.accounts, openid, { role: 'parent', ...fields });
      await setDocument(db, collections.students, childId, { name, active: true });
      await setDocument(db, collections.parentLinks, newId(), {
        parentOpenid: openid, studentId: childId, active: true, ...parent, updatedAt: name === '测试明明' ? 2 : 1,
      });
    }
    await bind(organizationId, parentId, studentId, '测试明明');
    await bind(organizationId, parentId, newId(), '测试飞飞');
    await bind(secondOrg, parentId, studentId, '另一机构学生');
    await bind(organizationId, paidParent, newId(), '付费学生');
    await bind(organizationId, 'grant-fixture-disabled-parent', newId(), '无效家长的学生', { active: false });
    const mutation = { ...auth, body: { organizationId, parentId } };
    const parentsQuery = path + '/parents?' + new URLSearchParams({ organizationId, pageSize: '1' });
    for (const [method, route] of [['GET', path], ['GET', parentsQuery], ['POST', path], ['DELETE', path + '/' + newId()]]) {
      await request(method, route, { status: 401, code: 'UNAUTHENTICATED' });
      await request(method, route, { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' });
    }
    await request('GET', path + '/parents', { ...auth, status: 400, code: 'INVALID_INPUT' });
    await request('GET', path + '?page=0', { ...auth, status: 400, code: 'INVALID_INPUT' });
    await request('POST', path, {
      ...auth, body: { organizationId: secondOrg, parentId: paidParent }, status: 404, code: 'NOT_FOUND',
    });
    const firstPage = (await request('GET', parentsQuery, auth)).data;
    const secondPage = (await request('GET', parentsQuery + '&page=2', auth)).data;
    assert.equal(firstPage.total, 2);
    assert.equal(firstPage.hasMore, true);
    assert.equal(secondPage.hasMore, false);
    assert.deepEqual(new Set([firstPage.items[0].id, secondPage.items[0].id]), new Set([parentId, paidParent]));
    const candidate = {
      id: parentId, ...parent, studentNames: ['测试明明', '测试飞飞'], grantActive: false,
    };
    for (const [keyword, expected] of [['13100000802', 2], ['张家长', 2], ['飞飞', 1], ['另一机构学生', 0], ['无效家长', 0]]) {
      const query = new URLSearchParams({ organizationId, keyword });
      const { data } = await request('GET', path + '/parents?' + query, auth);
      assert.equal(data.total, expected, keyword);
      if (expected) assert.deepEqual(data.items.find(item => item.id === parentId), candidate);
    }
    const [first, duplicate] = await Promise.all([request('POST', path, mutation), request('POST', path, mutation)]);
    const issued = first.data;
    assert.deepEqual(duplicate.data, issued);
    const betweenOrgs = { ...auth, body: { organizationId: secondOrg, parentId } };
    assert.deepEqual((await request('POST', path, betweenOrgs)).data, issued);
    assert.deepEqual(issued, {
      id: issued.id, organizationId, organizationName: organizationId, ...parent,
      studentNames: candidate.studentNames, grantedAt: issued.grantedAt,
    });
    assert.equal(Number.isSafeInteger(issued.grantedAt), true);
    assert.equal(await store.hasToolMembership(parentId), true);
    const otherParents = (await request('GET', path + '/parents?organizationId=' + secondOrg, auth)).data;
    assert.equal(otherParents.items[0].grantActive, true);

    const order = { id: 'TgrantPaidFixture', openid: paidParent, productId: 'grant-paid-fixture',
      priceFen: 3990, attach: 'fixture-proof', createdAt: 1 };
    const orders = store.toolMembershipOrders;
    assert.equal(await orders.create(order), true);
    await orders.settle(order, { state: 'delivered', wxOrderId: 'WX-TgrantPaidFixture', paidFen: 3990, paidAt: 2 }, 2);
    const before = await orders.report({});
    const paidGrant = (await request('POST', path, { ...auth, body: { organizationId, parentId: paidParent } })).data;
    const grantList = (await request('GET', path + '?pageSize=1', auth)).data;
    assert.equal(grantList.total, 2);
    assert.equal(grantList.hasMore, true);
    const issuedQuery = new URLSearchParams({ organizationId, keyword: '飞飞' });
    assert.deepEqual((await request('GET', path + '?' + issuedQuery, auth)).data.items, [issued]);
    assert.deepEqual((await request('GET', path + '?organizationId=' + secondOrg, auth)).data.items, []);

    assert.deepEqual((await request('DELETE', path + '/' + paidGrant.id, auth)).data, { id: paidGrant.id });
    assert.equal(await store.hasToolMembership(paidParent), true);
    assert.deepEqual(await orders.report({}), before);
    await store.archiveOrganization(organizationId);
    assert.deepEqual((await request('GET', path, auth)).data.items, [issued]);
    assert.deepEqual((await request('DELETE', path + '/' + issued.id, auth)).data, { id: issued.id });
    assert.equal(await store.hasToolMembership(parentId), false);
    assert.deepEqual((await request('GET', path, auth)).data.items, []);
    const reissued = (await request('POST', path, betweenOrgs)).data;
    assert.notEqual(reissued.id, issued.id);
    assert.deepEqual((await request('DELETE', path + '/' + issued.id, auth)).data, { id: issued.id });
    assert.equal(await store.hasToolMembership(parentId), true);
    assert.deepEqual((await request('GET', path, auth)).data.items, [reissued]);
    await request('DELETE', path + '/' + newId(), { ...auth, status: 404, code: 'NOT_FOUND' });
  });
  await t.test('虚拟支付密钥仅在超级管理员的无缓存配置响应中显示', async () => {
    const path = '/tool-membership/settings';
    const input = {
      appId: wxAppId, offerId: '1000123456', appKey: randomBytes(32).toString('base64url'),
      productId: 'tool_lifetime', priceFen: 2581,
    };
    const notifyToken = 'FixtureUpdatedNotify';
    const encodingAesKey = Buffer.alloc(32, 7).toString('base64').slice(0, -1);
    const pushSettings = { notifyToken, encodingAesKey };
    const cookie = platformCookie;
    assert.equal((await request('GET', path, { status: 401, code: 'UNAUTHENTICATED' })).data, undefined);
    assert.equal((await request('PUT', path, { body: input, status: 401, code: 'UNAUTHENTICATED' })).data, undefined);
    assert.equal((await request('GET', path, { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' })).data, undefined);
    assert.equal((await request('PUT', path, { cookie: institutionCookie, body: input, status: 403, code: 'FORBIDDEN' })).data, undefined);
    assert.deepEqual((await request('GET', path, { cookie })).data, {
      appId: wxAppId, offerId: '', appKey: '', productId: 'legacy-membership', priceFen: 3990,
      ...initialPushSettings,
      hasAppKey: false, hasNotifyToken: true, hasEncodingAesKey: true, paymentAvailable: false,
      rewardPopupEnabled: false, rewardPopupDailyLimit: 1,
    });
    await request('PUT', path, { cookie, body: { ...input, appId: 'wxabcdef1234567890' }, status: 400, code: 'INVALID_INPUT' });
    await request('PUT', path, { cookie, body: { ...input, productId: 'invalid product' }, status: 400, code: 'INVALID_INPUT' });
    for (const priceFen of [0, 25.81, '2581', Number.MAX_SAFE_INTEGER + 1]) {
      await request('PUT', path, { cookie, body: { ...input, priceFen }, status: 400, code: 'INVALID_INPUT' });
    }
    await request('PUT', path, { cookie, body: { ...input, rewardPopupEnabled: 'true' }, status: 400, code: 'INVALID_INPUT' });
    for (const rewardPopupDailyLimit of [-1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
      await request('PUT', path, { cookie, body: { ...input, rewardPopupDailyLimit }, status: 400, code: 'INVALID_INPUT' });
    }
    await request('PUT', path, { cookie, body: { ...input, notifyToken: 'invalid-token' }, status: 400, code: 'INVALID_INPUT' });
    await request('PUT', path, { cookie, body: { ...input, encodingAesKey: 'invalid' }, status: 400, code: 'INVALID_INPUT' });
    const rewardPopup = { rewardPopupEnabled: true, rewardPopupDailyLimit: 3 };
    const { data: saved, cacheControl } = await request('PUT', path, { cookie, body: { ...input, ...pushSettings, ...rewardPopup } });
    assert.equal(cacheControl, 'private, no-store');
    assert.deepEqual(saved, {
      ...input, ...pushSettings, ...rewardPopup, hasAppKey: true, hasNotifyToken: true, hasEncodingAesKey: true, paymentAvailable: false,
    });
    const loaded = await request('GET', path, { cookie });
    assert.equal(loaded.cacheControl, 'private, no-store');
    assert.deepEqual(loaded.data, saved);
    assert.equal((await request('GET', path, { status: 401, code: 'UNAUTHENTICATED' })).data, undefined);
    assert.equal((await request('GET', path, { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' })).data, undefined);
    const unchanged = { appId: wxAppId, offerId: input.offerId, appKey: '' };
    assert.deepEqual((await request('PUT', path, { cookie, body: unchanged })).data, saved);
    assert.deepEqual((await request('PUT', path, { cookie, body: { ...unchanged, notifyToken: '', encodingAesKey: ' ' } })).data, saved);
    await request('PUT', path, { cookie, body: { ...input, offerId: 'new-offer', appKey: '' }, status: 400, code: 'INVALID_INPUT' });
    const persisted = await toolMembershipSettings.read();
    assert.equal(persisted.appKey, input.appKey);
    assert.equal(persisted.notifyToken, notifyToken);
    assert.equal(persisted.encodingAesKey, encodingAesKey);
    const encrypted = await readFile(join(photoSolvingDirectory, 'tool-membership', 'settings.enc'));
    for (const secret of [input.appKey, notifyToken, encodingAesKey]) assert.equal(encrypted.includes(secret), false);
    assert.deepEqual((await request('PUT', path, { cookie, body: { appId: wxAppId, offerId: input.offerId, productId: '' } })).data,
      { ...saved, productId: '' });
    const disabled = { rewardPopupEnabled: false, rewardPopupDailyLimit: 0 };
    const updated = await request('PUT', path, { cookie, body: { ...unchanged, ...disabled } });
    assert.deepEqual(updated.data, { ...saved, productId: '', ...disabled });
    assert.deepEqual((await request('PUT', path, { cookie, body: unchanged })).data, updated.data);
  });
  await t.test('解题服务凭据仅超级管理员可查看和修改', async () => {
    const path = '/tools/photo-solving';
    const input = { enabled: true, botId: '123456789', accessKeyId: 'fixture-ak' };
    const credentials = { ...input, secretAccessKey: randomBytes(24).toString('base64url') };
    await request('GET', path, { status: 401, code: 'UNAUTHENTICATED' });
    await request('GET', path, { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' });
    await request('PUT', path, { cookie: institutionCookie, body: credentials, status: 403, code: 'FORBIDDEN' });
    const cookie = platformCookie;
    await request('PUT', path, { cookie, body: input, status: 400, code: 'INVALID_INPUT' });
    const saved = await request('PUT', path, { cookie, body: credentials });
    assert.deepEqual(saved.data, {
      ...credentials, secretConfigured: true, youdaoAppId: '', youdaoAppSecret: '', hasYoudaoAppSecret: false,
      textinAppId: '', textinSecretCode: '', hasTextinSecretCode: false,
    });
    assert.deepEqual((await request('GET', path, { cookie })).data, saved.data);
    const disabled = await request('PUT', path, { cookie, body: { enabled: false } });
    assert.deepEqual(disabled.data, { ...saved.data, enabled: false });
    assert.equal((await createPhotoSolvingSettings(photoSolvingDirectory).read()).secretAccessKey, credentials.secretAccessKey);

    const youdaoAppId = 'fixture-youdao';
    const youdaoAppSecret = randomBytes(24).toString('base64url');
    await request('PUT', path, { cookie, body: { youdaoAppId }, status: 400, code: 'INVALID_INPUT' });
    await request('PUT', path, { cookie, body: { youdaoAppSecret }, status: 400, code: 'INVALID_INPUT' });
    const youdao = (await request('PUT', path, { cookie, body: { youdaoAppId, youdaoAppSecret } })).data;
    assert.deepEqual(youdao, { ...disabled.data, youdaoAppId, youdaoAppSecret, hasYoudaoAppSecret: true });
    assert.deepEqual((await request('GET', path, { cookie })).data, youdao);
    assert.equal((await request('GET', path, { status: 401, code: 'UNAUTHENTICATED' })).data, undefined);
    assert.equal((await request('GET', path, { cookie: institutionCookie, status: 403, code: 'FORBIDDEN' })).data, undefined);
    assert.deepEqual((await request('PUT', path, { cookie, body: { botId: input.botId, youdaoAppSecret: '' } })).data, youdao);
    assert.equal((await createPhotoSolvingSettings(photoSolvingDirectory).read()).youdaoAppSecret, youdaoAppSecret);
    assert.equal((await readFile(join(photoSolvingDirectory, 'photo-solving', 'settings.enc'))).includes(youdaoAppSecret), false);
    await request('PUT', path, { cookie, body: { youdaoAppId: 'replacement' }, status: 400, code: 'INVALID_INPUT' });
    assert.deepEqual((await request('PUT', path, { cookie, body: { youdaoAppId: '' } })).data, disabled.data);
    assert.equal((await createPhotoSolvingSettings(photoSolvingDirectory).read()).youdaoAppSecret, '');

    const textinAppId = 'fixture-textin';
    const textinSecretCode = randomBytes(24).toString('base64url');
    const textinCredentials = { textinAppId, textinSecretCode };
    await request('PUT', path, { cookie, body: { textinAppId }, status: 400, code: 'INVALID_INPUT' });
    await request('PUT', path, { cookie, body: { textinSecretCode }, status: 400, code: 'INVALID_INPUT' });
    await request('PUT', path, { cookie: institutionCookie, body: textinCredentials, status: 403, code: 'FORBIDDEN' });
    const textin = { ...disabled.data, ...textinCredentials, hasTextinSecretCode: true };
    assert.deepEqual((await request('PUT', path, { cookie, body: textinCredentials })).data, textin);
    assert.deepEqual((await request('GET', path, { cookie })).data, textin);
    assert.deepEqual((await request('PUT', path, { cookie, body: { textinAppId, textinSecretCode: '' } })).data, textin);
    await request('PUT', path, { cookie, body: { textinAppId: 'replacement' }, status: 400, code: 'INVALID_INPUT' });
    const settings = createPhotoSolvingSettings(photoSolvingDirectory);
    const encrypted = join(photoSolvingDirectory, 'photo-solving', 'settings.enc');
    const stored = await settings.read();
    assert.equal(stored.textinSecretCode, textinSecretCode);
    assert.equal((await readFile(encrypted)).includes(textinSecretCode), false);

    // Preserve existing encrypted accounts across removal of the legacy provider setting.
    const key = await readFile(join(photoSolvingDirectory, 'photo-solving', 'settings.key'));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const legacy = { ...stored, handwritingEraseProvider: 'youdao', youdaoAppId, youdaoAppSecret };
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(legacy), 'utf8'), cipher.final()]);
    await writeFile(encrypted, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]));
    const migrated = { ...youdao, ...textinCredentials, hasTextinSecretCode: true };
    assert.deepEqual((await request('GET', path, { cookie })).data, migrated);
    assert.equal((await settings.read()).textinSecretCode, textinSecretCode);

    const replacement = { textinAppId: 'replacement', textinSecretCode: randomBytes(24).toString('base64url') };
    assert.deepEqual((await request('PUT', path, { cookie, body: replacement })).data, {
      ...migrated, ...replacement,
    });
    assert.equal((await settings.read()).textinSecretCode, replacement.textinSecretCode);
    assert.deepEqual((await request('PUT', path, { cookie, body: { textinAppId: '' } })).data, youdao);
    assert.equal((await settings.read()).textinSecretCode, '');
    assert.deepEqual((await request('GET', path, { cookie })).data, youdao);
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
  await t.test('体验版和开发版登记码仅向超级管理员开放', async () => {
    const path = '/organizations/alpha/enrollment-codes/teacher';
    for (const version of ['trial', 'develop']) {
      await request('POST', path, {
        cookie: institutionCookie, body: { operation: 'ensure', version }, status: 403, code: 'FORBIDDEN',
      });
      await request('POST', path, {
        cookie: platformCookie, body: { operation: 'ensure', version }, status: 503, code: 'QR_NOT_CONFIGURED',
      });
    }
    for (const versions of [{ envVersion: 'trial' }, { version: 'trial', envVersion: 'release' }]) {
      await request('POST', path, {
        cookie: institutionCookie, body: { operation: 'ensure', ...versions },
        status: 403, code: 'FORBIDDEN',
      });
    }
    await request('POST', path, {
      cookie: institutionCookie, body: { operation: 'ensure', version: 'release', envVersion: 'trial' },
      status: 503, code: 'QR_NOT_CONFIGURED',
    });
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
    const personnelCounts = { teachers: 2, students: 2, parents: 2 };
    for (const kind of ['teachers', 'students', 'parents', 'requests']) {
      const path = '/organizations/alpha/records/' + kind;
      const first = (await request('GET', path + '?page=1&pageSize=1', auth)).data;
      const second = (await request('GET', path + '?page=2&pageSize=1', auth)).data;
      assert.equal(first.items.length, 1);
      assert.equal(first.hasMore, true);
      assert.equal(second.hasMore, false);
      assert.notDeepEqual(first.items, second.items);
      if (kind !== 'requests') {
        assert.deepEqual(first.counts, personnelCounts);
        assert.deepEqual(second.counts, personnelCounts);
      }
    }
    const filtered = (await request('GET', '/organizations/alpha/records/students?page=1&pageSize=1&search=' + encodeURIComponent('学生乙'), auth)).data;
    assert.deepEqual(filtered.items.map(({ name }) => name), ['学生乙']);
    assert.equal(filtered.total, 1);
    assert.deepEqual(filtered.counts, personnelCounts);
    const options = (await request('GET', '/organizations/alpha/options/teachers?page=1&pageSize=1', auth)).data;
    assert.equal(options.total, 2);
    assert.equal(options.items.length, 1);
    await request('GET', '/organizations/beta/records/students?page=1', denied);
    await request('GET', '/organizations/alpha/records/students?page=0', { ...auth, status: 400, code: 'INVALID_INPUT' });
  });

  await t.test('学生分配情况、状态和归属老师可组合筛选', async () => {
    const db = store.scope('alpha');
    const firstTeacher = newId();
    const secondTeacher = newId();
    const inactiveTeacher = newId();
    await setDocument(db, collections.accounts, firstTeacher, { role: 'teacher', active: true, name: '筛选老师甲' });
    await setDocument(db, collections.accounts, secondTeacher, { role: 'teacher', active: true, name: '筛选老师乙' });
    await setDocument(db, collections.accounts, inactiveTeacher, { role: 'teacher', active: false, name: '已停用老师' });
    const firstStudent = newId();
    const secondStudent = newId();
    const disabledStudent = newId();
    const unassignedStudent = newId();
    const archivedStudent = newId();
    const name = '筛选学生';
    for (const [id, record] of [
      [firstStudent, { active: true, teacherOpenid: firstTeacher }],
      [secondStudent, { active: true, teacherOpenid: secondTeacher }],
      [disabledStudent, { active: false, teacherOpenid: firstTeacher }],
      [unassignedStudent, { active: true, teacherOpenid: inactiveTeacher }],
      [archivedStudent, { active: false, archivedAt: Date.now(), teacherOpenid: firstTeacher }],
    ]) {
      await setDocument(db, collections.students, id, { name, ...record });
    }
    const auth = { cookie: institutionCookie };
    const results = async filters => (await request('GET', '/organizations/alpha/records/students?' +
      new URLSearchParams({ search: name, ...filters }), auth)).data;
    const ids = async filters => (await results(filters)).items.map(({ id }) => id);
    const activeAssigned = await results({ status: 'active', assignment: 'assigned', pageSize: 1 });
    assert.equal(activeAssigned.total, 2);
    assert.equal(activeAssigned.items.length, 1);
    assert.equal(activeAssigned.hasMore, true);
    assert.deepEqual(await ids({ status: 'active', assignment: 'assigned', teacherFilter: firstTeacher }), [firstStudent]);
    assert.deepEqual(await ids({ status: 'disabled', assignment: 'assigned', teacherFilter: firstTeacher }), [disabledStudent]);
    assert.deepEqual(await ids({ status: 'inactive', assignment: 'assigned', teacherFilter: firstTeacher }), [disabledStudent]);
    assert.deepEqual(await ids({ status: 'active', assignment: 'unassigned' }), [unassignedStudent]);
    assert.deepEqual(await ids({ status: 'active', teacherFilter: 'unassigned' }), [unassignedStudent]);
    assert.deepEqual(await ids({ status: 'archived', assignment: 'assigned', teacherFilter: firstTeacher }), [archivedStudent]);
    await request('GET', '/organizations/alpha/records/students?assignment=invalid', { ...auth, status: 400, code: 'INVALID_INPUT' });
  });

  await t.test('家长和审核按机构、类型及关键词组合筛选后分页', async () => {
    const db = store.scope('alpha');
    const student = newId();
    const boundParent = newId();
    const unboundParent = newId();
    await setDocument(db, collections.students, student, { active: true, name: '筛选联调的孩子' });
    await setDocument(db, collections.accounts, boundParent, { role: 'parent', active: true });
    await setDocument(db, collections.accounts, unboundParent, {
      role: 'parent', active: true, parentProfile: { guardian: 'FilterCase 旧家长', contact1: '13100000001' },
    });
    await setDocument(db, collections.parentLinks, newId(), {
      active: true, studentId: student, parentOpenid: boundParent, guardianName: 'FilterCase 家长', contact2: '13100000002',
    });
    const auth = { cookie: institutionCookie };
    const path = '/organizations/alpha/records/';
    const records = async (kind, filters) => (await request('GET', path + kind + '?' + new URLSearchParams(filters), auth)).data;
    const ids = data => data.items.map(({ id }) => id);
    const parents = await records('parents', { search: 'filtercase', page: 1, pageSize: 1 });
    assert.equal(parents.total, 2);
    assert.equal(parents.hasMore, true);
    assert.deepEqual(ids(await records('parents', { search: '联调的孩子', binding: 'bound' })), [boundParent]);
    assert.deepEqual(ids(await records('parents', { search: '00000002', binding: 'unbound' })), []);
    assert.deepEqual(ids(await records('parents', { search: '00000002', binding: 'bound' })), [boundParent]);
    assert.deepEqual(ids(await records('parents', { search: 'filtercase 旧家长', binding: 'unbound' })), [unboundParent]);

    const approved = newId();
    const handled = newId();
    const teacher = newId();
    for (const [id, status, createdAt] of [[approved, 'approved', 1], [handled, 'active', 2]]) {
      await setDocument(db, collections.enrollmentRequests, id, {
        type: 'parent', status, createdAt, student: { name: '筛选联调的孩子' },
        parent: { guardianName: 'FilterCase 家长', contact2: '13100000002' },
      });
    }
    await setDocument(db, collections.enrollmentRequests, teacher, {
      type: 'teacher', status: 'pending', createdAt: 3, teacher: { name: 'FilterCase 教师', phone: '13100000003' },
    });
    const requests = await records('requests', { search: 'filtercase', type: 'parent', page: 1, pageSize: 1 });
    assert.deepEqual(ids(requests), [approved]);
    assert.equal(requests.total, 2);
    assert.deepEqual(requests.statusCounts, { all: 2, pending: 1, handled: 1 });
    const handledPage = await records('requests', { search: '联调的孩子', type: 'parent', status: 'handled' });
    assert.deepEqual(ids(handledPage), [handled]);
    assert.deepEqual(handledPage.statusCounts, requests.statusCounts);
    assert.deepEqual(ids(await records('requests', { search: '00000003', type: 'teacher', status: 'pending' })), [teacher]);
    assert.deepEqual(ids(await records('requests', { search: '00000003', type: 'parent' })), []);
    await request('GET', '/organizations/beta/records/parents?binding=bound', denied);
    await request('GET', '/organizations/beta/records/requests?type=parent', denied);
  });

  await t.test('后台账号按授权机构和状态组合筛选后分页', async () => {
    const auth = { cookie: platformCookie };
    const username = 'fixture-account-filter';
    await request('POST', '/accounts', {
      ...auth, body: { username, password: randomBytes(24).toString('base64url'), organizationIds: ['alpha', 'beta'] },
    });
    await request('PATCH', '/accounts/' + username, { ...auth, body: { active: false } });
    const accountPage = async filters => (await request('GET', '/accounts?' + new URLSearchParams({
      page: 1, pageSize: 1, ...filters,
    }), auth)).data;
    for (const organizationId of ['alpha', 'beta']) {
      const page = await accountPage({ organizationId, status: 'disabled' });
      assert.deepEqual(page.items.map(item => item.username), [username]);
      assert.deepEqual(page.organizationNames, { alpha: 'alpha', beta: 'beta' });
      assert.equal(page.total, 1);
    }
    const enabled = await accountPage({ organizationId: 'alpha', status: 'active' });
    assert.ok(enabled.total >= 2);
    assert.equal(enabled.hasMore, true);
    assert.equal((await accountPage({ organizationId: 'beta', status: 'active' })).total, 0);
    await request('GET', '/accounts?organizationId=alpha&status=active', denied);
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
  assert.deepEqual(directory.data.items, [{ id: 'beta', code: 'beta', name: 'beta' }]);
  assert.deepEqual(directory.data.selected, { id: 'beta', code: 'beta', name: 'beta' });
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
