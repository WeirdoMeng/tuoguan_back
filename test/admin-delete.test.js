'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const { hashAdminPassword } = require('../src/admin-auth');
const { createAdminRouter } = require('../src/admin-http');
const { collections, getDocument, newId, setDocument } = require('../src/business-database');
const { parentLinkId } = require('../src/enrollment');
const { createHttpApp } = require('../src/http');
const { openStore } = require('../src/store');

test('后台删除教师、学生和家长仅影响当前机构，保留作业并立即收回访问', async (t) => {
  const store = openStore({ filename: ':memory:' });
  t.after(() => store.close());
  for (const id of ['alpha', 'beta']) await store.createOrganization({ id, name: id });
  const alpha = store.scope('alpha');
  const beta = store.scope('beta');
  const teacher = 'test-teacher';
  const parent = 'test-parent';
  const otherParent = 'other-parent';
  const formerParent = 'former-parent';
  const child = newId();
  const sibling = newId();
  const betaChild = newId();
  const approval = newId();
  const pending = newId();
  const assignment = newId();
  const createdAt = Date.now();
  const date = '2030-07-14';

  for (const db of [alpha, beta]) {
    await setDocument(db, collections.accounts, teacher, { role: 'teacher', name: '测试老师', active: true });
    await setDocument(db, collections.accounts, parent, { role: 'parent', active: true });
  }
  await setDocument(alpha, collections.accounts, otherParent, { role: 'parent', active: true });
  await setDocument(alpha, collections.accounts, formerParent, { role: 'parent', active: true });
  for (const [db, id, name] of [[alpha, child, '学生甲'], [alpha, sibling, '学生乙'], [beta, betaChild, '学生丙']]) {
    await setDocument(db, collections.students, id, { name, teacherOpenid: teacher, active: true, createdAt });
    await setDocument(db, collections.parentLinks, parentLinkId(parent, id), {
      parentOpenid: parent, studentId: id, guardian: '测试家长', active: true, createdAt,
    });
  }
  await setDocument(alpha, collections.parentLinks, parentLinkId(otherParent, sibling), {
    parentOpenid: otherParent, studentId: sibling, guardian: '另一家长', active: true, createdAt,
  });
  await setDocument(alpha, collections.parentLinks, parentLinkId(formerParent, sibling), {
    parentOpenid: formerParent, studentId: sibling, guardian: '解除绑定的家长', active: true, createdAt,
  });
  await setDocument(alpha, collections.enrollmentRequests, approval, {
    type: 'parent', openid: otherParent, studentId: child, status: 'approved', createdAt, updatedAt: createdAt,
  });
  await setDocument(alpha, collections.enrollmentRequests, pending, {
    type: 'parent', openid: parent, status: 'pending', createdAt, updatedAt: createdAt,
    student: { name: '待登记孩子', age: 8, school: '测试小学', grade: '二年级' },
    parent: { guardian: '测试家长', contact1: '010-5555-0100' },
  });
  await setDocument(alpha, collections.assignments, assignment, { studentId: child, date, note: '保留的作业', assetIds: [], createdAt });

  const platform = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') };
  const institution = { username: 'fixture-institution', password: randomBytes(24).toString('base64url') };
  const adminRouter = createAdminRouter({
    store, username: platform.username, passwordHash: await hashAdminPassword(platform.password), secure: false, origins: [],
  });
  const app = createHttpApp({ store, wechat: {}, mediaStorage: {}, adminRouter });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  async function request(method, path, { headers = {}, body, status = 200 } = {}) {
    const response = await fetch(origin + path, {
      method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${result.error?.message ?? ''}`);
    assert.equal(result.ok, status === 200);
    return { data: result.data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  async function member(openid, organization) {
    const { token, session } = await store.createSession(openid);
    assert.ok(await store.setSessionOrganization(session.id, organization));
    return { authorization: 'Bearer ' + token, 'x-organization-id': organization };
  }

  function call(headers, action, input = {}, status = 200) {
    return request('POST', '/api/v1/actions', { headers, body: { action, ...input }, status });
  }

  const { cookie: platformCookie } = await request('POST', '/admin-api/session', { body: platform });
  await request('POST', '/admin-api/accounts', {
    headers: { cookie: platformCookie }, body: { ...institution, organizationIds: ['alpha'] },
  });
  const { cookie } = await request('POST', '/admin-api/session', { body: institution });
  const headers = { cookie };
  const directory = '/admin-api/organizations/alpha';
  const teacherHeaders = await member(teacher, 'alpha');
  const parentHeaders = await member(parent, 'alpha');
  const otherHeaders = await member(otherParent, 'alpha');
  const betaHeaders = await member(parent, 'beta');
  await call(teacherHeaders, 'getStudent', { studentId: child });
  await call(parentHeaders, 'getDay', { date, studentId: child });
  for (const path of ['teachers/' + teacher, 'students/' + betaChild, 'parents/' + parent]) {
    await request('DELETE', '/admin-api/organizations/beta/' + path, { headers, status: 403 });
  }

  const { data: teacherResult } = await request('DELETE', directory + '/teachers/' + teacher, { headers });
  assert.equal(teacherResult.teacher.status, 'archived');
  assert.equal(teacherResult.unassignedCount, 2);
  assert.equal((await request('DELETE', directory + '/teachers/' + teacher, { headers })).data.unassignedCount, 0);
  assert.equal((await getDocument(alpha, collections.students, sibling)).teacherOpenid, null);
  assert.equal((await getDocument(beta, collections.students, betaChild)).teacherOpenid, teacher);
  await call(teacherHeaders, 'getStudent', { studentId: child }, 403);
  await request('PATCH', directory + '/teachers/' + teacher, { headers, body: { status: 'active' }, status: 409 });

  const studentPath = directory + '/students/' + child;
  const { data: studentResult } = await request('DELETE', studentPath, { headers });
  assert.equal(studentResult.student.status, 'archived');
  assert.equal((await request('DELETE', studentPath, { headers })).data.student.status, 'archived');
  await request('PATCH', studentPath, { headers, body: { active: true }, status: 409 });
  await call(parentHeaders, 'getDay', { date, studentId: child }, 403);
  await call(parentHeaders, 'getStudent', { studentId: sibling });
  assert.equal((await getDocument(alpha, collections.parentLinks, parentLinkId(parent, child))).active, false);
  assert.equal((await getDocument(alpha, collections.parentLinks, parentLinkId(parent, sibling))).active, true);
  assert.equal((await getDocument(alpha, collections.enrollmentRequests, approval)).status, 'rejected');
  assert.equal((await getDocument(alpha, collections.assignments, assignment)).note, '保留的作业');

  await request('DELETE', directory + '/students/' + sibling + '/parents/' + formerParent, { headers });
  const { data: beforeDelete } = await request('GET', directory, { headers });
  const unbound = beforeDelete.parents.find(({ id }) => id === formerParent);
  assert.deepEqual(unbound.students, []);
  assert.equal(unbound.guardian, '解除绑定的家长');
  await request('DELETE', directory + '/parents/' + formerParent, { headers });
  const parentPath = directory + '/parents/' + parent;
  assert.deepEqual((await request('DELETE', parentPath, { headers })).data, { removed: true, unlinkedCount: 1 });
  assert.deepEqual((await request('DELETE', parentPath, { headers })).data, { removed: true, unlinkedCount: 0 });
  assert.equal((await getDocument(alpha, collections.enrollmentRequests, pending)).status, 'rejected');
  assert.equal((await getDocument(alpha, collections.parentLinks, parentLinkId(parent, sibling))).active, false);
  await call(parentHeaders, 'getStudent', { studentId: sibling }, 403);
  await call(otherHeaders, 'getStudent', { studentId: sibling });
  await call(betaHeaders, 'getStudent', { studentId: betaChild });
  const { data: detail } = await request('GET', directory, { headers });
  assert.deepEqual(detail.parents.map(({ id }) => id), [otherParent]);

  const registrationCode = randomBytes(16).toString('base64url');
  await setDocument(alpha, collections.invites, registrationCode, { kind: 'enrollment', type: 'parent' });
  await setDocument(alpha, collections.config, 'enrollment-parent', { token: registrationCode, enabled: true });
  const student = { name: '学生甲', age: 8, school: '测试小学', grade: '二年级' };
  const registration = { token: registrationCode, type: 'parent', guardianConsent: true, student,
    parent: { guardianName: '测试家长', relationship: '家长', contact1: '13000000001' } };

  await call(parentHeaders, 'enrollmentInspect', { type: 'parent', organizationId: 'alpha' }, 403);
  assert.equal((await call(parentHeaders, 'enrollmentInspect', { token: registrationCode })).data.type, 'parent');
  const { data: reapplied } = await call(parentHeaders, 'enrollmentSubmit', registration);
  assert.equal(reapplied.status, 'pending');
  assert.equal((await call(parentHeaders, 'enrollmentSubmit', registration)).data.requestId, reapplied.requestId);
  assert.equal((await getDocument(alpha, collections.accounts, parent)).active, false);
  await call(parentHeaders, 'getStudent', { studentId: sibling }, 403);
  await call(parentHeaders, 'enrollmentConfirm', { requestId: reapplied.requestId }, 409);

  const reviewPath = directory + '/enrollment-requests/' + reapplied.requestId;
  await request('PATCH', reviewPath, { headers, body: { decision: 'approve', studentId: child }, status: 404 });
  const { data: reapproved } = await request('PATCH', reviewPath, { headers, body: { decision: 'new' } });
  assert.equal(reapproved.status, 'active');
  assert.notEqual(reapproved.studentId, child);
  const restored = await getDocument(alpha, collections.accounts, parent);
  assert.equal(restored.active, true);
  assert.equal(restored.archivedAt, null);
  assert.equal((await getDocument(alpha, collections.parentLinks, parentLinkId(parent, sibling))).active, false);
  await call(parentHeaders, 'getStudent', { studentId: reapproved.studentId });
  await call(parentHeaders, 'getStudent', { studentId: sibling }, 403);

  await request('DELETE', directory + '/students/' + sibling, { headers });
  assert.equal((await getDocument(alpha, collections.accounts, otherParent)).active, true);
  await call(otherHeaders, 'enrollmentInspect', { token: registrationCode });
  assert.equal((await call(otherHeaders, 'enrollmentSubmit', {
    ...registration, student: { ...student, name: '学生乙' },
  })).data.status, 'pending');

  await setDocument(alpha, collections.accounts, formerParent, { role: 'parent', active: false });
  const { token } = await store.createSession(formerParent);
  await call({ authorization: 'Bearer ' + token }, 'enrollmentInspect', { token: registrationCode }, 403);
});
