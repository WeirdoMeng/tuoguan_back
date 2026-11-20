'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { hashAdminPassword } = require('../src/admin-auth');
const { createAdminRouter } = require('../src/admin-http');
const { collections, newId, setDocument } = require('../src/business-database');
const { createHttpApp } = require('../src/http');
const { createMediaStorage } = require('../src/media');
const { openStore } = require('../src/store');

test('平台删除机构保留历史，启动迁移旧库，并撤销该机构全部入口', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-organization-delete-'));
  const filename = join(directory, 'old.sqlite');
  const old = new DatabaseSync(filename);
  try {
    old.exec(`CREATE TABLE organizations (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, owner_openid TEXT NOT NULL
    ) STRICT;`);
    old.prepare('INSERT INTO organizations VALUES (?, ?, ?)').run('alpha', '测试机构甲', '');
  } finally {
    old.close();
  }
  const store = openStore({ filename });
  const server = createServer();
  t.after(async () => {
    try {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await store.createOrganization({ id: 'beta', name: '测试机构乙' });
  const teacher = 'test-organization-teacher';
  const student = newId();
  const requestId = newId();
  const now = Date.now();
  for (const id of ['alpha', 'beta']) {
    await setDocument(store.scope(id), collections.accounts, teacher, { role: 'teacher', active: true });
  }
  await setDocument(store.scope('alpha'), collections.students, student, { name: '历史学生', active: true, teacherOpenid: teacher });
  await setDocument(store.scope('alpha'), collections.enrollmentRequests, requestId, {
    type: 'teacher', openid: teacher, status: 'active', createdAt: now, updatedAt: now,
  });
  const code = randomBytes(16).toString('base64url');
  await setDocument(store.scope('alpha'), collections.invites, code, { type: 'teacher', kind: 'enrollment' });
  await setDocument(store.scope('alpha'), collections.config, 'enrollment-teacher', { token: code, enabled: true });

  const platform = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') };
  const institution = { username: 'fixture-branch', password: randomBytes(24).toString('base64url') };
  const adminRouter = createAdminRouter({
    store, username: platform.username, passwordHash: await hashAdminPassword(platform.password), secure: false, origins: [],
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const mediaStorage = createMediaStorage({ directory: join(directory, 'media'), publicOrigin: origin, secret: randomBytes(32) });
  server.on('request', createHttpApp({ store, wechat: {}, mediaStorage, adminRouter }));

  async function request(method, path, { headers = {}, body, status = 200 } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: { ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body instanceof FormData ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    if (response.headers.get('content-type')?.startsWith('image/')) return {};
    const result = await response.json();
    assert.equal(result.ok, status === 200);
    return { data: result.data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  const { cookie: platformCookie } = await request('POST', '/admin-api/session', { body: platform });
  const platformHeaders = { cookie: platformCookie };
  await request('POST', '/admin-api/accounts', { headers: platformHeaders, body: { ...institution, organizationIds: ['alpha', 'beta'] } });
  const { cookie: institutionCookie } = await request('POST', '/admin-api/session', { body: institution });
  const institutionHeaders = { cookie: institutionCookie };
  const { token, session } = await store.createSession(teacher);
  await store.setSessionOrganization(session.id, 'alpha');
  const alphaHeaders = { authorization: 'Bearer ' + token, 'x-organization-id': 'alpha' };
  const call = (body, status = 200) => request('POST', '/api/v1/actions', { body, headers: alphaHeaders, status });
  const form = new FormData();
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwAB/4JNP2UAAAAASUVORK5CYII=', 'base64');
  form.append('file', new Blob([picture], { type: 'image/png' }), 'fixture.png');
  const { data: photo } = await request('POST', '/api/v1/media', { headers: alphaHeaders, body: form });
  const mediaPath = new URL(photo.url).pathname;

  await call({ action: 'getStudent', studentId: student });
  await request('GET', mediaPath);
  assert.equal((await store.findInviteOrganization(code)).id, 'alpha');
  assert.equal((await store.findEnrollmentOrganization(requestId, teacher)).id, 'alpha');
  await request('DELETE', '/admin-api/organizations/alpha', { headers: institutionHeaders, status: 403 });
  assert.deepEqual((await request('DELETE', '/admin-api/organizations/alpha', { headers: platformHeaders })).data, { removed: true });
  await request('DELETE', '/admin-api/organizations/alpha', { headers: platformHeaders });
  await request('GET', '/admin-api/organizations/alpha', { headers: platformHeaders, status: 404 });
  await request('PATCH', '/admin-api/organizations/alpha', { headers: platformHeaders, body: { name: '无效更名' }, status: 404 });
  await request('POST', '/admin-api/organizations', { headers: platformHeaders, body: { id: 'alpha', name: '重复编号' }, status: 409 });
  const { data: branchSession } = await request('GET', '/admin-api/session', { headers: institutionHeaders });
  assert.deepEqual(branchSession.organizationIds, ['beta']);
  await request('GET', '/admin-api/organizations/beta', { headers: institutionHeaders });
  await request('PATCH', '/admin-api/accounts/' + institution.username, {
    headers: platformHeaders, body: { organizationIds: ['alpha'] }, status: 400,
  });
  const { data: centers } = await request('GET', '/admin-api/organizations', { headers: platformHeaders });
  assert.deepEqual(centers.items.map(({ id }) => id), ['beta']);
  assert.equal((await store.getSession(token)).organizationId, null);
  assert.equal(await store.setSessionOrganization(session.id, 'alpha'), null);
  await call({ action: 'getStudent', studentId: student }, 403);
  await call({ action: 'enrollmentInspect', token: code }, 404);
  await call({ action: 'enrollmentConfirm', requestId }, 404);
  assert.deepEqual((await call({ action: 'enrollmentList' })).data.items, []);
  assert.equal((await call({ action: 'getSession' })).data.organization.id, 'beta');
  await request('GET', mediaPath, { status: 404 });
  await assert.rejects(store.scope('alpha').runTransaction(() => {}), { code: 'NOT_FOUND' });

  const audit = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(typeof audit.prepare('SELECT archived_at FROM organizations WHERE id = ?').get('alpha').archived_at, 'number');
    assert.equal(audit.prepare('SELECT count(*) AS total FROM documents WHERE organization_id = ? AND id = ?').get('alpha', student).total, 1);
  } finally {
    audit.close();
  }
});
