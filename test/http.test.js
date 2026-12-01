'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { toBuffer } = require('qrcode');
const { createCanvas } = require('@napi-rs/canvas');
const { hashAdminPassword } = require('../src/admin-auth');
const { createAdminData } = require('../src/admin-data');
const { createAdminRouter } = require('../src/admin-http');
const { createHttpApp } = require('../src/http');
const { createMediaStorage } = require('../src/media');
const { openStore } = require('../src/store');
const { studentTeacherAssignment } = require('../src/student-teachers');
const { createEnrollment } = require('../src/enrollment');
const { WeChatError } = require('../src/wechat');
const { createPhotoSolving } = require('../src/photo-solving');
const { createSecurityLog, accountReference } = require('../src/security-log');
const { createSecurityLogQuery } = require('../src/security-log-query');
const { localQrCode, registrationQrConfig } = require('../scripts/local-registration-qr');

const alpha = { id: 'alpha-center', name: '青蓝托管', ownerOpenid: 'fixture-owner-alpha' };
const beta = { id: 'beta-center', name: '海蓝托管', ownerOpenid: 'fixture-owner-beta' };
const student = {
  name: '测试学生', age: 8, school: '测试学校', grade: '二年级',
  contact1: '13000000100', contact2: '13000000200', guardian: '测试家长',
};
const futureDay = '2030-07-14';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwAB/4JNP2UAAAAASUVORK5CYII=',
  'base64'
);
const gif = Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64');

function memberOrganization({ id, name }) {
  return { id, name };
}

function accepted(result) {
  assert.equal(result.response.status, 200, JSON.stringify(result.body.error));
  assert.equal(result.body.ok, true);
  return result.body.data;
}

function rejected(result, status, code) {
  assert.equal(result.response.status, status, JSON.stringify(result.body));
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error.code, code);
  assert.equal(Object.hasOwn(result.body, 'data'), false);
}

async function fixture(t, { withAdmin = false, withAudit = false, adminQrConfig, photoSolving } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-http-'));
  const filename = join(directory, 'backend.sqlite');
  const server = createServer();
  const unhandled = [];
  let currentTime = Date.UTC(2026, 10, 19);
  const now = () => currentTime;
  let store;
  t.after(async () => {
    try {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      if (store) await store.close();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
    assert.deepEqual(unhandled, []);
  });
  store = openStore({ filename, now });
  await store.createOrganization(alpha);
  await store.createOrganization(beta);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const origin = 'http://127.0.0.1:' + server.address().port;

  let loginSequence = 0;
  const issuedCodes = new Map();
  const tokenOwners = new Map();
  const qrRequests = [];
  const wechat = {
    async exchangeCode(code) {
      const openid = issuedCodes.get(code);
      if (!openid) throw new WeChatError('WECHAT_LOGIN', '无效的测试登录凭证');
      issuedCodes.delete(code);
      return openid;
    },
    async qrCode(scene, envVersion) {
      qrRequests.push({ scene, envVersion });
      return { imageBase64: png.toString('base64'), imageMime: 'image/png' };
    },
  };
  const mediaStorage = createMediaStorage({
    directory: join(directory, 'private-media'),
    publicOrigin: origin,
    secret: randomBytes(32),
    now,
  });
  const adminLogin = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') };
  const passwordHash = withAdmin || adminQrConfig ? await hashAdminPassword(adminLogin.password) : null;
  const logDirectory = join(directory, 'security-logs');
  const auditKey = withAudit ? randomBytes(32) : undefined;
  const securityLog = withAudit ? createSecurityLog({ directory: logDirectory, key: auditKey, publicOrigin: origin, now }) : undefined;
  const securityLogQuery = withAudit ? createSecurityLogQuery({ directory: logDirectory, key: auditKey, now }) : undefined;
  function attachApp() {
    const adminRouter = passwordHash ? createAdminRouter({
      store, username: adminLogin.username, passwordHash, secure: false, origins: [],
      mediaStorage, now, ...(adminQrConfig || { qrCode: wechat.qrCode }),
      securityLogQuery, securityLogKey: auditKey,
    }) : undefined;
    server.on('request', createHttpApp({ store, wechat, mediaStorage, adminRouter, photoSolving, securityLog, now, onError: (error) => unhandled.push(error) }));
  }
  attachApp();

  async function reopenStore() {
    await store.close();
    store = openStore({ filename, now });
    server.removeAllListeners('request');
    attachApp();
  }

  async function post(path, body, token, organizationId) {
    const headers = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (organizationId) headers['x-organization-id'] = organizationId;
    if (!(body instanceof FormData)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await fetch(origin + path, {
      method: 'POST', headers, body, signal: AbortSignal.timeout(5000),
    });
    return { response, body: await response.json() };
  }

  async function login(openid, requested = {}) {
    const code = 'fixture-code-' + ++loginSequence;
    issuedCodes.set(code, openid);
    const { token } = accepted(await post('/api/v1/session', { code, ...requested }));
    assert.match(token, /^[a-zA-Z0-9_-]{43}$/);
    tokenOwners.set(token, openid);
    return token;
  }

  function call(token, action, params = {}, organizationId) {
    return post('/api/v1/actions', { action, ...params }, token, organizationId);
  }

  async function good(token, action, params, organizationId) {
    return accepted(await call(token, action, params, organizationId));
  }

  function owner(organization = alpha) {
    return login(organization.ownerOpenid, { organizationId: organization.id });
  }

  async function enrollment(organizationId) {
    return createEnrollment({
      db: store.scope(organizationId), organization: await store.findOrganization(organizationId), qrCode: wechat.qrCode, now,
    });
  }

  function assign(organizationId, studentId, teacher, { legacy = false } = {}) {
    const teacherOpenid = tokenOwners.get(teacher);
    return store.scope(organizationId).collection('mmw_students').doc(studentId)
      .update({ data: legacy ? { teacherOpenids: null, teacherOpenid } : studentTeacherAssignment([teacherOpenid]) });
  }

  function archive(organizationId, studentId) {
    return store.scope(organizationId).collection('mmw_students').doc(studentId)
      .update({ data: { active: false } });
  }

  async function joinOrganization(assignedTeacher, recipient, organizationId, type, fields = student) {
    const registration = await enrollment(organizationId);
    const { token } = await registration.configureCode(type, { operation: 'view', envVersion: 'trial' });
    const input = type === 'parent' ? { student: fields, parent: fields, guardianConsent: true }
      : { teacher: { name: '测试老师', phone: '13000000100' } };
    const result = await good(recipient, 'enrollmentSubmit', { token, type, ...input });
    assert.equal(result.status, 'pending');
    const reviewed = await registration.resolveRequest(result.requestId, { decision: type === 'parent' ? 'new' : 'approve' });
    if (type === 'parent') await assign(organizationId, reviewed.studentId, assignedTeacher);
    return good(recipient, 'selectOrganization', { organizationId });
  }

  function upload(token, organizationId, bytes = png, mime = 'image/png') {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime }), 'fixture-image.png');
    return post('/api/v1/media', form, token, organizationId);
  }

  function get(path) {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    return fetch(url, { signal: AbortSignal.timeout(5000) });
  }

  async function adminFetch(method, path, body, cookie) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined && !(body instanceof FormData)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return fetch(origin + '/admin-api' + path, {
      method, headers, body, signal: AbortSignal.timeout(5000),
    });
  }

  async function financeFetch(method, path, token, organizationId, body) {
    const headers = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (organizationId) headers['x-organization-id'] = organizationId;
    if (body !== undefined && !(body instanceof FormData)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return fetch(origin + '/api/v1/finance' + path, { method, headers, body, signal: AbortSignal.timeout(5000) });
  }

  async function adminRequest(method, path, body, cookie) {
    const response = await adminFetch(method, path, body, cookie);
    return { response, body: await response.json() };
  }

  return {
    post, login, call, good, owner, enrollment, assign, archive, joinOrganization, upload, get, qrRequests, now,
    adminLogin, adminRequest, adminFetch, financeFetch, reopenStore, auditKey,
    admin: createAdminData(store, { now, qrCode: wechat.qrCode }),
    scope: (id) => store.scope(id),
    advance(ms) { currentTime += ms; },
  };
}

async function expectImage(f, url, bytes, mime) {
  const response = await f.get(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), mime);
  assert.match(response.headers.get('cache-control'), /\bno-store\b/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
}

async function expectMissingImage(f, url) {
  const response = await f.get(url);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'NOT_FOUND');
}

test('超级管理员可自助改密，原会话失效且服务重启后保留新密码', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const signIn = password => f.adminRequest('POST', '/session', { username: f.adminLogin.username, password });
  const sessionCookie = async password => {
    const login = await signIn(password);
    assert.equal(accepted(login).role, 'platform');
    return login.response.headers.get('set-cookie').split(';', 1)[0];
  };
  const first = await sessionCookie(f.adminLogin.password);
  const second = await sessionCookie(f.adminLogin.password);
  const change = (currentPassword, newPassword, cookie) =>
    f.adminRequest('PATCH', '/session/password', { currentPassword, newPassword }, cookie);
  const replacement = randomBytes(6).toString('base64url');

  rejected(await change(f.adminLogin.password, replacement), 401, 'UNAUTHENTICATED');
  rejected(await change(randomBytes(24).toString('base64url'), replacement, first), 400, 'INVALID_CURRENT_PASSWORD');
  for (const invalid of ['x'.repeat(7), 'x'.repeat(129)]) {
    rejected(await change(f.adminLogin.password, invalid, first), 400, 'INVALID_INPUT');
  }
  assert.equal(accepted(await f.adminRequest('GET', '/session', undefined, first)).role, 'platform');

  const changed = await change(f.adminLogin.password, replacement, first);
  assert.equal(accepted(changed), null);
  assert.match(changed.response.headers.get('set-cookie') || '', /^tuoguan_admin_session=;/);
  for (const cookie of [first, second]) {
    rejected(await f.adminRequest('GET', '/session', undefined, cookie), 401, 'UNAUTHENTICATED');
  }
  rejected(await signIn(f.adminLogin.password), 401, 'UNAUTHENTICATED');
  accepted(await f.adminRequest('GET', '/accounts', undefined, await sessionCookie(replacement)));

  await f.reopenStore();
  rejected(await signIn(f.adminLogin.password), 401, 'UNAUTHENTICATED');
  accepted(await f.adminRequest('GET', '/accounts', undefined, await sessionCookie(replacement)));
});

test('机构管理员可自助改密，超级管理员可单独重置该账号密码', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const newPassword = () => randomBytes(6).toString('base64url');
  const login = credentials => f.adminRequest('POST', '/session', credentials);
  const sessionCookie = async credentials => {
    const response = await login(credentials);
    accepted(response);
    return response.response.headers.get('set-cookie').split(';', 1)[0];
  };
  const superCookie = await sessionCookie(f.adminLogin);
  const manager = { username: 'fixture-finance-admin', password: newPassword() };
  const peer = { username: 'fixture-peer-admin', password: newPassword() };
  const managerSettings = {
    ...manager, organizationIds: [alpha.id], menuKeys: ['finance'],
  };
  rejected(await f.adminRequest('POST', '/accounts', {
    ...managerSettings, password: 'x'.repeat(7),
  }, superCookie), 400, 'INVALID_INPUT');
  accepted(await f.adminRequest('POST', '/accounts', managerSettings, superCookie));
  accepted(await f.adminRequest('POST', '/accounts', { ...peer, organizationIds: [beta.id] }, superCookie));
  const first = await sessionCookie(manager);
  const second = await sessionCookie(manager);
  const peerCookie = await sessionCookie(peer);
  const reset = (username, password, cookie) => f.adminRequest('PATCH', '/accounts/' + username, { password }, cookie);
  const actor = { username: manager.username, role: 'institution', organizationIds: [alpha.id], menuKeys: ['finance'] };

  rejected(await reset(peer.username, newPassword(), first), 403, 'FORBIDDEN');
  rejected(await reset(f.adminLogin.username, newPassword(), first), 403, 'FORBIDDEN');
  rejected(await reset(f.adminLogin.username, newPassword(), superCookie), 403, 'FORBIDDEN');
  rejected(await f.adminRequest('PATCH', '/session/password', {
    currentPassword: manager.password, newPassword: 'x'.repeat(7),
  }, first), 400, 'INVALID_INPUT');

  const replacement = newPassword();
  const changed = await f.adminRequest('PATCH', '/session/password', {
    currentPassword: manager.password, newPassword: replacement,
  }, first);
  assert.equal(accepted(changed), null);
  assert.match(changed.response.headers.get('set-cookie') || '', /^tuoguan_admin_session=;/);
  for (const cookie of [first, second]) {
    rejected(await f.adminRequest('GET', '/session', undefined, cookie), 401, 'UNAUTHENTICATED');
  }
  rejected(await login(manager), 401, 'UNAUTHENTICATED');
  const changedCookie = await sessionCookie({ ...manager, password: replacement });
  assert.deepEqual(accepted(await f.adminRequest('GET', '/session', undefined, changedCookie)), actor);

  const resetPassword = newPassword();
  rejected(await reset(manager.username, 'x'.repeat(7), superCookie), 400, 'INVALID_INPUT');
  assert.deepEqual(accepted(await reset(manager.username, resetPassword, superCookie)).account, { ...actor, active: true });
  rejected(await f.adminRequest('GET', '/session', undefined, changedCookie), 401, 'UNAUTHENTICATED');
  rejected(await login({ ...manager, password: replacement }), 401, 'UNAUTHENTICATED');
  const resetCookie = await sessionCookie({ ...manager, password: resetPassword });
  assert.deepEqual(accepted(await f.adminRequest('GET', '/session', undefined, resetCookie)), actor);
  rejected(await f.adminRequest('GET', '/organizations/' + beta.id, undefined, resetCookie), 403, 'FORBIDDEN');
  rejected(await f.adminRequest('GET', '/organizations/' + alpha.id + '/records/students', undefined, resetCookie), 403, 'MENU_FORBIDDEN');
  assert.equal(accepted(await f.adminRequest('GET', '/session', undefined, peerCookie)).username, peer.username);
  assert.equal(accepted(await f.adminRequest('GET', '/session', undefined, superCookie)).role, 'platform');
});

test('微信身份可信，固定码登记经审核，父母和兄弟姐妹按学生隔离', async (t) => {
  const f = await fixture(t);
  const health = await f.get('/healthz');
  assert.deepEqual(await health.json(), { ok: true, data: { status: 'ready' } });
  rejected(await f.call(null, 'getSession'), 401, 'UNAUTHENTICATED');
  rejected(await f.post('/api/v1/session', { code: 'fixture-code-unknown', openid: alpha.ownerOpenid }), 400, 'WECHAT_LOGIN');

  const formerOwner = await f.owner();
  const teacher = await f.login('fixture-teacher', { openid: alpha.ownerOpenid, role: 'owner', organizationId: alpha.id });
  assert.deepEqual(await f.good(teacher, 'getSession'), {
    role: 'guest', student: null, students: [], organization: null, toolsEnabled: true,
  });
  assert.equal((await f.good(formerOwner, 'getSession')).role, 'teacher');
  const enrollment = await f.enrollment(alpha.id);
  assert.equal((await enrollment.codes()).canGenerate, true);
  const { teacher: draft } = await f.admin.addTeacher(alpha.id, { name: '机构预建教师', phone: '13000000101' });
  const { teacher: externalDraft } = await f.admin.addTeacher(beta.id, { name: '另一机构教师', phone: '13000000102' });
  assert.equal(draft.status, 'unbound');
  assert.equal(draft.active, false);
  await assert.rejects(f.admin.updateTeacher(alpha.id, draft.openid, { status: 'active' }), { code: 'CONFLICT' });
  const teacherCode = await enrollment.configureCode('teacher', { operation: 'view', envVersion: 'trial' });
  assert.deepEqual(f.qrRequests[0], { scene: teacherCode.token, envVersion: 'trial' });
  assert.equal(teacherCode.imageMime, 'image/png');
  assert.deepEqual(Buffer.from(teacherCode.imageBase64, 'base64'), png);
  assert.equal((await enrollment.configureCode('teacher', { operation: 'view' })).token, teacherCode.token);
  assert.deepEqual(await f.good(teacher, 'enrollmentInspect', { token: teacherCode.token }), {
    type: 'teacher', organization: memberOrganization(alpha),
  });
  const teacherForm = { token: teacherCode.token, type: 'teacher', teacher: { name: '测试教师', phone: '13000000100' } };
  rejected(await f.call(teacher, 'enrollmentSubmit', {
    ...teacherForm, teacher: { ...teacherForm.teacher, phone: '010-5555-0100' },
  }), 400, 'INVALID_INPUT');
  const teacherRequest = await f.good(teacher, 'enrollmentSubmit', teacherForm);
  assert.equal(teacherRequest.status, 'pending');
  assert.equal((await f.good(teacher, 'enrollmentSubmit', teacherForm)).requestId, teacherRequest.requestId);
  assert.equal((await f.good(teacher, 'getSession')).role, 'guest');
  await assert.rejects(enrollment.resolveRequest(teacherRequest.requestId, {
    decision: 'approve', teacherId: externalDraft.openid,
  }), { code: 'CONFLICT' });
  assert.equal((await enrollment.resolveRequest(teacherRequest.requestId, {
    decision: 'approve', teacherId: draft.openid,
  })).status, 'active');
  const teacherSession = await f.good(teacher, 'getSession');
  assert.equal(teacherSession.role, 'teacher');
  assert.deepEqual(teacherSession.teacher, {
    name: draft.name, phone: draft.phone, canReviewEnrollment: false, canManageFinance: false, canManageMealExpenses: false,
  });
  const { teachers } = await f.admin.getOrganization(alpha.id);
  assert.deepEqual(teachers.filter((item) => item.name === draft.name).map(({ openid, status }) => ({ openid, status })),
    [{ openid: 'fixture-teacher', status: 'active' }]);

  const { token } = await enrollment.configureCode('parent', { operation: 'view' });
  const [primary, secondary, unrelated] = await Promise.all([
    f.login('fixture-parent-one'), f.login('fixture-parent-two'), f.login('fixture-stranger'),
  ]);
  const form = { token, type: 'parent', student, parent: student };
  rejected(await f.call(primary, 'enrollmentSubmit', form), 400, 'CONSENT_REQUIRED');
  rejected(await f.call(primary, 'enrollmentSubmit', {
    ...form, guardianConsent: true, parent: { ...student, contact2: '12345678901' },
  }), 400, 'INVALID_INPUT');
  rejected(await f.call(teacher, 'enrollmentSubmit', { ...form, guardianConsent: true }), 409, 'ALREADY_BOUND');
  const candidate = await f.good(primary, 'enrollmentSubmit', { ...form, guardianConsent: true });
  assert.equal(candidate.status, 'pending');
  assert.equal(candidate.student, undefined);
  rejected(await f.call(primary, 'listPosts', { type: 'meal' }, alpha.id), 403, 'NOT_BOUND');
  const created = await enrollment.resolveRequest(candidate.requestId, { decision: 'new' });
  const first = (await f.good(primary, 'getSession')).student;
  assert.deepEqual(first, { id: created.studentId, ...student });
  rejected(await f.call(primary, 'saveProfile', {
    studentId: first.id, parent: { ...student, contact1: '+8613000000100' },
  }, alpha.id), 400, 'INVALID_INPUT');
  assert.deepEqual(await f.good(formerOwner, 'listStudents', {}, alpha.id), { items: [first] });
  assert.deepEqual(await f.good(teacher, 'listStudents', {}, alpha.id), { items: [first] });
  await f.assign(alpha.id, first.id, teacher);

  const secondRequest = await f.good(secondary, 'enrollmentSubmit', { ...form,
    guardianConsent: true, parent: { ...student, guardian: '另一位监护人', contact1: '13000000300' },
  });
  assert.deepEqual((await f.good(secondary, 'enrollmentList')).items.map(({ status, student: child }) => ({ status, child })),
    [{ status: 'pending', child: undefined }]);
  assert.deepEqual((await enrollment.listRequests()).items.find(({ id }) => id === secondRequest.requestId)
    .candidates.map(({ id }) => id), [first.id]);
  const reviewed = await enrollment.resolveRequest(secondRequest.requestId, { decision: 'approve', studentId: first.id });
  assert.equal(reviewed.status, 'active');
  assert.equal((await f.good(secondary, 'getSession')).student.id, first.id);
  const approved = (await f.good(secondary, 'enrollmentList')).items[0];
  assert.equal(approved.status, 'active');
  assert.deepEqual(approved.student, { id: first.id, name: student.name, grade: student.grade });
  rejected(await f.call(unrelated, 'enrollmentConfirm', { requestId: approved.id }), 404, 'NOT_FOUND');
  const rotated = await enrollment.configureCode('parent', { operation: 'rotate' });
  assert.notEqual(rotated.token, token);
  rejected(await f.call(primary, 'enrollmentInspect', { token }), 404, 'INVITE_INVALID');
  const confirmed = await f.good(secondary, 'enrollmentConfirm', { requestId: approved.id });
  assert.equal(confirmed.student.id, first.id);
  assert.equal(confirmed.student.contact1, '13000000300');
  assert.equal((await f.good(primary, 'getSession')).student.contact1, student.contact1);
  assert.equal((await enrollment.listStudentParents(first.id)).items.length, 2);

  await enrollment.configureCode('parent', { operation: 'disable' });
  rejected(await f.call(unrelated, 'enrollmentInspect', { token: rotated.token }), 404, 'INVITE_INVALID');
  rejected(await f.call(unrelated, 'enrollmentInspect', { type: 'parent', organizationId: alpha.id }), 403, 'FORBIDDEN');
  assert.equal((await f.good(primary, 'enrollmentInspect', { type: 'parent', organizationId: alpha.id })).type, 'parent');
  f.advance(1);
  const siblingRequest = await f.good(primary, 'enrollmentSubmit', {
    organizationId: alpha.id, type: 'parent', student: { ...student, name: '家里的第二位学生', age: 6 },
    parent: student, guardianConsent: true,
  });
  assert.equal(siblingRequest.status, 'active');
  const second = siblingRequest.student;
  const siblings = (await f.good(primary, 'getSession')).students;
  assert.deepEqual(siblings.map(({ id }) => id), [first.id, second.id]);
  const firstLinkedPage = await f.good(primary, 'listLinkedStudents', { page: 1, pageSize: 1 }, alpha.id);
  const secondLinkedPage = await f.good(primary, 'listLinkedStudents', { page: 2, pageSize: 1 }, alpha.id);
  assert.deepEqual(firstLinkedPage, { items: [siblings[0]], total: 2, page: 1, pageSize: 1, hasMore: true });
  assert.deepEqual(secondLinkedPage, { items: [siblings[1]], total: 2, page: 2, pageSize: 1, hasMore: false });
  assert.equal((await f.good(secondary, 'listLinkedStudents', { page: 1, pageSize: 1 }, alpha.id)).total, 1);
  rejected(await f.call(teacher, 'listLinkedStudents', { page: 1, pageSize: 1 }, alpha.id), 403, 'FORBIDDEN');
  const childDetails = { name: '更新后的学生', age: 9, school: '第二实验学校', grade: '7' };
  const updatedFamily = { guardian: '孩子妈妈', contact1: '13000000801', contact2: '13000000802' };
  rejected(await f.call(secondary, 'saveProfile', {
    studentId: second.id, student: childDetails, parent: updatedFamily,
  }, alpha.id), 403, 'FORBIDDEN');
  rejected(await f.call(primary, 'saveProfile', {
    studentId: first.id, student: { grade: '无效年级' }, parent: updatedFamily,
  }, alpha.id), 400, 'INVALID_INPUT');
  assert.equal((await f.good(primary, 'getStudent', { studentId: first.id }, alpha.id)).student.contact1, student.contact1);
  const expectedDetails = { ...childDetails, grade: '初一' };
  assert.deepEqual((await f.good(primary, 'saveProfile', {
    studentId: first.id, student: childDetails, parent: updatedFamily,
  }, alpha.id)).student, { id: first.id, ...expectedDetails, ...updatedFamily });
  assert.deepEqual((await f.good(secondary, 'getStudent', { studentId: first.id }, alpha.id)).student, {
    id: first.id, ...expectedDetails, guardian: '另一位监护人', contact1: '13000000300', contact2: student.contact2,
  });
  const legacyFamily = { ...updatedFamily, contact2: '' };
  assert.deepEqual((await f.good(primary, 'saveProfile', {
    studentId: first.id, parent: legacyFamily,
  }, alpha.id)).student, { id: first.id, ...expectedDetails, ...legacyFamily });
  assert.deepEqual((await f.good(primary, 'getStudent', { studentId: second.id }, alpha.id)).student, {
    ...student, id: second.id, name: '家里的第二位学生', age: 6,
  });
  rejected(await f.call(primary, 'addAssignment', { date: futureDay, note: '缺少学生' }, alpha.id), 400, 'INVALID_INPUT');
  const firstWork = await f.good(primary, 'addAssignment', { studentId: first.id, date: futureDay, note: '哥哥作业', requestId: 'same-retry' }, alpha.id);
  const secondWork = await f.good(primary, 'addAssignment', { studentId: second.id, date: futureDay, note: '妹妹作业', requestId: 'same-retry' }, alpha.id);
  assert.notEqual(firstWork.id, secondWork.id);
  assert.equal((await f.good(secondary, 'getDay', { studentId: first.id, date: futureDay }, alpha.id)).assignments[0].id, firstWork.id);
  rejected(await f.call(secondary, 'getDay', { studentId: second.id, date: futureDay }, alpha.id), 403, 'FORBIDDEN');

  const nextDay = '2030-07-15';
  await f.good(primary, 'addAssignment', { studentId: first.id, date: nextDay, note: '第二天作业' }, alpha.id);
  await f.good(primary, 'addAssignment', { studentId: first.id, date: futureDay, note: '当天补充作业' }, alpha.id);
  const range = { start: futureDay, end: nextDay };
  assert.deepEqual(await f.good(primary, 'listAssignmentDates', { ...range, studentId: first.id }, alpha.id),
    { dates: [futureDay, nextDay], feedbackDates: [] });
  assert.deepEqual(await f.good(primary, 'listAssignmentDates', { ...range, studentId: second.id }, alpha.id),
    { dates: [futureDay], feedbackDates: [] });
  rejected(await f.call(secondary, 'listAssignmentDates', { ...range, studentId: second.id }, alpha.id), 403, 'FORBIDDEN');
  rejected(await f.call(primary, 'listAssignmentDates', { start: '2030-06-01', end: nextDay, studentId: first.id }, alpha.id),
    400, 'INVALID_DATE');

  await enrollment.unlinkParent(first.id, 'fixture-parent-one');
  assert.deepEqual((await f.good(primary, 'getSession')).students.map(({ id }) => id), [second.id]);
  rejected(await f.call(primary, 'getDay', { studentId: first.id, date: futureDay }, alpha.id), 403, 'FORBIDDEN');
  assert.equal((await f.good(secondary, 'getSession')).student.id, first.id);
  const reenabled = await enrollment.configureCode('parent', { operation: 'enable', envVersion: 'develop' });
  assert.equal(reenabled.token, rotated.token);
  assert.equal(reenabled.imageMime, 'image/png');
  assert.deepEqual(f.qrRequests.at(-1), { scene: rotated.token, envVersion: 'develop' });
  assert.equal((await f.good(unrelated, 'enrollmentInspect', { token: rotated.token })).type, 'parent');
});

test('本机登记码自动生成固定 PNG，停用后保留状态直到手动启用', async (t) => {
  const f = await fixture(t);
  const applicant = await f.login('fixture-local-registration');
  const enrollment = createEnrollment({ db: f.scope(alpha.id), organization: alpha, qrCode: localQrCode, now: f.now });
  for (const type of ['teacher', 'parent']) {
    const created = await enrollment.configureCode(type, { operation: 'ensure' });
    assert.equal(created.enabled, true);
    assert.equal(created.imageMime, 'image/png');
    assert.match(created.token, /^[A-Za-z0-9_-]{22}$/);
    const image = Buffer.from(created.imageBase64, 'base64');
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.deepEqual(image, await toBuffer('tuoguan-dev:' + created.token, { type: 'png', width: 320 }));
    assert.equal((await f.good(applicant, 'enrollmentInspect', { token: created.token })).type, type);
    assert.deepEqual(await enrollment.configureCode(type, { operation: 'ensure' }), created);

    await enrollment.configureCode(type, { operation: 'disable' });
    assert.deepEqual(await enrollment.configureCode(type, { operation: 'ensure' }), {
      type, enabled: false, configured: true,
    });
    rejected(await f.call(applicant, 'enrollmentInspect', { token: created.token }), 404, 'INVITE_INVALID');

    const reenabled = await enrollment.configureCode(type, { operation: 'enable' });
    assert.equal(reenabled.enabled, true);
    assert.equal(reenabled.token, created.token);
    assert.deepEqual(reenabled.imageBase64, created.imageBase64);
    assert.equal((await f.good(applicant, 'enrollmentInspect', { token: created.token })).type, type);
  }
});

test('本机后台使用官方小程序码并沿用已有的组织登记状态', async (t) => {
  const env = { WX_APPID: 'wx' + '1'.repeat(16), WX_APP_SECRET: '2'.repeat(32) };
  assert.deepEqual(registrationQrConfig({}), { qrCode: localQrCode, qrMode: 'local' });
  assert.throws(() => registrationQrConfig({ WX_APPID: env.WX_APPID }), /WX_APPID 与 WX_APP_SECRET/);

  const jpeg = Buffer.from('ffd8ffe00000', 'hex');
  const images = [];
  let certificationRequired = false;
  const adminQrConfig = registrationQrConfig(env, async (url, options) => {
    const payload = JSON.parse(options.body);
    if (url.pathname === '/cgi-bin/stable_token') {
      assert.equal(payload.appid, env.WX_APPID);
      assert.equal(payload.secret, env.WX_APP_SECRET);
      return Response.json({ access_token: 'fixture-access-token', expires_in: 7200 });
    }
    assert.equal(url.pathname, '/wxa/getwxacodeunlimit');
    images.push(payload);
    return certificationRequired ? Response.json({ errcode: 85412 }) : new Response(jpeg);
  });
  const f = await fixture(t, { adminQrConfig });
  const previous = createEnrollment({ db: f.scope(alpha.id), organization: alpha, qrCode: localQrCode, now: f.now });
  const teacher = await previous.configureCode('teacher', { operation: 'ensure' });
  const parent = await previous.configureCode('parent', { operation: 'ensure' });
  await previous.configureCode('parent', { operation: 'disable' });
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const path = '/organizations/' + alpha.id + '/enrollment-codes';
  const web = (method, suffix = '', body) => f.adminRequest(method, path + suffix, body, cookie);
  assert.equal(accepted(await web('GET')).mode, 'wechat');

  const officialTeacher = accepted(await web('POST', '/teacher', { operation: 'ensure' }));
  assert.equal(officialTeacher.token, teacher.token);
  assert.equal(officialTeacher.imageMime, 'image/jpeg');
  assert.deepEqual(Buffer.from(officialTeacher.imageBase64, 'base64'), jpeg);
  assert.deepEqual(accepted(await web('POST', '/parent', { operation: 'ensure' })), {
    type: 'parent', configured: true, enabled: false,
  });
  assert.equal(images.length, 1);
  const officialParent = accepted(await web('POST', '/parent', { operation: 'enable', version: 'trial' }));
  assert.equal(officialParent.token, parent.token);
  assert.equal(officialParent.imageMime, 'image/jpeg');
  assert.deepEqual(images, [
    { scene: teacher.token, page: 'pages/index/index', env_version: 'release', check_path: true },
    { scene: parent.token, page: 'pages/index/index', env_version: 'trial', check_path: false },
  ]);

  certificationRequired = true;
  rejected(await web('POST', '/teacher', { operation: 'ensure' }), 409, 'QR_AUTH_REQUIRED');
  assert.equal((await previous.configureCode('teacher', { operation: 'ensure' })).token, teacher.token);
});

test('自动生成登记码与并发生成、停用和更换保持一致', async (t) => {
  const f = await fixture(t);
  const enrollment = createEnrollment({ db: f.scope(alpha.id), organization: alpha, qrCode: localQrCode, now: f.now });
  const apply = (operation) => enrollment.configureCode('teacher', { operation });

  async function raceWith(operation) {
    const started = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const pendingEnrollment = createEnrollment({
      db: f.scope(alpha.id),
      organization: alpha,
      async qrCode(scene) {
        started.resolve(scene);
        await proceed.promise;
        return localQrCode(scene);
      },
      now: f.now,
    });
    const automatic = pendingEnrollment.configureCode('teacher', { operation: 'ensure' });
    try {
      const scene = await started.promise;
      const winner = await apply(operation);
      proceed.resolve();
      return { automatic: await automatic, winner, scene };
    } finally {
      proceed.resolve();
    }
  }

  const created = await raceWith('ensure');
  assert.notEqual(created.scene, created.winner.token);
  assert.deepEqual(created.automatic, created.winner);

  const rotated = await raceWith('rotate');
  assert.equal(rotated.scene, created.winner.token);
  assert.notEqual(rotated.winner.token, rotated.scene);
  assert.deepEqual(rotated.automatic, rotated.winner);

  const stopped = await raceWith('disable');
  assert.equal(stopped.scene, rotated.winner.token);
  assert.deepEqual(stopped.automatic, { type: 'teacher', enabled: false, configured: true });
  assert.deepEqual(stopped.automatic, stopped.winner);
  assert.deepEqual(await apply('ensure'), stopped.winner);
});

test('旧版已审核待确认的家长申请打开小程序时完成绑定，解除绑定后不会重建', async (t) => {
  const f = await fixture(t);
  const scope = f.scope(alpha.id);
  const parent = await f.login('fixture-legacy-reviewed-parent');
  const { student: child } = await f.admin.addStudent(alpha.id, student);
  const enrollment = await f.enrollment(alpha.id);
  const { token } = await enrollment.configureCode('parent', { operation: 'view' });
  const request = await f.good(parent, 'enrollmentSubmit', { token, type: 'parent', student, parent: student, guardianConsent: true });
  await scope.collection('mmw_enrollment_requests').doc(request.requestId)
    .update({ data: { status: 'approved', studentId: child.id } });

  assert.equal((await f.good(parent, 'getSession')).student.id, child.id);
  const { items } = await f.good(parent, 'enrollmentList');
  assert.equal(items[0].status, 'active');

  await enrollment.unlinkParent(child.id, 'fixture-legacy-reviewed-parent');
  assert.equal((await f.good(parent, 'getSession')).role, 'guest');
  assert.deepEqual((await f.good(parent, 'enrollmentList')).items, []);
});

test('后台手机号校验保留选填和旧资料的局部更新', async (t) => {
  const f = await fixture(t);
  const invalid = { code: 'INVALID_INPUT' };
  const legacyPhone = '010-5555-0200';
  await assert.rejects(f.admin.addTeacher(alpha.id, { name: '格式错误的老师', phone: legacyPhone }), invalid);
  const { teacher } = await f.admin.addTeacher(alpha.id, { name: '待登记老师', phone: ' 13000000100 ' });
  assert.equal(teacher.phone, '13000000100');
  await assert.rejects(f.admin.updateTeacher(alpha.id, teacher.openid, { phone: '130 0000 0100' }), invalid);
  await assert.rejects(f.admin.addStudent(alpha.id, { ...student, contact1: '' }), invalid);
  await assert.rejects(f.admin.addStudent(alpha.id, { ...student, contact2: legacyPhone }), invalid);
  const { student: child } = await f.admin.addStudent(alpha.id, { ...student, contact2: '' });
  assert.equal(child.contact2, '');
  await f.scope(alpha.id).collection('mmw_students').doc(child.id).update({ data: { contact2: legacyPhone } });
  const { student: edited } = await f.admin.updateStudent(alpha.id, child.id, { name: '更新孩子姓名' });
  assert.equal(edited.contact2, legacyPhone);
  assert.equal(edited.name, '更新孩子姓名');
  await assert.rejects(f.admin.updateStudent(alpha.id, child.id, { contact2: legacyPhone }), invalid);
  const { student: updated } = await f.admin.updateStudent(alpha.id, child.id, { contact2: ' ' });
  assert.equal(updated.contact2, '');
});

test('年级与家长称呼校验保留旧登记和档案的兼容性', async (t) => {
  const f = await fixture(t);
  const enrollment = await f.enrollment(alpha.id);
  const { token } = await enrollment.configureCode('parent', { operation: 'ensure' });
  const openid = 'fixture-legacy-grade-parent';
  const parent = await f.login(openid);
  const form = { token, type: 'parent', student, parent: student, guardianConsent: true };
  rejected(await f.call(parent, 'enrollmentSubmit', { ...form, parent: { ...student, guardian: ' ' } }), 400, 'INVALID_INPUT');
  rejected(await f.call(parent, 'enrollmentSubmit', { ...form, student: { ...student, grade: '高一' } }), 400, 'INVALID_INPUT');

  const requestId = randomBytes(16).toString('hex');
  const requests = f.scope(alpha.id).collection('mmw_enrollment_requests');
  await requests.doc(requestId).set({ data: {
    type: 'parent', openid, status: 'pending', student: { ...student, grade: '2' }, parent: student,
    guardianConsentAt: f.now(), createdAt: f.now(), updatedAt: f.now(),
  } });
  assert.equal((await f.good(parent, 'enrollmentSubmit', form)).requestId, requestId);
  const { studentId } = await enrollment.resolveRequest(requestId, { decision: 'new' });
  assert.equal((await f.good(parent, 'enrollmentSubmit', form)).student.id, studentId);
  await f.good(parent, 'selectOrganization', { organizationId: alpha.id });
  rejected(await f.call(parent, 'saveProfile', { studentId, parent: { ...student, guardian: '' } }, alpha.id), 400, 'INVALID_INPUT');

  const invalid = { code: 'INVALID_INPUT' };
  await assert.rejects(f.admin.addStudent(alpha.id, { ...student, grade: '其他年级' }), invalid);
  await assert.rejects(f.admin.addStudent(alpha.id, { ...student, guardian: '' }), invalid);
  const { student: created } = await f.admin.addStudent(alpha.id, { ...student, grade: '初中３年级' });
  assert.equal(created.grade, '初三');
  await assert.rejects(f.admin.updateStudent(alpha.id, studentId, { grade: '高三' }), invalid);
  const { student: partial } = await f.admin.updateStudent(alpha.id, studentId, { name: '更新旧档案' });
  assert.equal(partial.grade, '2');
});

test('机构切换校验会话和请求头，隔离不同机构的资料和动态', async (t) => {
  const f = await fixture(t);
  const alphaOwner = await f.owner(alpha);
  const betaOwner = await f.owner(beta);
  const outsider = await f.login('fixture-outsider', { organizationId: beta.id });
  const reviewer = await f.login('fixture-multi-teacher');
  rejected(await f.call(outsider, 'selectOrganization', { organizationId: beta.id }), 403, 'FORBIDDEN');
  rejected(await f.call(outsider, 'listPosts', { type: 'meal' }, beta.id), 403, 'NOT_BOUND');
  rejected(await f.call(alphaOwner, 'listPosts', { type: 'meal' }), 409, 'ORG_CHANGED');
  rejected(await f.call(alphaOwner, 'listPosts', { type: 'meal' }, beta.id), 409, 'ORG_CHANGED');

  await f.joinOrganization(alphaOwner, reviewer, alpha.id, 'teacher');
  const parent = await f.login('fixture-first-center-parent');
  const child = await f.joinOrganization(reviewer, parent, alpha.id, 'parent');
  const first = await f.good(alphaOwner, 'publishPost', { type: 'meal', date: futureDay, title: '甲机构餐食' }, alpha.id);
  const second = await f.good(betaOwner, 'publishPost', { type: 'meal', date: futureDay, title: '乙机构餐食' }, beta.id);
  assert.equal((await f.good(reviewer, 'getStudent', { studentId: child.student.id }, alpha.id)).student.contact2, student.contact2);
  await f.joinOrganization(betaOwner, reviewer, beta.id, 'teacher');

  const memberships = await f.good(reviewer, 'listOrganizations');
  const firstOrgPage = await f.good(reviewer, 'listOrganizations', { pageSize: 1 });
  const secondOrgPage = await f.good(reviewer, 'listOrganizations', { page: 2, pageSize: 1 });
  assert.deepEqual(firstOrgPage, { items: [memberships.items[0]], total: 2, page: 1, pageSize: 1, hasMore: true });
  assert.deepEqual(secondOrgPage, { items: [memberships.items[1]], total: 2, page: 2, pageSize: 1, hasMore: false });
  rejected(await f.call(reviewer, 'listOrganizations', { page: 0 }), 400, 'INVALID_INPUT');
  assert.deepEqual(memberships.items.sort((left, right) => left.id.localeCompare(right.id)), [
    memberOrganization(alpha), memberOrganization(beta),
  ]);
  rejected(await f.call(reviewer, 'listStudents', {}, alpha.id), 409, 'ORG_CHANGED');
  rejected(await f.call(reviewer, 'getStudent', { studentId: child.student.id, organizationId: alpha.id }, beta.id), 403, 'FORBIDDEN');
  rejected(await f.call(reviewer, 'getPost', { id: first.post.id }, beta.id), 404, 'NOT_FOUND');
  assert.deepEqual((await f.good(reviewer, 'listPosts', { type: 'meal', organizationId: alpha.id }, beta.id))
    .items.map(({ id }) => id), [second.post.id]);

  const selected = await f.good(reviewer, 'selectOrganization', { organizationId: alpha.id });
  assert.deepEqual(selected.organization, memberOrganization(alpha));
  assert.deepEqual(await f.good(reviewer, 'listStudents', {}, alpha.id), { items: [child.student] });
  rejected(await f.call(reviewer, 'getPost', { id: second.post.id }, beta.id), 409, 'ORG_CHANGED');
  rejected(await f.call(parent, 'selectOrganization', { organizationId: beta.id }), 403, 'FORBIDDEN');
});

test('仅有一位启用老师时新生自动分配，已绑定家长可直接添加新生兄弟姐妹', async (t) => {
  const f = await fixture(t);
  const teacher = await f.owner(beta);
  const parent = await f.login('fixture-siblings-family');
  const enrollment = await f.enrollment(beta.id);
  const { token } = await enrollment.configureCode('parent', { operation: 'view' });
  const form = { token, type: 'parent', student, parent: student, guardianConsent: true };
  const submitted = await f.good(parent, 'enrollmentSubmit', form);
  const reviewed = await enrollment.resolveRequest(submitted.requestId, { decision: 'new' });
  assert.deepEqual((await f.good(teacher, 'listStudents', {}, beta.id)).items.map(({ id }) => id), [reviewed.studentId]);

  const missingTeacher = await f.login('fixture-removed-teacher');
  await f.assign(beta.id, reviewed.studentId, missingTeacher, { legacy: true });
  const otherGuardian = await f.login('fixture-siblings-other-guardian');
  const application = await f.good(otherGuardian, 'enrollmentSubmit', form);
  await enrollment.resolveRequest(application.requestId, { decision: 'approve', studentId: reviewed.studentId });
  assert.equal((await f.good(otherGuardian, 'getSession')).student.id, reviewed.studentId);
  assert.deepEqual((await f.good(teacher, 'listStudents', {}, beta.id)).items.map(({ id }) => id), [reviewed.studentId]);

  const siblingForm = { organizationId: beta.id, type: 'parent', guardianConsent: true, parent: student,
    student: { ...student, name: '新同学', age: 6, grade: '一年级' } };
  const result = await f.good(parent, 'enrollmentSubmit', siblingForm);
  assert.equal(result.status, 'active');
  assert.deepEqual(await f.good(parent, 'enrollmentSubmit', siblingForm), result);
  assert.deepEqual((await f.good(teacher, 'listStudents', {}, beta.id)).items.map(({ id }) => id).sort(),
    [reviewed.studentId, result.student.id].sort());
});

test('家长审核通过后分配给启用的老师，可在网页调整名单并共同维护反馈', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const owner = await f.owner();
  const teacherId = 'fixture-shared-feedback-teacher';
  const inactiveId = 'fixture-inactive-teacher';
  const teacher = await f.login(teacherId);
  await f.joinOrganization(owner, teacher, alpha.id, 'teacher');
  await f.joinOrganization(owner, await f.login(inactiveId), alpha.id, 'teacher');

  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const web = (method, path, input) => f.adminRequest(method, '/organizations/' + alpha.id + path, input, cookie);
  accepted(await web('PATCH', '/teachers/' + inactiveId, { status: 'disabled' }));

  const registration = await f.enrollment(alpha.id);
  const { token } = await registration.configureCode('parent', { operation: 'view' });
  const parent = await f.login('fixture-shared-feedback-parent');
  const form = { token, type: 'parent', student, parent: student, guardianConsent: true };
  const request = await f.good(parent, 'enrollmentSubmit', form);
  const { studentId } = accepted(await web('PATCH', '/enrollment-requests/' + request.requestId, { decision: 'new' }));
  await f.good(parent, 'selectOrganization', { organizationId: alpha.id });
  const records = async (filter = '') => accepted(await web('GET', '/records/students' + filter)).items;
  assert.deepEqual((await records('?teacherFilter=' + teacherId)).map(({ id }) => id), [studentId]);
  assert.deepEqual(new Set((await records())[0].teacherOpenids), new Set([alpha.ownerOpenid, teacherId]));
  assert.deepEqual(accepted(await web('GET', '/records/teachers')).items
    .filter(entry => entry.active).map(entry => entry.studentCount), [1, 1]);
  for (const member of [owner, teacher]) {
    assert.deepEqual((await f.good(member, 'listStudents', {}, alpha.id)).items.map(({ id }) => id), [studentId]);
  }

  const query = { studentId, date: futureDay };
  const photo = accepted(await f.upload(parent, alpha.id));
  await f.good(parent, 'addAssignment', { ...query, note: '共同查看的作业', assetIds: [photo.id] }, alpha.id);
  const day = await f.good(owner, 'getDay', query, alpha.id);
  const ownerPhoto = day.assignments[0].images[0].url;
  const shared = await f.good(teacher, 'getDay', query, alpha.id);
  assert.equal(day.assignments[0].id, shared.assignments[0].id);
  await expectImage(f, ownerPhoto, png, 'image/png');

  const feedbackPhoto = accepted(await f.upload(owner, alpha.id));
  const initialFeedback = await f.good(owner, 'saveFeedback', {
    ...query, status: 'pending', note: '初次反馈', assetIds: [feedbackPhoto.id],
  }, alpha.id);
  const editedFeedback = await f.good(teacher, 'saveFeedback', {
    ...query, status: 'done', note: '另一位老师更新', assetIds: [feedbackPhoto.id],
  }, alpha.id);
  assert.equal(editedFeedback.id, initialFeedback.id);
  assert.equal((await f.good(parent, 'getDay', query, alpha.id)).feedback.note, '另一位老师更新');
  const studentPath = '/students/' + studentId;
  rejected(await web('PATCH', studentPath, { teacherOpenids: [beta.ownerOpenid] }), 400, 'INVALID_INPUT');
  rejected(await web('PATCH', studentPath, { teacherOpenids: [inactiveId] }), 400, 'INVALID_INPUT');
  accepted(await web('PATCH', studentPath, { teacherOpenids: [teacherId] }));
  rejected(await f.call(owner, 'getDay', query, alpha.id), 403, 'FORBIDDEN');
  rejected(await f.call(owner, 'saveFeedback', { ...query, status: 'done' }, alpha.id), 403, 'FORBIDDEN');
  await expectMissingImage(f, ownerPhoto);

  const guardian = await f.login('fixture-shared-feedback-second-guardian');
  const binding = await f.good(guardian, 'enrollmentSubmit', form);
  accepted(await web('PATCH', '/enrollment-requests/' + binding.requestId, { decision: 'approve', studentId }));
  assert.deepEqual((await records())[0].teacherOpenids, [teacherId]);

  assert.equal(accepted(await web('POST', '/assign-students', {
    studentIds: [studentId], teacherOpenids: [teacherId, alpha.ownerOpenid, teacherId],
  })).updatedCount, 1);
  assert.deepEqual((await records())[0].teacherOpenids, [teacherId, alpha.ownerOpenid]);
  accepted(await web('PATCH', '/teachers/' + teacherId, { status: 'disabled' }));
  assert.deepEqual((await records())[0].teacherOpenids, [alpha.ownerOpenid]);
  assert.equal((await f.good(owner, 'getDay', query, alpha.id)).feedback.note, '另一位老师更新');

  accepted(await web('POST', '/assign-students', { studentIds: [studentId], teacherOpenids: [] }));
  assert.deepEqual((await records('?assignment=unassigned'))[0].teacherOpenids, []);
  assert.deepEqual(await f.good(owner, 'listStudents', {}, alpha.id), { items: [] });
  assert.equal((await f.good(parent, 'getDay', query, alpha.id)).feedback.status, 'done');
});

test('家长姓名和与孩子关系跨登记审核及档案读取按绑定保存', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const root = '/organizations/' + alpha.id;
  const web = (method, path, body) => f.adminRequest(method, root + path, body, cookie);
  const enrollment = await f.enrollment(alpha.id);
  const teacher = await f.owner();
  const parentOpenid = 'fixture-contact-fields-parent';
  const parent = await f.login(parentOpenid);
  const other = await f.login('fixture-contact-fields-other');
  const { token } = await enrollment.configureCode('parent', { operation: 'view' });
  const family = { guardianName: '王晓兰', relationship: '母亲', contact1: student.contact1, contact2: '' };
  const form = { token, type: 'parent', student, parent: family, guardianConsent: true };
  for (const invalid of [
    { relationship: undefined }, { guardianName: ' ' },
    { guardianName: '名'.repeat(31) }, { relationship: '亲'.repeat(21) },
  ]) {
    rejected(await f.call(parent, 'enrollmentSubmit', { ...form, parent: { ...family, ...invalid } }), 400, 'INVALID_INPUT');
  }
  const request = await f.good(parent, 'enrollmentSubmit', {
    ...form, parent: { ...family, guardianName: ' 王晓兰 ', relationship: ' 母亲 ' },
  });
  const reviewed = accepted(await web('GET', '/records/requests?page=1')).items.find(({ id }) => id === request.requestId);
  assert.deepEqual(reviewed.parent, family);
  const { studentId } = accepted(await web('PATCH', '/enrollment-requests/' + request.requestId, { decision: 'new' }));
  assert.deepEqual((await f.good(parent, 'getSession')).student,
    { ...student, id: studentId, guardian: '', ...family });
  await f.good(parent, 'selectOrganization', { organizationId: alpha.id });

  const oldFamily = { guardian: '旧称呼', contact1: '13900000200' };
  const otherRequest = await f.good(other, 'enrollmentSubmit', { ...form, parent: oldFamily });
  accepted(await web('PATCH', '/enrollment-requests/' + otherRequest.requestId, { decision: 'approve', studentId }));
  const otherProfile = (await f.good(other, 'getSession')).student;
  assert.deepEqual(otherProfile, { ...student, ...oldFamily, id: studentId, contact2: '' });

  const secondFamily = { ...family, relationship: '监护人' };
  const sibling = await f.good(parent, 'enrollmentSubmit', {
    type: 'parent', organizationId: alpha.id, guardianConsent: true, parent: secondFamily,
    student: { ...student, name: '弟弟', age: 6, grade: '一年级' },
  });
  assert.equal(sibling.status, 'active');
  f.advance(1);
  const changedFamily = { ...family, guardianName: '王晓茹', relationship: '妈妈', contact2: '13900000300' };
  const updated = (await f.good(parent, 'saveProfile', { studentId, parent: changedFamily }, alpha.id)).student;
  assert.deepEqual(updated, { ...student, id: studentId, guardian: '', ...changedFamily });
  assert.deepEqual((await f.good(parent, 'getStudent', { studentId: sibling.student.id }, alpha.id)).student,
    { ...student, ...sibling.student, age: 6, guardian: '', ...secondFamily });
  assert.deepEqual((await f.good(other, 'getSession')).student, otherProfile);
  const visibleToTeacher = await f.good(teacher, 'listStudentParents', { studentId, page: 1 }, alpha.id);
  assert.deepEqual(visibleToTeacher.items.find((item) => item.guardianName), { guardian: '', ...changedFamily });
  assert.deepEqual(visibleToTeacher.items.find((item) => item.guardian), { ...oldFamily, contact2: '' });

  const records = accepted(await web('GET', '/records/parents?page=1'));
  const parentRow = records.items.find(({ id }) => id === parentOpenid);
  assert.equal(parentRow.guardianName, changedFamily.guardianName);
  const bindings = Object.fromEntries(parentRow.students.map(({ id, guardianName, relationship }) => [id, { guardianName, relationship }]));
  assert.deepEqual(bindings, {
    [studentId]: { guardianName: changedFamily.guardianName, relationship: changedFamily.relationship },
    [sibling.student.id]: { guardianName: secondFamily.guardianName, relationship: secondFamily.relationship },
  });
  const otherRow = records.items.find(({ guardian }) => guardian === oldFamily.guardian);
  assert.deepEqual(otherRow.students, [{ id: studentId, name: student.name, active: true }]);

  const searchStudents = async value => accepted(await web('GET', '/records/students?page=1&search=' + encodeURIComponent(value))).items;
  const details = ({ bindingId, ...contact }) => contact;
  for (const value of [changedFamily.guardianName, changedFamily.relationship, changedFamily.contact2]) {
    const [schoolRecord, ...more] = await searchStudents(value);
    assert.deepEqual(more, []);
    assert.equal(schoolRecord.id, studentId);
    assert.equal(schoolRecord.boundParentCount, 2);
    assert.deepEqual(details(schoolRecord.boundParentContacts.find((item) => item.guardianName)), { guardian: '', ...changedFamily });
    assert.deepEqual(details(schoolRecord.boundParentContacts.find((item) => item.guardian)), { ...oldFamily, contact2: '' });
    assert.equal(schoolRecord.guardianName, family.guardianName);
    assert.equal(schoolRecord.relationship, family.relationship);
  }
  const [before] = await searchStudents(oldFamily.contact1);
  assert.equal(before.id, studentId);
  const existingContact = before.boundParentContacts.find(({ guardian }) => guardian === oldFamily.guardian);
  const untouchedContact = before.boundParentContacts.find(({ guardianName }) => guardianName === changedFamily.guardianName);
  const [siblingRecord] = await searchStudents(sibling.student.name);
  const change = {
    bindingId: existingContact.bindingId, guardianName: '罗映雪', relationship: '姨妈', contact1: '13900000900', contact2: '',
  };
  const studentPath = '/students/' + studentId;
  rejected(await web('PATCH', studentPath, { boundParentContacts: [{ ...change, contact1: '123' }] }), 400, 'INVALID_INPUT');
  rejected(await web('PATCH', studentPath, { school: '不应保存的学校', boundParentContacts: [
    change, { ...change, bindingId: siblingRecord.boundParentContacts[0].bindingId },
  ] }), 409, 'CONFLICT');
  rejected(await web('PATCH', studentPath, { boundParentContacts: [change, change] }), 400, 'INVALID_INPUT');
  assert.deepEqual((await searchStudents(oldFamily.contact1))[0], before);
  const updatedRecord = accepted(await web('PATCH', studentPath, { boundParentContacts: [change] })).student;
  assert.equal(updatedRecord.guardianName, before.guardianName);
  assert.equal(updatedRecord.contact1, before.contact1);
  assert.deepEqual(updatedRecord.boundParentContacts.find(({ bindingId }) => bindingId === change.bindingId),
    { ...change, guardian: oldFamily.guardian });
  assert.deepEqual(updatedRecord.boundParentContacts.find(({ bindingId }) => bindingId === untouchedContact.bindingId), untouchedContact);
  assert.deepEqual((await searchStudents(change.guardianName))[0], updatedRecord);
  assert.deepEqual((await f.good(other, 'getSession')).student, { ...otherProfile, ...details(change) });
  assert.deepEqual((await searchStudents(sibling.student.name))[0], siblingRecord);
  accepted(await web('DELETE', '/students/' + studentId + '/parents/' + otherRow.id));
  assert.deepEqual(await searchStudents(change.contact1), []);
  rejected(await web('PATCH', studentPath, { boundParentContacts: [change] }), 409, 'CONFLICT');
  const [schoolRecord] = await searchStudents(changedFamily.contact2);
  assert.equal(schoolRecord.boundParentCount, 1);
  assert.deepEqual(schoolRecord.boundParentContacts, [untouchedContact]);

  const manual = { ...student, name: '手动建档学生', guardian: undefined, ...family };
  rejected(await web('POST', '/students', { ...manual, relationship: '' }), 400, 'INVALID_INPUT');
  const added = accepted(await web('POST', '/students', manual)).student;
  assert.equal(added.guardianName, family.guardianName);
  const patch = { guardianName: '陈雨', relationship: '负责接送的监护人' };
  rejected(await web('PATCH', '/students/' + added.id, { guardianName: patch.guardianName }), 400, 'INVALID_INPUT');
  const edited = accepted(await web('PATCH', '/students/' + added.id, patch)).student;
  assert.equal(edited.guardianName, patch.guardianName);
  assert.equal(edited.relationship, patch.relationship);
  for (const value of Object.values(patch)) {
    const search = '?page=1&search=' + encodeURIComponent(value);
    assert.deepEqual(accepted(await web('GET', '/records/students' + search)).items.map(({ id }) => id), [added.id]);
  }
});

test('机构审核授权只允许后台设置，教师审核复用相同流程并实时撤权', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  async function adminCookie(input) {
    const login = await f.adminRequest('POST', '/session', input);
    accepted(login);
    return login.response.headers.get('set-cookie').split(';')[0];
  }
  const cookie = await adminCookie(f.adminLogin);
  const alphaPath = '/organizations/' + alpha.id;
  const teacherPath = alphaPath + '/teachers/' + alpha.ownerOpenid;
  const reviewer = await f.owner();
  const otherOrganizationAdmin = { username: 'other-organization-admin', password: randomBytes(24).toString('base64url') };
  accepted(await f.adminRequest('POST', '/accounts', { ...otherOrganizationAdmin, organizationIds: [beta.id] }, cookie));
  const otherCookie = await adminCookie(otherOrganizationAdmin);
  rejected(await f.adminRequest('PATCH', teacherPath, { canReviewEnrollment: true }, otherCookie), 403, 'FORBIDDEN');
  rejected(await f.adminRequest('PATCH', teacherPath, { canReviewEnrollment: 'true' }, cookie), 400, 'INVALID_INPUT');
  const permission = (enabled) => f.adminRequest('PATCH', teacherPath, { canReviewEnrollment: enabled }, cookie);

  const enrollment = await f.enrollment(alpha.id);
  const betaEnrollment = await f.enrollment(beta.id);
  const parent = await f.login('fixture-enrollment-review-parent');
  const newParent = await f.login('fixture-enrollment-review-new-parent');
  const rejectedParent = await f.login('fixture-enrollment-review-rejected-parent');
  const otherParent = await f.login('fixture-enrollment-review-other-parent');
  const applicantId = 'fixture-enrollment-review-teacher';
  const applicant = await f.login(applicantId);
  const { token: parentToken } = await enrollment.configureCode('parent', { operation: 'ensure' });
  const { token: teacherToken } = await enrollment.configureCode('teacher', { operation: 'ensure' });
  const { token: outsideToken } = await betaEnrollment.configureCode('parent', { operation: 'ensure' });
  const { student: existing } = await f.admin.addStudent(alpha.id, student);
  const { student: outside } = await f.admin.addStudent(beta.id, { ...student, name: '外部机构学生' });
  const { teacher: draft } = await f.admin.addTeacher(alpha.id, { name: '待关联教师', phone: '13900000000' });
  const { requestId: teacherRequest } = await f.good(applicant, 'enrollmentSubmit', {
    token: teacherToken, type: 'teacher', teacher: { name: '待关联教师', phone: '13900000000', canReviewEnrollment: true },
  });
  const parentForm = { token: parentToken, type: 'parent', student, parent: student, guardianConsent: true };
  const { requestId: parentRequest } = await f.good(parent, 'enrollmentSubmit', parentForm);
  const { requestId: newRequest } = await f.good(newParent, 'enrollmentSubmit', {
    ...parentForm, student: { ...student, name: '新增孩子' },
  });
  f.advance(1000);
  const { requestId: toReject } = await f.good(rejectedParent, 'enrollmentSubmit', parentForm);
  const { requestId: outsideRequest } = await f.good(otherParent, 'enrollmentSubmit', { ...parentForm, token: outsideToken });
  const review = (requestId, decision, extra) =>
    f.call(reviewer, 'resolveEnrollmentRequest', { requestId, decision, ...extra }, alpha.id);
  const list = () => f.call(reviewer, 'listEnrollmentRequests', { page: 1, pageSize: 2 }, alpha.id);
  assert.equal((await f.good(reviewer, 'getSession')).teacher.canReviewEnrollment, false);
  rejected(await list(), 403, 'REVIEW_FORBIDDEN');
  rejected(await review(parentRequest, 'approve', { studentId: existing.id, canReviewEnrollment: true }), 403, 'REVIEW_FORBIDDEN');
  assert.equal(accepted(await permission(true)).teacher.canReviewEnrollment, true);
  assert.equal((await f.good(reviewer, 'getSession')).teacher.canReviewEnrollment, true);

  const firstPage = accepted(await list());
  const webPage = accepted(await f.adminRequest('GET', alphaPath + '/records/requests?page=1&pageSize=2', undefined, cookie));
  assert.deepEqual(firstPage, webPage);
  assert.equal(firstPage.total, 4);
  assert.equal(firstPage.hasMore, true);
  const secondPage = await f.good(reviewer, 'listEnrollmentRequests', { page: 2, pageSize: 2 }, alpha.id);
  const requests = firstPage.items.concat(secondPage.items);
  assert.deepEqual(requests.find(({ id }) => id === parentRequest).candidates.map(({ id }) => id), [existing.id]);
  assert.equal(requests.some(({ id }) => id === outsideRequest), false);
  rejected(await f.call(reviewer, 'listEnrollmentRequests', {}, beta.id), 409, 'ORG_CHANGED');
  rejected(await review(outsideRequest, 'reject'), 404, 'NOT_FOUND');
  rejected(await review(parentRequest, 'approve', { studentId: outside.id }), 404, 'NOT_FOUND');
  const options = (kind, input = {}) => f.good(reviewer, 'listEnrollmentOptions', { kind, ...input }, alpha.id);
  const studentOptions = await options('students', { include: outside.id });
  assert.equal(studentOptions.selected, undefined);
  assert.deepEqual(studentOptions.items, [{
    id: existing.id, name: student.name, age: student.age, grade: student.grade, school: student.school,
  }]);
  const teacherOptions = await options('teachers', { include: draft.openid, group: 'active', search: draft.phone });
  const teacherOption = { openid: draft.openid, name: draft.name, phone: draft.phone, status: 'unbound' };
  assert.deepEqual(teacherOptions.items, [teacherOption]);
  assert.deepEqual(teacherOptions.selected, teacherOption);

  assert.equal(accepted(await review(toReject, 'reject')).status, 'rejected');
  rejected(await review(toReject, 'reject'), 409, 'CONFLICT');
  await f.scope(alpha.id).collection('mmw_enrollment_requests').doc(parentRequest)
    .update({ data: { status: 'approved', studentId: existing.id } });
  const reviewPage = async (status, size = 2) => accepted(await f.adminRequest('GET',
    alphaPath + `/records/requests?page=1&pageSize=${size}&status=${status}`, undefined, cookie));
  const queued = await reviewPage('all');
  assert.equal(queued.total, 4);
  assert.ok(queued.items.every(({ status }) => status === 'pending' || status === 'approved'));
  assert.deepEqual(queued.statusCounts, { all: 4, pending: 3, handled: 1 });
  const pending = await reviewPage('pending', 5);
  assert.equal(pending.total, 3);
  assert.equal(pending.items.find(({ id }) => id === parentRequest)?.status, 'approved');
  assert.deepEqual(pending.statusCounts, queued.statusCounts);
  const handled = await reviewPage('handled');
  assert.equal(handled.total, 1);
  assert.deepEqual(handled.items.map(({ id }) => id), [toReject]);
  assert.deepEqual(handled.statusCounts, queued.statusCounts);
  const summary = accepted(await f.adminRequest('GET', alphaPath + '?view=summary', undefined, cookie));
  assert.equal(summary.counts.requests, 3);
  rejected(await f.adminRequest('GET', alphaPath + '/records/requests?status=other', undefined, cookie), 400, 'INVALID_INPUT');

  const progress = async (token) => (await f.good(token, 'enrollmentList')).items.map(({ id, status }) => ({ id, status }));
  assert.deepEqual(await progress(rejectedParent), [{ id: toReject, status: 'rejected' }]);
  assert.deepEqual(await progress(otherParent), [{ id: outsideRequest, status: 'pending' }]);

  assert.equal(accepted(await review(teacherRequest, 'approve', { teacherId: draft.openid })).status, 'active');
  assert.equal((await f.good(applicant, 'getSession')).teacher.canReviewEnrollment, false);
  rejected(await f.call(applicant, 'listEnrollmentRequests', {}, alpha.id), 403, 'REVIEW_FORBIDDEN');
  assert.equal(accepted(await review(parentRequest, 'approve', { studentId: existing.id })).studentId, existing.id);
  assert.equal((await f.good(parent, 'getSession')).student.id, existing.id);
  rejected(await f.call(parent, 'listEnrollmentOptions', { kind: 'students' }, alpha.id), 403, 'REVIEW_FORBIDDEN');
  const added = accepted(await review(newRequest, 'new'));
  assert.notEqual(added.studentId, existing.id);
  assert.equal((await f.good(newParent, 'getSession')).student.id, added.studentId);
  assert.deepEqual(await progress(applicant), [{ id: teacherRequest, status: 'active' }]);
  assert.deepEqual(await progress(parent), [{ id: parentRequest, status: 'active' }]);
  assert.equal((await f.good(rejectedParent, 'enrollmentSubmit', parentForm)).status, 'pending');
  assert.deepEqual(await progress(rejectedParent), [{ id: toReject, status: 'pending' }]);

  accepted(await permission(false));
  assert.equal((await f.good(reviewer, 'getSession')).teacher.canReviewEnrollment, false);
  rejected(await list(), 403, 'REVIEW_FORBIDDEN');
  rejected(await review(parentRequest, 'reject'), 403, 'REVIEW_FORBIDDEN');
  accepted(await permission(true));
  const disabled = accepted(await f.adminRequest('PATCH', teacherPath, { status: 'disabled' }, cookie)).teacher;
  assert.equal(disabled.canReviewEnrollment, true);
  rejected(await list(), 403, 'REVIEW_FORBIDDEN');
  accepted(await permission(false));
  rejected(await permission(true), 409, 'CONFLICT');
});

test('家长可更正或撤回本人提交，日期、照片权限和网页作业同步更新', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  const parent = await f.login('fixture-edit-homework-parent');
  const other = await f.login('fixture-edit-homework-other-parent');
  const { student: child } = await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const registration = await f.enrollment(alpha.id);
  const { token } = await registration.configureCode('parent', { operation: 'view', envVersion: 'trial' });
  const application = await f.good(other, 'enrollmentSubmit', { token, type: 'parent', student, parent: student, guardianConsent: true });
  await registration.resolveRequest(application.requestId, { decision: 'approve', studentId: child.id });
  await f.good(other, 'selectOrganization', { organizationId: alpha.id });
  const first = accepted(await f.upload(parent, alpha.id));
  const replacement = accepted(await f.upload(parent, alpha.id, gif));
  const original = { studentId: child.id, date: futureDay, note: '误传作业', assetIds: [first.id], requestId: 'edit-homework' };
  const { id } = await f.good(parent, 'addAssignment', original, alpha.id);
  const source = { studentId: child.id, date: futureDay, section: 'assignments' };
  const saved = (await f.good(parent, 'getDay', source, alpha.id)).assignments[0];
  assert.equal(saved.canEdit, true);
  assert.equal(saved.revision, 0);
  assert.equal((await f.good(other, 'getDay', source, alpha.id)).assignments[0].canEdit, undefined);
  const newDate = '2030-07-19';
  const correction = { studentId: child.id, assignmentId: id, revision: 0, date: newDate, note: '更正', assetIds: [replacement.id] };
  rejected(await f.call(other, 'updateAssignment', correction, alpha.id), 404, 'NOT_FOUND');
  rejected(await f.call(teacher, 'withdrawAssignment', correction, alpha.id), 403, 'FORBIDDEN');
  assert.deepEqual(await f.good(parent, 'updateAssignment', correction, alpha.id), { id, date: newDate });
  assert.deepEqual(await f.good(parent, 'updateAssignment', correction, alpha.id), { id, date: newDate });
  rejected(await f.call(parent, 'updateAssignment', { ...correction, note: '过期修改' }, alpha.id), 409, 'CONFLICT');
  assert.equal((await f.get(saved.images[0].url)).status, 404);
  assert.equal((await f.good(teacher, 'getDay', source, alpha.id)).assignments.length, 0);
  const moved = (await f.good(parent, 'getDay', { ...source, date: newDate }, alpha.id)).assignments[0];
  assert.equal(moved.revision, 1);
  assert.equal(moved.note, '更正');
  await expectImage(f, moved.images[0].url, gif, 'image/gif');
  const range = { studentId: child.id, start: futureDay, end: newDate };
  assert.deepEqual(await f.good(teacher, 'listAssignmentDates', range, alpha.id), { dates: [newDate], feedbackDates: [] });

  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const webPath = `/organizations/${alpha.id}/students/${child.id}/homework`;
  const web = () => f.adminRequest('GET', `${webPath}?date=${newDate}`, undefined, cookie);
  const webPhoto = accepted(await web()).assignments[0].images[0].url;
  assert.equal((await f.adminFetch('GET', webPhoto.replace('/admin-api', ''), undefined, cookie)).status, 200);
  rejected(await f.call(other, 'withdrawAssignment', { ...correction, revision: 1 }, alpha.id), 404, 'NOT_FOUND');
  const withdrawal = { studentId: child.id, assignmentId: id, revision: 1 };
  assert.deepEqual(await f.good(parent, 'withdrawAssignment', withdrawal, alpha.id), { id });
  assert.deepEqual(await f.good(parent, 'withdrawAssignment', withdrawal, alpha.id), { id });
  assert.deepEqual(await f.good(parent, 'addAssignment', original, alpha.id), { id });
  assert.deepEqual(accepted(await web()).assignments, []);
  assert.equal((await f.adminFetch('GET', webPhoto.replace('/admin-api', ''), undefined, cookie)).status, 404);
  assert.equal((await f.get(moved.images[0].url)).status, 404);
  assert.deepEqual(await f.good(teacher, 'listAssignmentDates', range, alpha.id), { dates: [], feedbackDates: [] });
});

test('作业和反馈共用图片、视频和文档，保留旧客户端编辑与媒体权限', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  const parent = await f.login('fixture-homework-media-parent');
  const guest = await f.login('fixture-homework-media-guest');
  const { student: child } = await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const day = { date: futureDay, studentId: child.id };
  const pdf = Buffer.from('%PDF-1.7\n');
  const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex');
  const upload = (token, name, kind, bytes, organizationId = alpha.id) => {
    const form = new FormData();
    form.set('file', new Blob([bytes]), 'upload');
    form.set('name', name);
    form.set('kind', kind);
    return f.post('/api/v1/homework/attachments', form, token, organizationId);
  };
  rejected(await upload(undefined, '任务.pdf', 'file', pdf), 401, 'UNAUTHENTICATED');
  rejected(await upload(guest, '任务.pdf', 'file', pdf), 403, 'NOT_BOUND');
  rejected(await upload(parent, '任务.pdf', 'file', Buffer.from('<html>not a PDF</html>')), 400, 'INVALID_UPLOAD');
  rejected(await upload(parent, '任务.pdf', 'file', Buffer.concat([pdf, Buffer.alloc(20 * 1024 * 1024)])), 413, 'INPUT_TOO_LARGE');

  const photo = accepted(await f.upload(parent, alpha.id));
  const video = accepted(await upload(parent, '讲解.mp4', 'video', mp4));
  const document = accepted(await upload(teacher, '学习任务.pdf', 'file', pdf));
  const twentyPhotos = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(32, '0'));
  rejected(await f.call(parent, 'addAssignment', { ...day, assetIds: twentyPhotos, attachmentIds: [video.id] }, alpha.id),
    400, 'INVALID_INPUT');
  rejected(await f.call(teacher, 'publishPost', { type: 'daily', date: futureDay, title: '日常', content: '测试', assetIds: [document.id] }, alpha.id),
    400, 'INVALID_UPLOAD');
  rejected(await f.call(parent, 'addAssignment', { ...day, attachmentIds: [document.id] }, alpha.id), 403, 'FORBIDDEN');
  const { id } = await f.good(parent, 'addAssignment', { ...day, assetIds: [photo.id], attachmentIds: [video.id] }, alpha.id);
  await f.good(teacher, 'saveFeedback', { ...day, status: 'done', attachmentIds: [document.id] }, alpha.id);
  await f.good(teacher, 'saveFeedback', { ...day, status: 'done', note: '旧版只修改文字' }, alpha.id);
  const uploaded = await f.good(parent, 'getDay', day, alpha.id);
  assert.deepEqual(uploaded.assignments[0].images.map(item => item.id), [photo.id]);
  assert.deepEqual(uploaded.assignments[0].attachments.map(({ id, name, kind, size }) => ({ id, name, kind, size })),
    [{ id: video.id, name: '讲解.mp4', kind: 'video', size: mp4.length }]);
  const range = await fetch(uploaded.assignments[0].attachments[0].url, { headers: { range: 'bytes=4-7' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'ftyp');
  const docUrl = uploaded.feedback.attachments[0].url;
  const download = await f.get(docUrl);
  assert.equal(download.headers.get('content-type'), 'application/pdf');
  assert.match(download.headers.get('content-disposition'), /^attachment;.*filename\*=UTF-8/);
  assert.equal(await download.text(), pdf.toString());

  const admin = await f.adminRequest('POST', '/session', f.adminLogin);
  const cookie = admin.response.headers.get('set-cookie').split(';')[0];
  const webPath = `/organizations/${alpha.id}/students/${child.id}/homework`;
  const readWeb = async () => accepted(await f.adminRequest('GET', `${webPath}?date=${futureDay}`, undefined, cookie));
  const web = await readWeb();
  const webDoc = web.feedback.attachments[0].url.replace('/admin-api', '');
  assert.equal((await f.adminFetch('GET', webDoc, undefined, cookie)).headers.get('content-type'), 'application/pdf');
  accepted(await f.adminRequest('PUT', webPath + '/feedback', { status: 'done', date: futureDay, note: '网页补充说明' }, cookie));
  assert.equal((await readWeb()).feedback.attachments[0].id, document.id);
  const videoBytes = execFileSync(process.env.FFMPEG_PATH || require('ffmpeg-static'), [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1',
    '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ]);
  const webUpload = (kind, name, bytes) => {
    const form = new FormData();
    form.set('kind', kind);
    form.set('name', name);
    form.set('file', new Blob([bytes]), 'upload');
    return f.adminRequest('POST', webPath + '/attachments?date=' + futureDay, form, cookie);
  };
  const webAttachment = accepted(await webUpload('video', '演示.mp4', videoBytes));
  const webFile = accepted(await webUpload('file', '练习.pdf', pdf));
  const pictureForm = new FormData();
  pictureForm.set('file', new Blob([png]), 'feedback.png');
  const webPhoto = accepted(await f.adminRequest('POST', webPath + '/photos?date=' + futureDay, pictureForm, cookie));
  const mixed = { date: futureDay, status: 'done', mediaIds: [webAttachment.id, webPhoto.id],
    attachmentIds: [document.id, webFile.id] };
  rejected(await f.adminRequest('PUT', webPath + '/feedback', { ...mixed, mediaIds: [webAttachment.id, webFile.id],
    attachmentIds: [document.id] }, cookie), 400, 'INVALID_UPLOAD');
  accepted(await f.adminRequest('PUT', webPath + '/feedback', mixed, cookie));
  const assertOrder = (feedback) => assert.deepEqual(feedback.media.map(item => item.id), mixed.mediaIds);
  const webFeedback = (await readWeb()).feedback;
  assertOrder(webFeedback);
  const webPoster = webFeedback.media[0].posterUrl.replace('/admin-api', '');
  assert.equal((await f.adminFetch('GET', webPoster)).status, 401);
  const jpeg = await f.adminFetch('GET', webPoster, undefined, cookie);
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');
  assert.equal(Buffer.from(await jpeg.arrayBuffer()).subarray(0, 3).toString('hex'), 'ffd8ff');
  const feedback = (await f.good(parent, 'getDay', day, alpha.id)).feedback;
  assertOrder(feedback);
  assert.equal((await f.get(feedback.media[0].posterUrl)).headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(feedback.attachments.filter(item => item.kind === 'file').map(item => item.name), ['学习任务.pdf', '练习.pdf']);
  await f.good(teacher, 'saveFeedback', { ...day, status: 'done', note: '旧客户端修改', assetIds: [webPhoto.id] }, alpha.id);
  assertOrder((await readWeb()).feedback);

  await f.good(parent, 'updateAssignment', { ...day, assignmentId: id, revision: 0, note: '仅保留图片',
    assetIds: [photo.id], attachmentIds: [] }, alpha.id);
  assert.equal((await f.get(uploaded.assignments[0].attachments[0].url)).status, 404);
  await f.archive(alpha.id, child.id);
  assert.equal((await f.get(docUrl)).status, 404);
});

test('未来作业、教师修改反馈、短时图片链接和解绑撤销全链路', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const teacher = await f.login('fixture-feedback-teacher');
  const secondTeacher = await f.login('fixture-unassigned-teacher');
  const parent = await f.login('fixture-homework-parent');
  const neighbor = await f.login('fixture-unrelated-parent');
  await f.joinOrganization(owner, teacher, alpha.id, 'teacher');
  await f.joinOrganization(owner, secondTeacher, alpha.id, 'teacher');
  const child = await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  await f.joinOrganization(secondTeacher, neighbor, alpha.id, 'parent', { ...student, name: '另一位测试学生' });
  const query = { studentId: child.student.id, date: futureDay };

  const homeworkPhoto = accepted(await f.upload(parent, alpha.id));
  const homework = { date: futureDay, note: '周末作业', assetIds: [homeworkPhoto.id], requestId: 'homework-retry-1' };
  const assignment = await f.good(parent, 'addAssignment', homework, alpha.id);
  assert.deepEqual(await f.good(parent, 'addAssignment', homework, alpha.id), assignment);
  const beforeFeedback = await f.good(teacher, 'getDay', query, alpha.id);
  assert.equal(beforeFeedback.assignments.length, 1);
  const assignmentRange = { studentId: child.student.id, start: futureDay, end: futureDay };
  assert.deepEqual(await f.good(teacher, 'listAssignmentDates', assignmentRange, alpha.id),
    { dates: [futureDay], feedbackDates: [] });
  rejected(await f.call(secondTeacher, 'listAssignmentDates', assignmentRange, alpha.id), 403, 'FORBIDDEN');
  assert.equal(beforeFeedback.assignments[0].note, homework.note);
  assert.equal(beforeFeedback.feedback, null);
  await expectImage(f, beforeFeedback.assignments[0].images[0].url, png, 'image/png');
  const otherDay = await f.good(parent, 'getDay', { date: '2030-07-15' }, alpha.id);
  assert.deepEqual(otherDay.assignments, []);
  assert.equal(otherDay.feedback, null);
  rejected(await f.call(neighbor, 'getDay', query, alpha.id), 403, 'FORBIDDEN');
  rejected(await f.call(secondTeacher, 'getDay', query, alpha.id), 403, 'FORBIDDEN');
  rejected(await f.call(parent, 'saveFeedback', { ...query, status: 'done' }, alpha.id), 403, 'FORBIDDEN');

  const first = accepted(await f.upload(teacher, alpha.id));
  const feedback = await f.good(teacher, 'saveFeedback', {
    ...query, status: 'pending', note: '还有一项要完成', assetIds: [first.id],
  }, alpha.id);
  const original = (await f.good(parent, 'getDay', { date: futureDay }, alpha.id)).feedback;
  assert.equal(original.status, 'pending');
  await expectImage(f, original.images[0].url, png, 'image/png');

  const feedbackDate = '2030-07-16';
  const assignmentOnlyDate = '2030-07-17';
  const markedRange = { ...assignmentRange, end: assignmentOnlyDate };
  assert.deepEqual(await f.good(parent, 'listAssignmentDates', markedRange, alpha.id),
    { dates: [futureDay], feedbackDates: [futureDay] });
  await f.good(teacher, 'saveFeedback', { ...query, date: feedbackDate, status: 'pending' }, alpha.id);
  await f.good(parent, 'addAssignment', { ...query, date: assignmentOnlyDate, note: '当天作业' }, alpha.id);
  const expectedMarks = {
    dates: [futureDay, feedbackDate, assignmentOnlyDate],
    feedbackDates: [futureDay, feedbackDate],
  };
  assert.deepEqual(await f.good(parent, 'listAssignmentDates', markedRange, alpha.id), expectedMarks);
  assert.deepEqual(await f.good(teacher, 'listAssignmentDates', markedRange, alpha.id), expectedMarks);
  rejected(await f.call(neighbor, 'listAssignmentDates', markedRange, alpha.id), 403, 'FORBIDDEN');

  f.advance(1000);
  const replacement = accepted(await f.upload(teacher, alpha.id, gif));
  const edited = await f.good(teacher, 'saveFeedback', {
    ...query, status: 'done', note: '全部作业完成', assetIds: [replacement.id],
  }, alpha.id);
  assert.equal(edited.id, feedback.id);
  const day = await f.good(parent, 'getDay', { date: futureDay }, alpha.id);
  assert.equal(day.feedback.status, 'done');
  assert.equal(day.feedback.note, '全部作业完成');
  assert.ok(day.feedback.updatedAt > original.updatedAt);
  assert.equal(day.feedback.images[0].id, replacement.id);
  assert.notEqual(day.feedback.images[0].url, original.images[0].url);
  await expectMissingImage(f, original.images[0].url);
  await expectImage(f, day.feedback.images[0].url, gif, 'image/gif');

  rejected(await f.call(teacher, 'deleteStudent', { studentId: child.student.id }, alpha.id), 400, 'UNKNOWN_ACTION');
  await f.archive(alpha.id, child.student.id);
  await expectMissingImage(f, day.feedback.images[0].url);
  await expectMissingImage(f, day.assignments[0].images[0].url);
  rejected(await f.call(parent, 'getDay', { date: futureDay }, alpha.id), 403, 'NOT_BOUND');
  assert.deepEqual(await f.good(parent, 'listOrganizations'), { items: [] });
});

test('网页按机构和学生授权读取作业并与小程序共用反馈和照片', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  async function login(input) {
    const result = await f.adminRequest('POST', '/session', input);
    accepted(result);
    return result.response.headers.get('set-cookie').split(';')[0];
  }
  const platform = await login(f.adminLogin);
  async function adminFor(organizationId) {
    const account = { username: 'fixture-admin-' + organizationId, password: randomBytes(24).toString('base64url') };
    accepted(await f.adminRequest('POST', '/accounts', { ...account, organizationIds: [organizationId] }, platform));
    return login(account);
  }
  const institution = await adminFor(alpha.id);
  const outsider = await adminFor(beta.id);
  const teacher = await f.owner();
  const parent = await f.login('fixture-homework-web-parent');
  const { student: child } = await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const { student: sibling } = await f.admin.addStudent(alpha.id, { ...student, name: '其他学生' });
  const { student: outside } = await f.admin.addStudent(beta.id, { ...student, name: '其他机构学生' });
  const photo = accepted(await f.upload(parent, alpha.id));
  await f.good(parent, 'addAssignment', { studentId: child.id, date: futureDay, note: '一项作业', assetIds: [photo.id] }, alpha.id);
  await f.good(parent, 'addAssignment', { studentId: child.id, date: futureDay, note: '补充作业' }, alpha.id);
  const root = '/organizations/' + alpha.id + '/students/' + child.id;
  const path = root + '/homework';
  const query = '?date=' + futureDay;
  const web = (method, suffix, body, cookie = institution) => f.adminRequest(method, path + suffix, body, cookie);
  const dateQuery = '/dates?start=2030-07-01&end=2030-08-01';
  rejected(await f.adminRequest('GET', path + query), 401, 'UNAUTHENTICATED');
  rejected(await web('GET', query, undefined, outsider), 403, 'FORBIDDEN');
  const reversedRange = { start: '2030-08-01', end: '2030-07-01' };
  for (const response of [
    await web('GET', '/dates?' + new URLSearchParams(reversedRange)),
    await f.call(parent, 'listAssignmentDates', { studentId: child.id, ...reversedRange }, alpha.id),
  ]) {
    rejected(response, 400, 'INVALID_DATE');
    assert.equal(response.body.error.message, '结束日期不能早于开始日期。');
  }
  rejected(await web('GET', '/dates?start=2030-07-01&end=2030-08-30'), 400, 'INVALID_DATE');
  assert.deepEqual(accepted(await web('GET', dateQuery)), { dates: [futureDay], feedbackDates: [] });
  const day = accepted(await web('GET', query + '&pageSize=1'));
  assert.equal(day.editable, true);
  assert.equal(day.total, 2);
  assert.equal(day.hasMore, true);
  assert.equal(day.feedback, null);
  const assignments = [...day.assignments, ...accepted(await web('GET', query + '&page=2&pageSize=1')).assignments];
  assert.equal(assignments.length, 2);
  const assignmentPhoto = assignments.flatMap(({ images }) => images)[0];
  assert.equal(assignmentPhoto.id, photo.id);

  async function expectAdminImage(url, cookie, status = 200) {
    const photoPath = url.slice('/admin-api'.length);
    const response = await f.adminFetch('GET', photoPath, undefined, cookie);
    assert.equal(response.status, status);
    if (status === 200) {
      assert.equal(response.headers.get('content-type'), 'image/png');
      assert.match(response.headers.get('cache-control'), /\bno-store\b/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    }
  }
  await expectAdminImage(assignmentPhoto.url, institution);
  await expectAdminImage(assignmentPhoto.url, undefined, 401);
  await expectAdminImage(assignmentPhoto.url, outsider, 403);
  await expectAdminImage(assignmentPhoto.url.replace('/students/' + child.id, '/students/' + sibling.id), institution, 404);
  await expectAdminImage(assignmentPhoto.url.replace(futureDay, '2030-07-15'), institution, 404);
  const crossOrgPhoto = assignmentPhoto.url.replace('/organizations/' + alpha.id, '/organizations/' + beta.id)
    .replace('/students/' + child.id, '/students/' + outside.id);
  await expectAdminImage(crossOrgPhoto, platform, 404);

  const teacherPhoto = accepted(await f.upload(teacher, alpha.id));
  await f.good(teacher, 'saveFeedback', {
    studentId: child.id, date: futureDay, status: 'pending', note: '老师初评', assetIds: [teacherPhoto.id],
  }, alpha.id);
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'feedback.png');
  const uploaded = accepted(await web('POST', '/photos' + query, form));
  await expectAdminImage(uploaded.url, institution);
  await expectAdminImage(uploaded.url, platform, 404);
  rejected(await f.call(parent, 'addAssignment', {
    studentId: child.id, date: futureDay, assetIds: [uploaded.id],
  }, alpha.id), 403, 'FORBIDDEN');
  const update = { date: futureDay, status: 'done', note: '网页补充反馈', assetIds: [teacherPhoto.id, uploaded.id] };
  rejected(await web('PUT', '/feedback', { ...update, assetIds: Array(21).fill(uploaded.id) }), 400, 'INVALID_INPUT');
  rejected(await web('PUT', '/feedback', { ...update, assetIds: [photo.id] }), 403, 'FORBIDDEN');
  rejected(await web('PUT', '/feedback', { ...update, date: '2030-07-15', assetIds: [uploaded.id] }), 403, 'FORBIDDEN');
  rejected(await web('PUT', '/feedback', { ...update, assetIds: [uploaded.id] }, platform), 403, 'FORBIDDEN');
  rejected(await f.adminRequest('PUT', '/organizations/' + alpha.id + '/students/' + sibling.id + '/homework/feedback',
    { ...update, assetIds: [uploaded.id] }, institution), 403, 'FORBIDDEN');

  accepted(await f.adminRequest('PATCH', root, { teacherOpenid: null }, institution));
  accepted(await web('PUT', '/feedback', update));
  const loaded = accepted(await web('GET', query));
  assert.equal(loaded.feedback.note, update.note);
  assert.deepEqual(loaded.feedback.images.map(({ id }) => id), update.assetIds);
  await expectAdminImage(uploaded.url, platform);
  const miniDay = await f.good(parent, 'getDay', { studentId: child.id, date: futureDay }, alpha.id);
  assert.equal(miniDay.feedback.status, 'done');
  assert.deepEqual(miniDay.feedback.images.map(({ id }) => id), update.assetIds);
  await expectImage(f, miniDay.feedback.images[1].url, png, 'image/png');
  assert.deepEqual(accepted(await web('GET', dateQuery)), { dates: [futureDay], feedbackDates: [futureDay] });

  accepted(await web('PUT', '/feedback', { ...update, assetIds: [teacherPhoto.id] }));
  await expectAdminImage(uploaded.url, institution, 404);
  accepted(await f.adminRequest('DELETE', root, undefined, institution));
  assert.equal(accepted(await web('GET', query)).editable, false);
  assert.equal(accepted(await web('GET', query)).assignments.length, 2);
  await expectAdminImage(assignmentPhoto.url, institution);
  rejected(await web('PUT', '/feedback', update), 409, 'CONFLICT');
  rejected(await web('POST', '/photos' + query, form), 409, 'CONFLICT');
});

test('学生、家长信息和作业按页返回，跨页搜索和照片刷新保留访问范围', async (t) => {
  const f = await fixture(t);
  const teacher = await f.owner();
  const parent = await f.login('fixture-list-parent');
  const { student: child } = await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const db = f.scope(alpha.id);
  for (let index = 0; index < 17; index++) {
    const suffix = String(index).padStart(2, '0');
    await db.collection('mmw_students').doc('fixture-student-' + suffix).set({ data: {
      ...student, name: '测试学生' + suffix, active: true, teacherOpenid: alpha.ownerOpenid,
    } });
    await db.collection('mmw_accounts').doc('fixture-parent-' + suffix).set({ data: {
      role: 'parent', active: true,
    } });
    await db.collection('mmw_parent_links').doc('fixture-link-' + suffix).set({ data: {
      studentId: child.id, parentOpenid: 'fixture-parent-' + suffix, active: true, guardian: '家长' + suffix,
    } });
  }

  const first = await f.good(teacher, 'listStudents', { page: 1, pageSize: 15 }, alpha.id);
  const next = await f.good(teacher, 'listStudents', { page: 2, pageSize: 15 }, alpha.id);
  assert.equal(first.items.length, 15);
  assert.equal(first.total, 18);
  assert.equal(first.hasMore, true);
  assert.equal(next.items.length, 3);
  assert.equal(next.hasMore, false);
  assert.equal(new Set([...first.items, ...next.items].map(item => item.id)).size, 18);
  const selected = next.items[0];
  const current = await f.good(teacher, 'listStudents', { page: 1, pageSize: 15, selectedStudentId: selected.id }, alpha.id);
  assert.equal(current.selectedStudent.id, selected.id);
  assert.ok(!current.items.some(item => item.id === selected.id));
  const search = await f.good(teacher, 'listStudents', { page: 1, pageSize: 15, query: selected.name }, alpha.id);
  assert.deepEqual(search.items.map(item => item.id), [selected.id]);
  rejected(await f.call(parent, 'listStudents', { page: 1 }, alpha.id), 403, 'FORBIDDEN');

  const parents = await f.good(teacher, 'listStudentParents', { page: 1, pageSize: 15, studentId: child.id }, alpha.id);
  const otherParents = await f.good(teacher, 'listStudentParents', { page: 2, pageSize: 15, studentId: child.id }, alpha.id);
  assert.equal(parents.total, 18);
  assert.equal(parents.items.length, 15);
  assert.equal(otherParents.items.length, 3);
  assert.equal(otherParents.hasMore, false);

  const work = [];
  for (let index = 0; index < 18; index++) {
    f.advance(1);
    work.push(await f.good(parent, 'addAssignment', { studentId: child.id, date: futureDay, note: '作业' + index }, alpha.id));
  }
  const scope = { studentId: child.id, date: futureDay };
  const detail = await f.good(teacher, 'getDay', { ...scope, section: 'assignments', page: 2, pageSize: 15 }, alpha.id);
  assert.equal(detail.total, 18);
  assert.equal(detail.hasMore, false);
  assert.deepEqual(detail.assignments.map(item => item.id), work.slice(15).map(item => item.id));
  const photo = await f.good(parent, 'getDay', { ...scope, section: 'assignments', assignmentId: work[16].id }, alpha.id);
  assert.deepEqual(photo.assignments.map(item => item.id), [work[16].id]);
  const otherDay = await f.good(parent, 'getDay', {
    ...scope, date: '2030-07-15', section: 'assignments', assignmentId: work[16].id,
  }, alpha.id);
  assert.deepEqual(otherDay.assignments, []);
  const summary = await f.good(parent, 'getDay', { ...scope, section: 'summary' }, alpha.id);
  assert.equal(summary.hasAssignments, true);
  assert.deepEqual(summary.assignments, []);
  assert.equal((await f.good(parent, 'getDay', scope, alpha.id)).assignments.length, 18);
});

test('拒绝无效和越权图片，短时票据校验内容与有效期', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const teacher = await f.login('fixture-image-teacher');
  await f.joinOrganization(owner, teacher, alpha.id, 'teacher');

  rejected(await f.upload(null, alpha.id), 401, 'UNAUTHENTICATED');
  rejected(await f.upload(owner, beta.id), 409, 'ORG_CHANGED');
  rejected(await f.upload(owner, alpha.id, Buffer.from('invalid image data')), 400, 'INVALID_UPLOAD');
  rejected(await f.upload(owner, alpha.id, Buffer.alloc(8 * 1024 * 1024 + 1024)), 413, 'IMAGE_TOO_LARGE');
  rejected(await f.post('/api/v1/media', new FormData(), owner, alpha.id), 400, 'INVALID_UPLOAD');

  const photo = accepted(await f.upload(owner, alpha.id, png, 'text/plain'));
  await expectImage(f, photo.url, png, 'image/png');
  await expectMissingImage(f, '/api/v1/media/' + photo.id);
  const forged = new URL(photo.url);
  const encoded = forged.pathname.split('/').pop();
  forged.pathname = '/api/v1/media/' + (encoded[0] === 'a' ? 'b' : 'a') + encoded.slice(1);
  await expectMissingImage(f, forged);
  rejected(await f.call(teacher, 'publishPost', {
    type: 'daily', date: futureDay, title: '引用他人的上传', assetIds: [photo.id],
  }, alpha.id), 403, 'FORBIDDEN');
  const betaOwner = await f.owner(beta);
  rejected(await f.call(betaOwner, 'publishPost', {
    type: 'daily', date: futureDay, title: '引用其他机构的上传', assetIds: [photo.id],
  }, beta.id), 400, 'INVALID_UPLOAD');
  f.advance(300 * 1000);
  await expectMissingImage(f, photo.url);
});

test('每周菜谱按顺序保存 20 张图片，并兼容原有单图编辑', async (t) => {
  const f = await fixture(t);
  const teacher = await f.owner();
  const parent = await f.login('fixture-menu-parent');
  await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const weekStart = '2030-07-15';
  const days = [{ meat: '番茄牛腩' }, {}, {}, {}, {}];
  const photos = await Promise.all(Array.from({ length: 20 }, async () =>
    accepted(await f.upload(teacher, alpha.id))));
  const ids = photos.map(({ id }) => id);
  const one = (await f.good(teacher, 'saveWeeklyMenu', { weekStart, days, assetId: ids[0], revision: 0 }, alpha.id)).menu;
  assert.deepEqual(one.images, [one.image]);
  assert.equal(one.image.id, ids[0]);

  const full = (await f.good(teacher, 'saveWeeklyMenu', { weekStart, days, assetIds: ids, revision: one.revision }, alpha.id)).menu;
  assert.deepEqual(full.images.map(({ id }) => id), ids);
  assert.deepEqual(full.image, full.images[0]);
  const received = (await f.good(parent, 'getWeeklyMenu', { weekStart }, alpha.id)).menu;
  assert.deepEqual(received.images.map(({ id }) => id), ids);
  await expectImage(f, received.images.at(-1).url, png, 'image/png');

  const legacy = (await f.good(teacher, 'saveWeeklyMenu', { weekStart, days, assetId: ids[0], revision: full.revision }, alpha.id)).menu;
  assert.deepEqual(legacy.images.map(({ id }) => id), ids);
  const tooMany = [...ids, 'f'.repeat(32)];
  rejected(await f.call(teacher, 'saveWeeklyMenu', { weekStart, days, assetIds: tooMany, revision: legacy.revision }, alpha.id), 400, 'INVALID_INPUT');
  const cleared = (await f.good(teacher, 'saveWeeklyMenu', { weekStart, days, assetIds: [], revision: legacy.revision }, alpha.id)).menu;
  assert.deepEqual(cleared.images, []);
  assert.equal(cleared.image, null);
  await expectMissingImage(f, received.images.at(-1).url);
});

test('餐食与日常分页稳定，同机构家长可看，访客和其他机构不可见', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const otherOwner = await f.owner(beta);
  const parent = await f.login('fixture-post-parent');
  const stranger = await f.login('fixture-post-outsider');
  await f.joinOrganization(owner, parent, alpha.id, 'parent');

  const photo = accepted(await f.upload(owner, alpha.id));
  const secondPhoto = accepted(await f.upload(owner, alpha.id, gif, 'image/gif'));
  const first = await f.good(owner, 'publishPost', {
    type: 'meal', date: '2030-07-13', title: '餐食甲', note: '测试餐食介绍',
    assetIds: [photo.id, secondPhoto.id], requestId: 'meal-first',
  }, alpha.id);
  const second = await f.good(owner, 'publishPost', { type: 'meal', date: '2030-07-13', title: '餐食乙' }, alpha.id);
  f.advance(1000);
  const third = await f.good(owner, 'publishPost', { type: 'meal', date: '2030-07-13', title: '稍晚发布' }, alpha.id);
  const fourth = await f.good(owner, 'publishPost', { type: 'meal', date: futureDay, title: '后一天' }, alpha.id);
  const daily = await f.good(owner, 'publishPost', { type: 'daily', date: futureDay, title: '日常' }, alpha.id);

  const pageOne = await f.good(parent, 'listPosts', { type: 'meal', limit: 2 }, alpha.id);
  const pageTwo = await f.good(parent, 'listPosts', { type: 'meal', limit: 1, cursor: pageOne.nextCursor }, alpha.id);
  const pageThree = await f.good(parent, 'listPosts', { type: 'meal', limit: 1, cursor: pageTwo.nextCursor }, alpha.id);
  assert.deepEqual(pageOne.items.map(({ id }) => id), [fourth.post.id, third.post.id]);
  assert.deepEqual([...pageTwo.items, ...pageThree.items].map(({ id }) => id), [first.post.id, second.post.id].sort().reverse());
  assert.equal(pageThree.nextCursor, null);
  const card = [...pageTwo.items, ...pageThree.items].find(({ id }) => id === first.post.id);
  assert.equal(card.photoCount, 2);
  assert.deepEqual(card.images.map(({ id }) => id), [photo.id]);
  await expectImage(f, card.images[0].url, png, 'image/png');
  assert.equal(pageOne.items[0].photoCount, 0);
  assert.deepEqual(pageOne.items[0].images, []);
  assert.deepEqual((await f.good(parent, 'listPosts', { type: 'daily' }, alpha.id)).items.map(({ id }) => id), [daily.post.id]);
  rejected(await f.call(parent, 'listPosts', { type: 'daily', cursor: pageOne.nextCursor }, alpha.id), 400, 'INVALID_CURSOR');

  const detail = (await f.good(parent, 'getPost', { id: first.post.id }, alpha.id)).post;
  assert.equal(detail.note, '测试餐食介绍');
  assert.equal(Object.hasOwn(detail, 'authorOpenid'), false);
  assert.equal(Object.hasOwn(detail, 'assetIds'), false);
  assert.deepEqual(detail.images.map(({ id }) => id), [photo.id, secondPhoto.id]);
  await expectImage(f, detail.images[0].url, png, 'image/png');
  rejected(await f.call(otherOwner, 'getPost', { id: first.post.id }, beta.id), 404, 'NOT_FOUND');
  rejected(await f.call(stranger, 'getPost', { id: first.post.id }, alpha.id), 403, 'NOT_BOUND');
  rejected(await f.call(parent, 'publishPost', { type: 'meal', date: futureDay, title: '家长发布' }, alpha.id), 403, 'FORBIDDEN');
});

test('同机构教师可编辑重新发布和删除动态，原分享编号保留，移除照片的旧地址失效', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const editor = await f.login('fixture-post-editor');
  const parent = await f.login('fixture-post-reader');
  const otherOwner = await f.owner(beta);
  await f.joinOrganization(owner, editor, alpha.id, 'teacher');
  await f.joinOrganization(owner, parent, alpha.id, 'parent');

  const originalPhoto = accepted(await f.upload(owner, alpha.id));
  const retainedPhoto = accepted(await f.upload(owner, alpha.id));
  const newPhoto = accepted(await f.upload(editor, alpha.id, gif, 'image/gif'));
  const created = {
    type: 'meal', date: futureDay, title: '餐食原稿', note: '原描述',
    assetIds: [originalPhoto.id, retainedPhoto.id], requestId: 'publish-post-01',
  };
  const { post: first } = await f.good(owner, 'publishPost', created, alpha.id);
  const { post: readBefore } = await f.good(parent, 'getPost', { id: first.id }, alpha.id);
  assert.equal(readBefore.revision, 0);
  const edit = {
    id: first.id, revision: 0, requestId: 'update-post-01', type: 'daily', date: '2030-07-15',
    title: '更新后的日常', note: '新描述', assetIds: [retainedPhoto.id, newPhoto.id],
  };
  rejected(await f.call(parent, 'updatePost', edit, alpha.id), 403, 'FORBIDDEN');
  rejected(await f.call(otherOwner, 'updatePost', edit, beta.id), 404, 'NOT_FOUND');
  const { post: updated } = await f.good(editor, 'updatePost', edit, alpha.id);
  assert.equal(updated.id, first.id);
  assert.equal(updated.revision, 1);
  assert.equal((await f.good(editor, 'updatePost', edit, alpha.id)).post.revision, 1);
  rejected(await f.call(owner, 'updatePost', { ...edit, requestId: 'stale-edit-01' }, alpha.id), 409, 'CONFLICT');

  const { post: readAfter } = await f.good(parent, 'getPost', { id: first.id }, alpha.id);
  assert.equal(readAfter.title, edit.title);
  assert.equal(readAfter.type, 'daily');
  assert.deepEqual(readAfter.images.map(({ id }) => id), edit.assetIds);
  await expectImage(f, readBefore.images[1].url, png, 'image/png');
  await expectImage(f, readAfter.images[1].url, gif, 'image/gif');
  await expectMissingImage(f, readBefore.images[0].url);
  assert.deepEqual((await f.good(parent, 'listPosts', { type: 'daily' }, alpha.id)).items.map(({ id }) => id), [first.id]);
  assert.deepEqual((await f.good(parent, 'listPosts', { type: 'meal' }, alpha.id)).items, []);

  rejected(await f.call(parent, 'deletePost', { id: first.id }, alpha.id), 403, 'FORBIDDEN');
  rejected(await f.call(otherOwner, 'deletePost', { id: first.id }, beta.id), 404, 'NOT_FOUND');
  await f.good(editor, 'deletePost', { id: first.id }, alpha.id);
  await f.good(editor, 'deletePost', { id: first.id }, alpha.id);
  rejected(await f.call(owner, 'updatePost', { ...edit, revision: 1, requestId: 'after-delete' }, alpha.id), 404, 'NOT_FOUND');
  rejected(await f.call(owner, 'publishPost', created, alpha.id), 404, 'NOT_FOUND');
  rejected(await f.call(parent, 'getPost', { id: first.id }, alpha.id), 404, 'NOT_FOUND');
  assert.deepEqual((await f.good(parent, 'listPosts', { type: 'daily' }, alpha.id)).items, []);
  await expectMissingImage(f, readAfter.images[1].url);
});

test('分享卡片只公开指定的动态、菜谱或反馈及其附件', async (t) => {
  const f = await fixture(t);
  const teacher = await f.owner();
  const parent = await f.login('fixture-share-parent');
  const visitor = await f.login('fixture-share-visitor');
  const outsider = await f.owner(beta);
  const { student: child } = await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const read = (token) => f.post('/api/v1/shared-records/read', { token });
  const calls = (role, action, params) => f.good(role, action, params, alpha.id);
  const photo = accepted(await f.upload(teacher, alpha.id));
  const otherPhoto = accepted(await f.upload(teacher, alpha.id, gif, 'image/gif'));
  const meal = { type: 'meal', date: futureDay, title: '测试餐食', note: '今日餐食', assetIds: [photo.id] };
  const { post } = await calls(teacher, 'publishPost', meal);
  const { post: daily } = await calls(teacher, 'publishPost', {
    ...meal, type: 'daily', title: '测试日常', assetIds: [otherPhoto.id],
  });
  const { post: privatePost } = await calls(parent, 'getPost', { id: post.id, includeShare: true });
  const sharedMeal = accepted(await read(privatePost.shareToken));
  assert.deepEqual(sharedMeal, {
    type: 'post', title: meal.title, date: meal.date, note: meal.note,
    images: [{ id: photo.id, url: sharedMeal.images[0].url }],
  });
  const photoUrl = sharedMeal.images[0].url;
  await expectImage(f, photoUrl, png, 'image/png');
  await expectMissingImage(f, photoUrl.replace(photo.id, otherPhoto.id));
  const { post: privateDaily } = await calls(parent, 'getPost', { id: daily.id, includeShare: true });
  assert.equal(accepted(await read(privateDaily.shareToken)).title, daily.title);
  rejected(await read(privatePost.shareToken.replace(/^./, char => char === 'A' ? 'B' : 'A')), 404, 'NOT_FOUND');
  rejected(await read(new URL(privatePost.images[0].url).pathname.split('/').at(-1)), 404, 'NOT_FOUND');
  rejected(await f.call(visitor, 'listPosts', { type: 'meal' }, alpha.id), 403, 'NOT_BOUND');
  rejected(await f.call(outsider, 'getPost', { id: post.id, includeShare: true }, beta.id), 404, 'NOT_FOUND');

  await calls(teacher, 'updatePost', { ...meal, id: post.id, revision: post.revision, note: '更新后的正文' });
  assert.equal(accepted(await read(privatePost.shareToken)).note, '更新后的正文');
  await expectImage(f, photoUrl, png, 'image/png');
  const { post: updated } = await calls(teacher, 'getPost', { id: post.id, includeShare: true });
  assert.equal(accepted(await read(updated.shareToken)).note, '更新后的正文');
  await calls(teacher, 'deletePost', { id: post.id });
  rejected(await read(updated.shareToken), 404, 'SHARED_RECORD_UNAVAILABLE');
  rejected(await read(privatePost.shareToken), 404, 'SHARED_RECORD_UNAVAILABLE');
  assert.equal((await f.get(photoUrl)).status, 404);

  const weekStart = '2030-07-15';
  const menuPhoto = accepted(await f.upload(teacher, alpha.id));
  const menu = (await calls(teacher, 'saveWeeklyMenu', {
    weekStart, days: [{ meat: '番茄牛腩' }, {}, {}, {}, {}], assetIds: [menuPhoto.id], revision: 0,
  })).menu;
  const menuShare = (await calls(parent, 'getWeeklyMenu', { weekStart, includeShare: true })).menu.shareToken;
  const sharedMenu = accepted(await read(menuShare));
  assert.equal(sharedMenu.weekStart, weekStart);
  assert.equal(sharedMenu.days[0].meat, '番茄牛腩');
  await expectImage(f, sharedMenu.images[0].url, png, 'image/png');
  await calls(teacher, 'saveWeeklyMenu', { weekStart, days: menu.days, assetIds: [], revision: menu.revision });
  assert.deepEqual(accepted(await read(menuShare)).images, []);
  await expectMissingImage(f, sharedMenu.images[0].url);

  const pdf = Buffer.from('%PDF-1.7\n');
  const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex');
  const uploadAttachment = async (name, kind, bytes) => {
    const form = new FormData();
    form.set('file', new Blob([bytes]), 'upload');
    form.set('name', name);
    form.set('kind', kind);
    return accepted(await f.post('/api/v1/homework/attachments', form, teacher, alpha.id));
  };
  const document = await uploadAttachment('反馈说明.pdf', 'file', pdf);
  const video = await uploadAttachment('讲解.mp4', 'video', mp4);
  const day = { studentId: child.id, date: futureDay, includeShare: true };
  const assignmentPhoto = accepted(await f.upload(parent, alpha.id));
  await calls(parent, 'addAssignment', { ...day, assetIds: [assignmentPhoto.id] });
  const { shareToken } = await calls(teacher, 'saveFeedback', {
    ...day, status: 'done', note: '本次反馈内容', attachmentIds: [document.id, video.id],
  });
  const sharedFeedback = accepted(await read(shareToken));
  const [attachment, clip] = sharedFeedback.attachments;
  const clipDetails = { id: video.id, name: '讲解.mp4', kind: 'video', size: mp4.length, url: clip.url, posterUrl: clip.url + '?poster=1' };
  assert.deepEqual(sharedFeedback, {
    type: 'feedback', title: '作业完成反馈', studentName: child.name, date: futureDay, status: 'done',
    note: '本次反馈内容', media: [clipDetails], images: [],
    attachments: [
      { id: document.id, name: '反馈说明.pdf', kind: 'file', size: pdf.length, url: attachment.url },
      clipDetails,
    ],
  });
  const response = await f.get(attachment.url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(await response.text(), pdf.toString());
  const range = await fetch(clip.url, { headers: { range: 'bytes=4-7' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'ftyp');
  await expectMissingImage(f, attachment.url.replace(document.id, assignmentPhoto.id));
  assert.equal((await calls(parent, 'getDay', day)).feedback.shareToken, undefined);
  rejected(await f.call(visitor, 'getDay', day, alpha.id), 403, 'NOT_BOUND');
  const teacherShare = (await calls(teacher, 'getDay', day)).feedback.shareToken;
  assert.deepEqual(Object.keys(accepted(await read(teacherShare))), Object.keys(sharedFeedback));
  await calls(teacher, 'saveFeedback', { ...day, status: 'done', note: '已更新反馈' });
  assert.equal(accepted(await read(shareToken)).note, '已更新反馈');
  assert.equal((await f.get(attachment.url)).status, 200);
  await f.archive(alpha.id, child.id);
  rejected(await read(shareToken), 404, 'SHARED_RECORD_UNAVAILABLE');
  assert.equal((await f.get(attachment.url)).status, 404);

  f.advance(10 * 365 * 24 * 60 * 60 * 1000);
  const dayAfterYears = accepted(await read(privateDaily.shareToken));
  assert.equal(dayAfterYears.title, daily.title);
  await expectImage(f, dayAfterYears.images[0].url, gif, 'image/gif');
});

test('小程序财务默认关闭，授权与撤权立即作用于既有教师会话', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  async function adminCookie(input) {
    const login = await f.adminRequest('POST', '/session', input);
    accepted(login);
    return login.response.headers.get('set-cookie').split(';')[0];
  }
  async function financeRequest(method, path, token, organizationId, input) {
    const response = await f.financeFetch(method, path, token, organizationId, input);
    return { response, body: await response.json() };
  }
  const teacher = await f.owner();
  const otherTeacher = await f.owner(beta);
  const parent = await f.login('fixture-finance-parent');
  await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const platformCookie = await adminCookie(f.adminLogin);
  const personnelLogin = { username: 'fixture-personnel', password: randomBytes(24).toString('base64url') };
  accepted(await f.adminRequest('POST', '/accounts', { ...personnelLogin, organizationIds: [alpha.id] }, platformCookie));
  const personnelCookie = await adminCookie(personnelLogin);
  const teacherPath = '/organizations/' + alpha.id + '/teachers/' + alpha.ownerOpenid;
  const grant = (canManageFinance, cookie = platformCookie) =>
    f.adminRequest('PATCH', teacherPath, { canManageFinance }, cookie);
  const stages = (token, organizationId = alpha.id) => financeRequest('GET', '/stages', token, organizationId);

  assert.equal((await f.good(teacher, 'getSession')).teacher.canManageFinance, false);
  rejected(await stages(undefined), 401, 'UNAUTHENTICATED');
  rejected(await stages(teacher), 403, 'FINANCE_FORBIDDEN');
  rejected(await stages(parent), 403, 'FINANCE_FORBIDDEN');
  rejected(await grant(true, personnelCookie), 403, 'FINANCE_FORBIDDEN');
  rejected(await grant('true'), 400, 'INVALID_INPUT');
  assert.equal(accepted(await grant(true)).teacher.canManageFinance, true);
  const session = await f.good(teacher, 'getSession');
  assert.equal(session.teacher.canReviewEnrollment, false);
  assert.equal(session.teacher.canManageFinance, true);
  assert.deepEqual(accepted(await stages(teacher)).items, []);
  rejected(await stages(teacher, beta.id), 409, 'ORG_CHANGED');
  rejected(await stages(otherTeacher, beta.id), 403, 'FINANCE_FORBIDDEN');
  assert.equal(accepted(await grant(false)).teacher.canManageFinance, false);
  rejected(await stages(teacher), 403, 'FINANCE_FORBIDDEN');
});

test('小程序财务凭证绑定账单和教师，提交可重试，导出及图片沿用机构权限', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const teacherPath = '/organizations/' + alpha.id + '/teachers/';
  const teacher = await f.owner();
  const secondId = 'fixture-finance-second-teacher';
  await f.admin.addTeacher(alpha.id, { openid: secondId, name: '备班老师', phone: '13800138000' });
  const second = await f.login(secondId, { organizationId: alpha.id });
  for (const id of [alpha.ownerOpenid, secondId]) {
    accepted(await f.adminRequest('PATCH', teacherPath + id, { canManageFinance: true }, cookie));
  }
  async function api(method, path, body, token = teacher) {
    const response = await f.financeFetch(method, path, token, alpha.id, body);
    return { response, body: await response.json() };
  }
  const { stage } = accepted(await api('POST', '/stages', { name: '秋季班' }));
  const { student: first } = await f.admin.addStudent(alpha.id, student);
  const { student: other } = await f.admin.addStudent(alpha.id, { ...student, name: '另一位同学' });
  const billsPath = '/stages/' + stage.id + '/bills';
  accepted(await api('POST', billsPath, { items: [{ studentId: first.id, due: 20000 }, { studentId: other.id, due: 30000 }] }));
  const { items } = accepted(await api('GET', billsPath));
  const bill = items.find((item) => item.studentId === first.id);
  const otherBill = items.find((item) => item.studentId === other.id);
  const billPath = '/bills/' + bill.id;
  function attachment(bytes = png) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/png' }), 'camera.png');
    return form;
  }
  const { id } = accepted(await api('POST', billPath + '/proofs', attachment()));
  const fields = { type: 'payment', amount: 9000, date: '2026-11-20', method: 'wechat', requestId: 'with-proof', proofIds: [id] };
  rejected(await api('POST', billPath + '/events', fields, second), 400, 'INVALID_UPLOAD');
  rejected(await api('POST', '/bills/' + otherBill.id + '/events', fields), 400, 'INVALID_UPLOAD');
  rejected(await api('POST', billPath + '/events', { ...fields, fullPayment: true, expectedBalance: 9999 }), 409, 'CONFLICT');
  const paid = accepted(await api('POST', billPath + '/events', fields));
  const paymentReplay = accepted(await api('POST', billPath + '/events', fields));
  assert.equal(paymentReplay.event.id, paid.event.id);
  assert.equal(paymentReplay.bill.net, 9000);
  const paymentWithoutProof = { ...fields, amount: 2000, requestId: 'without-proof', proofIds: undefined };
  const withoutProof = accepted(await api('POST', billPath + '/events', paymentWithoutProof));
  assert.deepEqual(withoutProof.event.photos, []);
  const withoutProofReplay = accepted(await api('POST', billPath + '/events', paymentWithoutProof));
  assert.equal(withoutProofReplay.event.id, withoutProof.event.id);
  assert.equal(withoutProofReplay.bill.net, 11000);
  rejected(await api('POST', billPath + '/events', { ...fields, requestId: 'used-proof' }), 400, 'INVALID_UPLOAD');
  const [photo] = paid.event.photos;
  assert.match(photo.url, /^\/api\/v1\/finance\/events\//);
  const photoPath = photo.url.slice('/api/v1/finance'.length);
  assert.equal((await f.financeFetch('GET', photoPath, undefined, alpha.id)).status, 401);
  const image = await f.financeFetch('GET', photoPath, teacher, alpha.id);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);

  const overview = { stageIds: [stage.id] };
  for (const response of [
    await f.financeFetch('GET', '/stages/' + stage.id + '/workbook?status=partial', teacher, alpha.id),
    await f.financeFetch('POST', '/overview/workbook', teacher, alpha.id, overview),
    await f.adminFetch('GET', '/organizations/' + alpha.id + '/finance/stages/' + stage.id + '/workbook', undefined, cookie),
    await f.adminFetch('POST', '/organizations/' + alpha.id + '/finance/overview/workbook', overview, cookie),
  ]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(response.headers.get('content-disposition'), /attachment.*\.xlsx/);
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  }

  const proofToExpire = accepted(await api('POST', billPath + '/proofs', attachment()));
  f.advance(15 * 60 * 1000);
  rejected(await api('POST', billPath + '/events', { ...fields, requestId: 'expired-proof', proofIds: [proofToExpire.id] }), 400, 'INVALID_UPLOAD');
  accepted(await f.adminRequest('PATCH', teacherPath + alpha.ownerOpenid, { canManageFinance: false }, cookie));
  assert.equal((await f.financeFetch('GET', photoPath, teacher, alpha.id)).status, 403);
});

test('Web 和小程序同步周菜谱文字与照片，修订冲突和图片权限按机构生效', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const owner = await f.owner();
  const parent = await f.login('menu-sync-parent');
  await f.joinOrganization(owner, parent, alpha.id, 'parent');

  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';', 1)[0];
  const base = '/organizations/' + alpha.id + '/meals';
  const weekStart = '2030-07-15';
  const menuPath = base + '/weekly-menu?weekStart=' + weekStart;
  const admin = (method, path, input) => f.adminRequest(method, path, input, cookie);
  const miniPhoto = accepted(await f.upload(owner, alpha.id));
  const days = Array.from({ length: 5 }, (_, index) => ({ meat: '炖鸡 ' + index, vegetable: '', soup: '' }));
  assert.equal(accepted(await admin('GET', menuPath)).menu, null);
  await f.good(owner, 'saveWeeklyMenu', { weekStart, days, revision: 0, assetIds: [miniPhoto.id] }, alpha.id);
  const fromMini = accepted(await admin('GET', menuPath)).menu;
  assert.equal(fromMini.revision, 1);
  assert.deepEqual(fromMini.days, days);
  assert.equal(fromMini.images[0].id, miniPhoto.id);

  const photo = new FormData();
  photo.append('file', new Blob([gif], { type: 'image/gif' }), 'menu-photo.gif');
  const fromAdmin = accepted(await admin('POST', base + '/photos', photo));
  const photoPath = fromAdmin.url.slice('/admin-api'.length);
  const draft = await f.adminFetch('GET', photoPath, undefined, cookie);
  assert.equal(draft.status, 200);
  assert.equal(draft.headers.get('content-type'), 'image/gif');
  assert.deepEqual(Buffer.from(await draft.arrayBuffer()), gif);

  const updates = { weekStart, days: days.map(item => ({ ...item, soup: '南瓜汤' })), revision: 1,
    assetIds: [miniPhoto.id, fromAdmin.id] };
  const manager = { username: 'menu-fixture-manager', password: randomBytes(18).toString('base64url') };
  accepted(await admin('POST', '/accounts', { ...manager, organizationIds: [alpha.id], menuKeys: ['meals'] }));
  const managerLogin = await f.adminRequest('POST', '/session', manager);
  accepted(managerLogin);
  const managerCookie = managerLogin.response.headers.get('set-cookie').split(';', 1)[0];
  rejected(await f.adminRequest('GET', photoPath, undefined, managerCookie), 404, 'NOT_FOUND');
  rejected(await f.adminRequest('PUT', base + '/weekly-menu', updates, managerCookie), 403, 'FORBIDDEN');

  const changed = accepted(await admin('PUT', base + '/weekly-menu', updates)).menu;
  assert.equal(changed.revision, 2);
  rejected(await admin('PUT', base + '/weekly-menu', updates), 409, 'MENU_CHANGED');
  const linked = await f.adminFetch('GET', photoPath, undefined, managerCookie);
  assert.equal(linked.status, 200);
  assert.deepEqual(Buffer.from(await linked.arrayBuffer()), gif);
  const parentMenu = (await f.good(parent, 'getWeeklyMenu', { weekStart }, alpha.id)).menu;
  assert.deepEqual(parentMenu.days, updates.days);
  assert.deepEqual(parentMenu.images.map(({ id }) => id), updates.assetIds);
  await expectImage(f, parentMenu.images[1].url, gif, 'image/gif');

  const betaBase = '/organizations/' + beta.id + '/meals';
  rejected(await admin('GET', betaBase + '/photos/' + miniPhoto.id), 404, 'NOT_FOUND');
  assert.equal(accepted(await admin('GET', betaBase + '/weekly-menu?weekStart=' + weekStart)).menu, null);
  rejected(await admin('GET', base + '/weekly-menu?weekStart=2030-07-16'), 400, 'INVALID_DATE');
});

test('Web 发布编辑餐食与小程序互通，分页、原记录保存和日常隔离兼容旧数据', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  const parent = await f.login('meal-sync-parent');
  await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';', 1)[0];
  const path = '/organizations/' + alpha.id + '/meals';
  const admin = (method, suffix, input) => f.adminRequest(method, path + suffix, input, cookie);

  const attachment = new FormData();
  attachment.append('file', new Blob([png], { type: 'image/png' }), 'meal-photo.png');
  const { id: photoId } = accepted(await admin('POST', '/photos', attachment));
  const input = { date: '2030-07-16', title: '网页发布餐食', note: '南瓜粥', assetIds: [photoId], requestId: 'web-meal-01' };
  const { post } = accepted(await admin('POST', '/posts', input));
  assert.equal(post.id, accepted(await admin('POST', '/posts', input)).post.id);
  const link = '/posts/' + post.id;
  const miniCreated = (await f.good(parent, 'getPost', { id: post.id }, alpha.id)).post;
  assert.equal(miniCreated.title, input.title);
  await expectImage(f, miniCreated.images[0].url, png, 'image/png');

  const miniMeal = (await f.good(teacher, 'publishPost', { type: 'meal', date: futureDay, title: '小程序餐食' }, alpha.id)).post;
  const dailyPhoto = accepted(await f.upload(teacher, alpha.id));
  const daily = (await f.good(teacher, 'publishPost', { type: 'daily', date: input.date,
    title: '小程序日常', assetIds: [dailyPhoto.id] }, alpha.id)).post;
  const first = accepted(await admin('GET', '/posts?page=1&pageSize=1'));
  assert.equal(first.total, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.items[0].id, post.id);
  assert.equal(first.items[0].photoCount, 1);
  assert.equal(accepted(await admin('GET', '/posts?page=2&pageSize=1')).items[0].id, miniMeal.id);
  const { post: sameDay } = accepted(await admin('POST', '/posts', { date: input.date, title: '同一天第二条餐食' }));
  const betaPath = '/organizations/' + beta.id + '/meals/posts';
  const { post: outside } = accepted(await f.adminRequest('POST', betaPath, { date: input.date, title: '其他机构当天餐食' }, cookie));
  const filter = '?date=' + input.date;
  const filteredFirst = accepted(await admin('GET', '/posts' + filter + '&page=1&pageSize=1'));
  const filteredSecond = accepted(await admin('GET', '/posts' + filter + '&page=2&pageSize=1'));
  assert.equal(filteredFirst.total, 2);
  assert.equal(filteredFirst.hasMore, true);
  assert.equal(filteredSecond.total, 2);
  assert.equal(filteredSecond.hasMore, false);
  assert.deepEqual(new Set([...filteredFirst.items, ...filteredSecond.items].map(item => item.id)), new Set([post.id, sameDay.id]));
  assert.equal(accepted(await admin('GET', '/posts?date=')).total, 3);
  assert.deepEqual(accepted(await admin('GET', '/posts?date=2030-07-30')).items, []);
  assert.deepEqual(accepted(await f.adminRequest('GET', betaPath + filter, undefined, cookie)).items.map(item => item.id), [outside.id]);
  rejected(await admin('GET', '/posts?date=2030-02-30'), 400, 'INVALID_DATE');
  const range = '?startDate=2030-07-14&endDate=2030-07-16&pageSize=2';
  const rangeFirst = accepted(await admin('GET', '/posts' + range + '&page=1'));
  assert.equal(rangeFirst.total, 3);
  assert.deepEqual(new Set(rangeFirst.items.map(item => item.id)), new Set([post.id, sameDay.id]));
  assert.deepEqual(accepted(await admin('GET', '/posts' + range + '&page=2')).items.map(item => item.id), [miniMeal.id]);
  assert.deepEqual(accepted(await admin('GET', '/posts?endDate=2030-07-15')).items.map(item => item.id), [miniMeal.id]);
  rejected(await admin('GET', '/posts?startDate=2030-07-16&endDate=2030-07-14'), 400, 'INVALID_DATE');
  rejected(await admin('GET', '/posts/' + daily.id), 404, 'NOT_FOUND');
  rejected(await admin('PATCH', '/posts/' + daily.id, { ...input, revision: 0 }), 404, 'NOT_FOUND');
  rejected(await admin('DELETE', '/posts/' + daily.id), 404, 'NOT_FOUND');
  rejected(await admin('GET', '/photos/' + dailyPhoto.id), 404, 'NOT_FOUND');

  const edit = { ...input, title: '网页重新发布', requestId: 'web-meal-edit-01', revision: 0 };
  const { post: revised } = accepted(await admin('PATCH', link, edit));
  assert.equal(revised.revision, 1);
  assert.equal(accepted(await admin('PATCH', link, edit)).post.revision, 1);
  await f.good(teacher, 'updatePost', { ...edit, id: post.id, type: 'meal', requestId: 'mini-meal-edit',
    title: '小程序接着修改', revision: 1 }, alpha.id);
  const afterMini = accepted(await admin('GET', link)).post;
  assert.equal(afterMini.title, '小程序接着修改');
  rejected(await admin('PATCH', link, edit), 409, 'CONFLICT');

  assert.equal(accepted(await admin('DELETE', link)).id, post.id);
  assert.deepEqual(accepted(await admin('GET', '/posts' + filter)).items.map(item => item.id), [sameDay.id]);
  rejected(await f.call(parent, 'getPost', { id: post.id }, alpha.id), 404, 'NOT_FOUND');
  rejected(await admin('GET', '/photos/' + photoId), 404, 'NOT_FOUND');
  await expectMissingImage(f, miniCreated.images[0].url);
});

test('实用工具目录由平台统一管理，机构控制入口和广告，用户按分类和工具可见权限过滤', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  const parent = await f.login('tools-fixture-parent');
  const guest = await f.login('tools-fixture-guest', { organizationId: alpha.id });
  await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  await f.joinOrganization(await f.owner(beta), parent, beta.id, 'parent');
  await f.good(parent, 'selectOrganization', { organizationId: alpha.id });

  async function adminCookie(credentials) {
    const login = await f.adminRequest('POST', '/session', credentials);
    accepted(login);
    return login.response.headers.get('set-cookie').split(';', 1)[0];
  }
  const platformCookie = await adminCookie(f.adminLogin);
  const manager = { username: 'tools-fixture-admin', password: randomBytes(18).toString('base64url') };
  accepted(await f.adminRequest('POST', '/accounts', { ...manager, organizationIds: [alpha.id] }, platformCookie));
  const managerCookie = await adminCookie(manager);
  const path = (id) => '/organizations/' + id + '/tools';
  const admin = (method, body, cookie = platformCookie, id = alpha.id) => f.adminRequest(method, path(id), body, cookie);
  const catalog = (method, body, cookie = platformCookie) => f.adminRequest(method, '/tools/catalog', body, cookie);
  const mini = (token, input = {}, org = alpha.id) => f.good(token, 'listTools', input, org);
  const banners = (token, org = alpha.id) => f.good(token, 'getBannerSettings', {}, org);
  const defaultBanners = {
    tools: true, profile: true, work: true, mealPost: true,
    dailyPost: true, weeklyMenu: true, toolDetail: true,
  };

  rejected(await f.adminRequest('GET', path(alpha.id)), 401, 'UNAUTHENTICATED');
  rejected(await admin('GET', undefined, managerCookie), 403, 'TOOLS_FORBIDDEN');
  rejected(await f.adminRequest('GET', '/tools/catalog'), 401, 'UNAUTHENTICATED');
  rejected(await catalog('GET', undefined, managerCookie), 403, 'FORBIDDEN');
  rejected(await catalog('PUT', { revision: 0, categories: [] }, managerCookie), 403, 'FORBIDDEN');
  const initial = accepted(await catalog('GET'));
  assert.deepEqual(initial.settings, { revision: 0, categories: [] });
  const defaultSettings = { enabled: true, adsEnabled: true, revision: 0, banners: defaultBanners };
  assert.deepEqual(accepted(await admin('GET')).settings, defaultSettings);
  const { organization: created } = accepted(await f.adminRequest('POST', '/organizations',
    { id: 'tools-defaults', name: '新建测试机构' }, platformCookie));
  assert.deepEqual(accepted(await admin('GET', undefined, platformCookie, created.id)).settings, defaultSettings);
  assert.deepEqual(initial.availableTools.map(({ key }) => key), [
    'focus-timer', 'unit-converter', 'date-calculator', 'image-compressor', 'sst-make',
    'zitie-strokes', 'zitie-hanzi', 'zitie-number', 'zitie-pinyin', 'zitie-letters', 'zitie-words',
    'sd-make', 'rmb-practice', 'photo-solving', 'handwriting-erase', 'pybz', 'kpyxhz', 'story-library', 'idiom-stories',
  ]);
  assert.deepEqual(initial.availableTools.slice(-14).map(({ name }) => name), [
    '基础笔画', '汉字描红', '数字描红', '拼音描红', '英文字母', '英文单词',
    '数独生成', '认识人民币', '拍照解题', '试卷手写擦除', '拼音标注', '看拼音写汉字', '启蒙故事', '成语故事',
  ]);
  assert.deepEqual(initial.iconOptions.map(({ key }) => key), [
    'toolbox', 'timer', 'ruler', 'calendar', 'gallery', 'school', 'homework', 'document', 'qr', 'meal', 'message', 'search',
  ]);
  assert.equal(initial.iconOptions[0].name, '工具箱');
  rejected(await f.call(guest, 'listTools', {}, alpha.id), 403, 'NOT_BOUND');
  rejected(await f.call(guest, 'getBannerSettings', {}, alpha.id), 403, 'NOT_BOUND');
  assert.deepEqual(await f.good(guest, 'listTools'), { enabled: true, categories: [] });
  assert.deepEqual(await f.good(guest, 'getBannerSettings'), {
    banners: { tools: true, profile: true, work: false, mealPost: false, dailyPost: false, weeklyMenu: false, toolDetail: true },
  });
  rejected(await f.call(guest, 'getDay', { date: futureDay }), 403, 'NOT_BOUND');
  rejected(await f.call(guest, 'listPosts', { type: 'meal' }), 403, 'NOT_BOUND');
  assert.deepEqual(await banners(parent), { banners: defaultBanners });
  assert.equal((await f.good(teacher, 'getSession')).toolsEnabled, true);
  assert.deepEqual(await mini(parent), { enabled: true, categories: [] });

  rejected(await f.adminRequest('PATCH', '/accounts/' + manager.username, { menuKeys: ['tools'] }, platformCookie),
    400, 'INVALID_INPUT');
  rejected(await admin('PUT', { enabled: true, revision: 0 }, managerCookie), 403, 'TOOLS_FORBIDDEN');
  rejected(await admin('GET', undefined, managerCookie, beta.id), 403, 'FORBIDDEN');
  const tool = (key, parentVisible, teacherVisible) => ({ key, parentVisible, teacherVisible });
  const defaults = { icon: '', iconId: '', adEnabled: false, adProbability: 0, teacherAdExempt: false };
  const timerSetting = { ...defaults, icon: 'timer', adEnabled: true, adProbability: 100, teacherAdExempt: true };
  const calendarSetting = { ...defaults, icon: 'calendar', adEnabled: true };
  const messageSetting = { ...defaults, icon: 'message', adEnabled: true, adProbability: 20, teacherAdExempt: true };
  const familySetting = { ...defaults, adProbability: 35 };
  const categories = [
    { id: 'learning', name: ' 学习辅助 ', parentVisible: true, teacherVisible: false,
      tools: [{ ...tool('focus-timer', true, true), name: ' 学习专注钟 ', ...timerSetting }, tool('image-compressor', false, true)] },
    { id: 'daily', name: '日常工具', parentVisible: true, teacherVisible: true,
      tools: [tool('unit-converter', true, false), { ...tool('date-calculator', false, true), ...calendarSetting },
        tool('focus-timer', false, false), { ...tool(' teacher-notice_2 ', false, true), name: ' 教师通知 ', ...messageSetting },
        { ...tool('family-notice', true, false), name: '家长通知', ...familySetting },
      ] },
    { id: 'empty', name: '空分类', parentVisible: true, teacherVisible: true, tools: [] },
  ];

  const draft = { revision: 0, categories };
  const organizationDraft = { enabled: true, revision: 0 };
  rejected(await admin('PUT', { ...organizationDraft, enabled: 'true' }), 400, 'INVALID_INPUT');
  rejected(await admin('PUT', { ...organizationDraft, adsEnabled: 'false' }), 400, 'INVALID_INPUT');
  rejected(await admin('PUT', { ...organizationDraft, categories }), 400, 'INVALID_INPUT');
  rejected(await catalog('PUT', { ...draft, categories: [...categories, categories[0]] }), 400, 'INVALID_INPUT');
  rejected(await catalog('PUT', { ...draft, categories: [{ ...categories[0], tools: [tool('unlisted-tool', true, true)] }] }),
    400, 'INVALID_INPUT');
  for (const invalidTools of [
    [{ ...tool('focus-timer', true, true), name: '   ' }],
    [{ ...tool('wrong/path', true, true), name: '名称' }],
    [{ ...tool('family-notice', true, true), name: '超'.repeat(33) }],
    [categories[0].tools[0], { ...tool(' focus-timer ', true, true), name: '重复标识' }],
    ...['true', null].map(adEnabled => [{ ...tool('focus-timer', true, true), adEnabled }]),
    ...['20', null, 0.5, -1, 101].map(adProbability => [{ ...tool('focus-timer', true, true), adProbability }]),
    ...['true', null, 1].map(teacherAdExempt => [{ ...tool('focus-timer', true, true), teacherAdExempt }]),
    ...['unknown-icon', null, 1].map(icon => [{ ...tool('focus-timer', true, true), icon }]),
  ]) {
    rejected(await catalog('PUT', { ...draft, categories: [{ ...categories[0], tools: invalidTools }] }),
      400, 'INVALID_INPUT');
  }
  rejected(await catalog('PUT', { ...draft, categories: [{ ...categories[0], teacherVisible: 'false' }] }), 400, 'INVALID_INPUT');
  for (const invalidBanners of [null, [], { tools: 'false' }, { profile: 1 }, { unsupported: false }, JSON.parse('{"__proto__":true}')]) {
    rejected(await admin('PUT', { ...organizationDraft, banners: invalidBanners }), 400, 'INVALID_INPUT');
  }

  const bannerChanges = { tools: false, work: false };
  const configuredBanners = { ...defaultBanners, ...bannerChanges };
  const saved = accepted(await catalog('PUT', draft));
  assert.equal(saved.settings.revision, 1);
  const alphaSettings = accepted(await admin('PUT', { ...organizationDraft, banners: bannerChanges })).settings;
  assert.deepEqual(alphaSettings, { enabled: true, adsEnabled: true, revision: 1, banners: configuredBanners });
  assert.deepEqual(await banners(teacher), { banners: configuredBanners });
  assert.deepEqual(await banners(parent), { banners: configuredBanners });
  assert.equal(saved.settings.categories[0].name, '学习辅助');
  assert.deepEqual(saved.settings.categories[0].tools[0], { ...tool('focus-timer', true, true), name: '学习专注钟', ...timerSetting });
  assert.deepEqual(saved.settings.categories[1].tools[3], { ...tool('teacher-notice_2', false, true), name: '教师通知', ...messageSetting });
  assert.deepEqual(saved.iconOptions, initial.iconOptions);
  assert.equal(saved.settings.categories[1].tools.length, 5);
  assert.deepEqual(accepted(await catalog('GET')), saved);
  rejected(await catalog('PUT', draft), 409, 'CONFLICT');
  rejected(await admin('PUT', organizationDraft), 409, 'CONFLICT');
  assert.equal((await f.good(teacher, 'getSession')).toolsEnabled, true);
  assert.equal((await f.good(parent, 'getSession')).toolsEnabled, true);
  assert.deepEqual(await mini(parent, { role: 'teacher', organizationId: beta.id }), {
    enabled: true,
    categories: [
      { id: 'learning', name: '学习辅助', tools: [{ key: 'focus-timer', name: '学习专注钟', iconUrl: '', ...timerSetting }] },
      { id: 'daily', name: '日常工具', tools: [{ key: 'unit-converter', name: '单位换算', iconUrl: '', ...defaults },
        { key: 'family-notice', name: '家长通知', iconUrl: '', ...familySetting }] },
    ],
  });
  assert.deepEqual(await mini(teacher), { enabled: true, categories: [
    { id: 'daily', name: '日常工具', tools: [{ key: 'date-calculator', name: '日期计算', iconUrl: '', ...calendarSetting },
      { key: 'teacher-notice_2', name: '教师通知', iconUrl: '', ...messageSetting }] },
  ] });
  rejected(await f.call(parent, 'listTools', {}, beta.id), 409, 'ORG_CHANGED');
  rejected(await f.call(parent, 'getBannerSettings', {}, beta.id), 409, 'ORG_CHANGED');
  assert.equal((await f.good(parent, 'selectOrganization', { organizationId: beta.id })).toolsEnabled, true);
  assert.deepEqual(await banners(parent, beta.id), { banners: defaultBanners });
  const betaTools = await mini(parent, {}, beta.id);
  assert.deepEqual(await f.good(guest, 'listTools'), betaTools);
  assert.deepEqual(await f.good(parent, 'listTools'), betaTools);
  assert.equal(betaTools.categories[0].tools[0].name, '学习专注钟');
  assert.equal(betaTools.categories[0].tools[0].adEnabled, true);
  await f.good(parent, 'selectOrganization', { organizationId: alpha.id });

  const adsOff = accepted(await admin('PUT', { ...alphaSettings, adsEnabled: false })).settings;
  assert.equal(adsOff.enabled, true);
  assert.equal(adsOff.adsEnabled, false);
  assert.deepEqual(adsOff.banners, configuredBanners);
  const offBanners = Object.fromEntries(Object.keys(defaultBanners).map(key => [key, false]));
  assert.deepEqual(await banners(parent), { banners: offBanners });
  assert.deepEqual(await banners(teacher), { banners: offBanners });
  assert.deepEqual(await f.good(guest, 'listTools'), betaTools);
  const ineffectiveAds = await mini(parent);
  assert.equal(ineffectiveAds.enabled, true);
  assert.deepEqual(ineffectiveAds.categories[0].tools[0], {
    ...betaTools.categories[0].tools[0], adEnabled: false,
  });
  assert.equal(accepted(await catalog('GET')).settings.categories[0].tools[0].adEnabled, true);
  await f.good(parent, 'selectOrganization', { organizationId: beta.id });
  assert.deepEqual(await mini(parent, {}, beta.id), betaTools);
  assert.deepEqual(await banners(parent, beta.id), { banners: defaultBanners });
  await f.good(parent, 'selectOrganization', { organizationId: alpha.id });

  const partial = accepted(await admin('PUT', {
    enabled: true, revision: adsOff.revision, banners: { work: true },
  })).settings;
  assert.equal(partial.adsEnabled, false);
  assert.deepEqual(await banners(parent), { banners: offBanners });
  const adsOn = accepted(await admin('PUT', { ...partial, adsEnabled: true })).settings;
  assert.deepEqual(await banners(parent), { banners: { ...configuredBanners, work: true } });
  assert.deepEqual(await mini(parent), betaTools);

  await f.admin.updateTeacher(alpha.id, alpha.ownerOpenid, { status: 'disabled' });
  rejected(await f.call(teacher, 'listTools', {}, alpha.id), 403, 'NOT_BOUND');
  rejected(await f.call(teacher, 'getBannerSettings', {}, alpha.id), 403, 'NOT_BOUND');
  const toolsOff = accepted(await admin('PUT', { ...adsOn, enabled: false })).settings;
  assert.deepEqual(toolsOff.banners, { ...configuredBanners, work: true });
  assert.equal((await f.good(parent, 'getSession')).toolsEnabled, false);
  assert.deepEqual(await mini(parent), { enabled: false, categories: [] });
  assert.deepEqual(await banners(parent), { banners: toolsOff.banners });
});

test('认识人民币的闯关数量可后台配置，旧客户端保存其他字段时保留配置', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  async function adminCookie() {
    const login = await f.adminRequest('POST', '/session', f.adminLogin);
    accepted(login);
    return login.response.headers.get('set-cookie').split(';', 1)[0];
  }
  let cookie = await adminCookie();
  const catalog = (method, body) => f.adminRequest(method, '/tools/catalog', body, cookie);
  const tool = { key: 'rmb-practice', parentVisible: true, teacherVisible: true, adEnabled: true, adProbability: 100 };
  const math = { id: 'math', name: '数学工具', parentVisible: true, teacherVisible: true };
  const save = (revision, entry, extra = []) => catalog('PUT', { revision, categories: [{ ...math, tools: [entry, ...extra] }] });
  const first = accepted(await save(0, tool));
  assert.equal(first.settings.categories[0].tools[0].name, '认识人民币');
  assert.deepEqual(first.settings.categories[0].tools[0].rmbPractice, { regularBeforeBonus: 3, bonusOrdersPerSet: 5 });
  for (const rmbPractice of [
    null, [], {}, { regularBeforeBonus: -1, bonusOrdersPerSet: 2 }, { regularBeforeBonus: 101, bonusOrdersPerSet: 2 },
    { regularBeforeBonus: '2', bonusOrdersPerSet: 5 }, { regularBeforeBonus: 4, bonusOrdersPerSet: 2.5 },
    { regularBeforeBonus: 1, bonusOrdersPerSet: 0 }, { regularBeforeBonus: 1, bonusOrdersPerSet: 51 },
  ]) {
    rejected(await save(first.settings.revision, { ...tool, rmbPractice }), 400, 'INVALID_INPUT');
  }

  const rmbPractice = { regularBeforeBonus: 0, bonusOrdersPerSet: 50 };
  const other = { key: 'sd-make', parentVisible: true, teacherVisible: true, rmbPractice };
  const saved = accepted(await save(first.settings.revision, { ...tool, rmbPractice }, [other]));
  rejected(await save(first.settings.revision, tool), 409, 'CONFLICT');
  accepted(await save(saved.settings.revision, { ...tool, teacherAdExempt: true }, [other]));
  await f.reopenStore();
  cookie = await adminCookie();
  const { tools } = accepted(await catalog('GET')).settings.categories[0];
  assert.deepEqual(tools[0].rmbPractice, rmbPractice);
  assert.equal(tools[0].teacherAdExempt, true);
  assert.equal(Object.hasOwn(tools[1], 'rmbPractice'), false);

  const settings = f.scope(alpha.id).collection('mmw_config').doc('utility-tools');
  await settings.set({ data: { enabled: true, revision: 1, adsEnabled: false } });
  const visible = (await f.good(teacher, 'listTools', {}, alpha.id)).categories[0].tools;
  assert.deepEqual(visible[0].rmbPractice, rmbPractice);
  assert.equal(visible[0].adEnabled, false);
  assert.equal(visible[0].adProbability, 100);
  assert.equal(visible[0].teacherAdExempt, true);
  assert.equal(Object.hasOwn(visible[1], 'rmbPractice'), false);
});

test('拍照解题按机构与分类可见性授权，签名请求按预处理图读取题框及流式答案', async (t) => {
  const providerCalls = [];
  let enabled = false;
  let youdaoConfig = {};
  let youdaoResponse = { errorCode: '0', Result: { regions: [{ boundingBox: '20,30,140,30,140,210,20,210' }] } };
  const processed = createCanvas(400, 200).toBuffer('image/png');
  const processedImageUrl = `data:image/png;base64,${processed.toString('base64')}`;
  const cutResults = [{ cut_points: [{ x: 40, y: 20 }, { x: 280, y: 140 }], ocr_result: { page_text: '仅供上游使用' } }];
  let cutResponse = { Result: { cut_results: cutResults, preprocessed_image_base64: processedImageUrl, orientation: 3 } };
  let cutStatus = 200;
  const photoSolving = createPhotoSolving({
    now: () => Date.UTC(2026, 10, 24, 12, 34, 56, 789),
    settings: { read: async () => ({ enabled, botId: '123456', accessKeyId: 'fixture-key', secretAccessKey: 'fixture-secret', ...youdaoConfig }) },
    async fetchImpl(input, options) {
      const url = new URL(input);
      providerCalls.push({ url, options });
      if (url.hostname === 'openapi.youdao.com') return Response.json(youdaoResponse);
      if (url.searchParams.get('Action') === 'EduQuestionCut') {
        return Response.json(cutResponse, { status: cutStatus });
      }
      const content = Buffer.from([
        'data: {"value_add_signal":{"learning":true},"choices":[]}\r\n\r\n',
        'data: {"choices":[{"delta":{"content":"步骤一"}}]}\r\n\r\n',
        'data: {"choices":[{"delta":{"content":"：结果为 12。"}}]}\n\n',
        'data: [DONE]\n\n',
      ].join(''));
      const split = content.indexOf(Buffer.from('步骤一')) + 1;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(content.subarray(0, split));
        controller.enqueue(content.subarray(split));
        controller.close();
      } }));
    },
  });
  const f = await fixture(t, { withAdmin: true, photoSolving });
  const teacher = await f.owner();
  const guest = await f.login('photo-solving-guest', { organizationId: alpha.id });
  const config = f.scope(alpha.id).collection('mmw_config').doc('utility-tools');
  await config.set({ data: { enabled: true, revision: 1, adsEnabled: false } });
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';', 1)[0];
  const tool = { key: 'photo-solving', teacherVisible: true, parentVisible: false };
  accepted(await f.adminRequest('PUT', '/tools/catalog', {
    revision: 0, categories: [
      { id: 'homework', name: '作业工具', teacherVisible: true, parentVisible: true, tools: [tool] },
      { id: 'hidden', name: '隐藏分类', teacherVisible: false, parentVisible: true, tools: [tool] },
    ],
  }, cookie));
  const bytes = createCanvas(200, 300).toBuffer('image/png');
  function upload({ operation = 'cut', categoryId = 'homework', token = teacher, org = alpha.id, image = bytes, mode } = {}) {
    const body = new FormData();
    body.set('categoryId', categoryId);
    if (mode !== undefined) body.set('mode', mode);
    body.set('image', new Blob([image], { type: 'image/png' }), 'fixture.png');
    return f.post(`/api/v1/tools/photo-solving/${operation}`, body, token, org);
  }
  rejected(await upload({ token: null }), 401, 'UNAUTHENTICATED');
  rejected(await upload({ token: guest }), 403, 'NOT_BOUND');
  rejected(await upload({ org: beta.id }), 409, 'ORG_CHANGED');
  rejected(await upload({ categoryId: 'hidden' }), 403, 'FORBIDDEN');
  rejected(await upload({ categoryId: 'invalid category' }), 400, 'INVALID_INPUT');
  rejected(await upload(), 503, 'PHOTO_SOLVING_UNAVAILABLE');
  const intent = { categoryId: 'homework', submissionId: 'photo-solving-disabled-0001' };
  rejected(await f.post('/api/v1/tools/photo-solving/prepare', intent, teacher, alpha.id), 503, 'PHOTO_SOLVING_UNAVAILABLE');
  assert.equal(providerCalls.length, 0);
  enabled = true;
  rejected(await upload({ image: png }), 400, 'INVALID_UPLOAD');
  assert.deepEqual(accepted(await upload()), {
    boxes: [{ x: 0.1, y: 0.1, width: 0.6, height: 0.6 }], preprocessedImageBase64: processedImageUrl,
  });
  assert.deepEqual(accepted(await upload({ operation: 'solve' })), { answer: '步骤一：结果为 12。', learning: true });
  assert.deepEqual(providerCalls.map(call => call.url.searchParams.get('Action')), ['EduQuestionCut', 'ChatCompletion']);
  for (const call of providerCalls) {
    assert.equal(call.url.origin, 'https://mercury.volcengineapi.com');
    assert.equal(call.url.searchParams.get('Version'), '2026-01-01');
    assert.equal(call.options.headers['x-date'], '20261124T123456Z');
    assert.match(call.options.headers.authorization, /\/20261124\/cn-north-1\/ask_echo\/request[\s\S]*Signature=[a-f0-9]{64}$/);
  }
  const [cut, solve] = providerCalls.map(call => JSON.parse(call.options.body));
  const imageUrl = `data:image/png;base64,${bytes.toString('base64')}`;
  assert.deepEqual(cut, {
    image_base64: imageUrl, cut_type: 'snap_qa', enable_image_dewarp: true, enable_orientation_classification: true,
  });
  assert.equal(solve.bot_id, '123456');
  assert.equal(solve.stream, true);
  assert.equal(solve.extension_options.learn_mode, 'auto_learning');
  assert.equal(solve.messages[0].content.find(item => item.type === 'image_url').image_url.url, imageUrl);
  cutResponse = { Result: { cut_results: [] } };
  assert.deepEqual(accepted(await upload()), { boxes: [] });
  cutResponse = { Result: { cut_results: cutResults } };
  rejected(await upload(), 502, 'PHOTO_SOLVING_UPSTREAM');
  cutResponse = { Result: { cut_results: cutResults, preprocessed_image_base64: processedImageUrl + '#' } };
  rejected(await upload(), 502, 'PHOTO_SOLVING_UPSTREAM');
  cutResponse.Result.preprocessed_image_base64 = `data:image/png;base64,${processed.subarray(0, 33).toString('base64')}`;
  rejected(await upload(), 502, 'PHOTO_SOLVING_UPSTREAM');
  cutResponse = { ResponseMetadata: { Error: { Code: '700400', Message: '切题功能未开启' } } };
  const cutDisabled = await upload();
  rejected(cutDisabled, 503, 'PHOTO_SOLVING_CUT_DISABLED');
  assert.equal(cutDisabled.body.error.message, '自动切题暂未开通，可手动框选题目。');
  cutStatus = 403;
  cutResponse = { ResponseMetadata: { Error: { CodeN: 700400 } } };
  rejected(await upload(), 503, 'PHOTO_SOLVING_CUT_DISABLED');
  cutResponse = { ResponseMetadata: { Error: { Code: 'SignatureDoesNotMatch', Message: 'upstream private details' } } };
  const signatureRejected = await upload();
  rejected(signatureRejected, 502, 'PHOTO_SOLVING_UPSTREAM');
  assert.doesNotMatch(JSON.stringify(signatureRejected.body), /upstream private details/);
  const previousCount = providerCalls.length;
  rejected(await upload({ operation: 'solve', mode: 'unknown' }), 400, 'INVALID_INPUT');
  rejected(await upload({ operation: 'solve', mode: 'deep' }), 400, 'INVALID_INPUT');
  assert.equal(providerCalls.length, previousCount);
  assert.deepEqual(accepted(await upload({ operation: 'solve', mode: 'fast' })), { answer: '步骤一：结果为 12。', learning: true });
  assert.equal(JSON.parse(providerCalls.at(-1).options.body).model, undefined);

  youdaoConfig = { youdaoAppId: 'fixture-youdao-key', youdaoAppSecret: 'fixture-youdao-secret' };
  assert.deepEqual(accepted(await upload()), { boxes: [{ x: 0.1, y: 0.1, width: 0.6, height: 0.6 }] });
  assert.equal(providerCalls.at(-1).url.href, 'https://openapi.youdao.com/cut_question');
  assert.equal(new URLSearchParams(providerCalls.at(-1).options.body).get('q'), bytes.toString('base64'));
  youdaoResponse = { errorCode: '110' };
  const beforeDisabled = providerCalls.length;
  rejected(await upload(), 503, 'PHOTO_SOLVING_CUT_DISABLED');
  assert.equal(providerCalls.length, beforeDisabled + 1);
  assert.deepEqual(accepted(await upload({ operation: 'solve' })), { answer: '步骤一：结果为 12。', learning: true });
  assert.equal(providerCalls.at(-1).url.searchParams.get('Action'), 'ChatCompletion');
});

test('试卷手写擦除使用合合、独立校验激励次数，选题仍用有道', async (t) => {
  const original = createCanvas(200, 300).toBuffer('image/png');
  const erasedCanvas = createCanvas(200, 300);
  erasedCanvas.getContext('2d').fillRect(0, 0, 10, 10);
  const erasedImage = erasedCanvas.toBuffer('image/png');
  const erased = erasedImage.toString('base64');
  const textinEndpoint = 'https://api.textin.com/ai/service/v1/handwritten_erase';
  const youdaoCutEndpoint = 'https://openapi.youdao.com/cut_question';
  const youdaoRecognitionEndpoint = 'https://openapi.youdao.com/ocr_formula';
  const youdao = { youdaoAppId: 'cut-fixture', youdaoAppSecret: 'cut-fixture-secret' };
  const textin = { textinAppId: 'textin-fixture', textinSecretCode: 'textin-secret-fixture' };
  const calls = [];
  let textinReply = { code: 200, result: { image: erased } };
  let account = { ...youdao, ...textin };
  const photoSolving = createPhotoSolving({
    settings: { read: async () => account },
    async fetchImpl(url, options) {
      if (url === textinEndpoint) {
        calls.push({ url, headers: options.headers, bytes: options.body });
        return Response.json(textinReply);
      }
      calls.push({ url, params: new URLSearchParams(options.body) });
      if (url === youdaoRecognitionEndpoint) return Response.json({ errorCode: 0, Result: { regions: [
        { lines: [[{ type: 'text', text: '计算 ' }, { type: 'formula', text: '\\frac{1}{2}' }]] },
      ] } });
      assert.equal(url, youdaoCutEndpoint);
      return Response.json({
        errorCode: '0', Result: { regions: [{ boundingBox: '20,30,140,30,140,210,20,210' }] },
      });
    },
  });
  const f = await fixture(t, { withAdmin: true, photoSolving });
  const teacher = await f.owner();
  await f.scope(alpha.id).collection('mmw_config').doc('utility-tools')
    .set({ data: { enabled: true, revision: 1, adsEnabled: true } });
  const guest = await f.login('erase-fixture-guest');
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';', 1)[0];
  const ads = { freeUses: 1, rewardUses: 3 };
  accepted(await f.adminRequest('PUT', '/tools/catalog', {
    revision: 0, categories: [{
      id: 'homework', name: '作业工具', teacherVisible: true, parentVisible: true, tools: [
        { key: 'photo-solving', teacherVisible: true, parentVisible: true },
        { key: 'handwriting-erase', teacherVisible: true, parentVisible: true, adEnabled: true,
          adProbability: 100, handwritingEraseAd: ads },
      ],
    }],
  }, cookie));
  const catalog = await f.good(teacher, 'listTools', {}, alpha.id);
  assert.deepEqual(catalog.categories[0].tools.find(tool => tool.key === 'handwriting-erase').handwritingEraseAd, ads);
  const first = 'erase-fixture-submission-first';
  const second = 'erase-fixture-submission-second';
  const third = 'erase-fixture-submission-third';
  const request = (operation, submissionId, token = teacher, org = alpha.id) =>
    f.post('/api/v1/tools/handwriting-erase/' + operation, { categoryId: 'homework', submissionId }, token, org);
  function upload(operation, submissionId, image = original, token = teacher, org = alpha.id) {
    const body = new FormData();
    body.set('categoryId', 'homework');
    if (submissionId) body.set('submissionId', submissionId);
    body.set('image', new Blob([image], { type: 'image/png' }), 'worksheet.png');
    return f.post('/api/v1/tools/handwriting-erase/' + operation, body, token, org);
  }

  rejected(await upload('erase', first), 409, 'HANDWRITING_ERASE_PERMIT_REQUIRED');
  assert.deepEqual(accepted(await request('prepare', first)), { state: 'ready', rewardUses: 3, remaining: 0 });
  assert.deepEqual(accepted(await request('prepare', first)), { state: 'ready', rewardUses: 3, remaining: 0 });
  assert.deepEqual(accepted(await upload('erase', first)), { imageBase64: 'data:image/png;base64,' + erased });
  assert.deepEqual(calls, [{
    url: textinEndpoint, bytes: original,
    headers: { 'content-type': 'application/octet-stream', 'x-ti-app-id': textin.textinAppId, 'x-ti-secret-code': textin.textinSecretCode },
  }]);
  assert.equal(accepted(await request('prepare', second)).state, 'ad_required');
  rejected(await upload('erase', second), 403, 'HANDWRITING_ERASE_AD_REQUIRED');
  const rewards = await Promise.all([request('reward', second), request('reward', second)]);
  assert.deepEqual(rewards.map(result => accepted(result).remaining), [2, 2]);
  assert.deepEqual(accepted(await upload('cut', undefined, erasedImage)), { boxes: [{ x: 0.1, y: 0.1, width: 0.6, height: 0.6 }] });
  const cut = calls.at(-1);
  assert.equal(cut.url, youdaoCutEndpoint);
  assert.equal(cut.params.get('appKey'), youdao.youdaoAppId);
  assert.equal(cut.params.get('signType'), 'v3');
  assert.equal(cut.params.get('q'), erased);
  assert.equal(cut.params.has('appSecret'), false);
  assert.equal(await f.scope(alpha.id).photoSolvingUsage.read(alpha.ownerOpenid), null);
  const usage = f.scope(alpha.id).handwritingEraseUsage;
  const balance = await usage.read(alpha.ownerOpenid);
  assert.equal(balance.freeUsed, 1);
  assert.equal(balance.rewardUses, 2);

  textinReply = { code: 40102 };
  const beforeFailedErase = calls.length;
  rejected(await upload('erase', second), 503, 'HANDWRITING_ERASE_UNAVAILABLE');
  assert.deepEqual(calls.slice(beforeFailedErase).map(call => call.url), [textinEndpoint]);

  account = youdao;
  const beforeUnconfigured = calls.length;
  rejected(await request('prepare', third), 503, 'HANDWRITING_ERASE_UNAVAILABLE');
  rejected(await upload('erase', second), 503, 'HANDWRITING_ERASE_UNAVAILABLE');
  assert.equal(calls.length, beforeUnconfigured);
  assert.deepEqual(await usage.read(alpha.ownerOpenid), balance);
  assert.deepEqual(accepted(await upload('cut', undefined, erasedImage)), { boxes: [{ x: 0.1, y: 0.1, width: 0.6, height: 0.6 }] });
  assert.equal(calls.at(-1).url, youdaoCutEndpoint);

  const recognitionPath = '/api/v1/tools/handwriting-erase/recognize';
  rejected(await f.post(recognitionPath, new FormData(), null, alpha.id), 401, 'UNAUTHENTICATED');
  rejected(await f.post(recognitionPath, new FormData(), teacher, beta.id), 409, 'ORG_CHANGED');
  const recognition = accepted(await upload('recognize', undefined, erasedImage));
  assert.equal(recognition.lines.length, 1);
  assert.deepEqual(recognition.lines[0][0], { text: '计算 ' });
  assert.match(recognition.lines[0][1].imageBase64, /^data:image\/png;base64,iVBORw0KGgo/);
  const ocr = calls.at(-1);
  assert.equal(ocr.url, youdaoRecognitionEndpoint);
  assert.equal(ocr.params.get('appKey'), youdao.youdaoAppId);
  assert.equal(ocr.params.get('img'), erased);
  assert.equal(ocr.params.has('q'), false);
  assert.deepEqual(await usage.read(alpha.ownerOpenid), balance);
  assert.equal(await f.scope(alpha.id).photoSolvingUsage.read(alpha.ownerOpenid), null);

  account = { ...youdao, ...textin };
  textinReply = { code: 200, result: { image: erased } };
  assert.deepEqual(accepted(await request('prepare', third)), { state: 'ready', rewardUses: 3, remaining: 1 });
  assert.deepEqual(accepted(await upload('erase', third)), { imageBase64: 'data:image/png;base64,' + erased });
  assert.equal(calls.at(-1).url, textinEndpoint);
  assert.deepEqual(accepted(await request('prepare', first, guest, null)), { state: 'ready', rewardUses: 3, remaining: 0 });
  assert.deepEqual(accepted(await upload('erase', first, original, guest, null)), { imageBase64: 'data:image/png;base64,' + erased });
  assert.equal(accepted(await upload('recognize', undefined, erasedImage, guest, null)).lines.length, 1);
});

test('试卷手写擦除已有广告提示的页面可抵扣新解锁的额度', async (t) => {
  const erased = { imageBase64: 'data:image/png;base64,' + png.toString('base64') };
  const f = await fixture(t, { withAdmin: true, photoSolving: { eraseHandwriting: async () => erased } });
  const teacher = await f.owner();
  await f.scope(alpha.id).collection('mmw_config').doc('utility-tools')
    .set({ data: { enabled: true, adsEnabled: true } });
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';', 1)[0];
  const categoryId = 'homework';
  accepted(await f.adminRequest('PUT', '/tools/catalog', {
    revision: 0, categories: [{
      id: categoryId, name: '作业工具', teacherVisible: true, parentVisible: true, tools: [{
        key: 'handwriting-erase', teacherVisible: true, parentVisible: true, adEnabled: true,
        adProbability: 100, handwritingEraseAd: { freeUses: 1, rewardUses: 2 },
      }],
    }],
  }, cookie));
  const endpoint = '/api/v1/tools/handwriting-erase/';
  const access = async (operation, page) => accepted(await f.post(endpoint + operation,
    { categoryId, submissionId: 'erase-fixture-reward-page-' + page }, teacher, alpha.id));
  const ready = { state: 'ready', rewardUses: 2, remaining: 0 };
  const adRequired = { ...ready, state: 'ad_required' };
  const rewarded = { ...ready, remaining: 1 };

  assert.deepEqual(await access('prepare', 'previous'), ready);
  assert.deepEqual(await access('prepare', 1), adRequired);
  assert.deepEqual(await access('reward', 1), rewarded);
  assert.deepEqual(await access('prepare', 2), ready);
  assert.deepEqual(await access('prepare', 3), adRequired);
  assert.deepEqual(await access('prepare', 4), adRequired);
  assert.deepEqual(await access('reward', 3), rewarded);

  const fourthPage = await Promise.all([access('prepare', 4), access('prepare', 4)]);
  assert.deepEqual(fourthPage, [ready, ready]);
  assert.deepEqual(await access('reward', 4), ready);
  const upload = new FormData();
  upload.set('categoryId', categoryId);
  upload.set('submissionId', 'erase-fixture-reward-page-4');
  upload.set('image', new Blob([png], { type: 'image/png' }), 'worksheet.png');
  assert.deepEqual(accepted(await f.post(endpoint + 'erase', upload, teacher, alpha.id)), erased);
  assert.deepEqual(await access('prepare', 5), adRequired);
  const usage = f.scope(alpha.id).handwritingEraseUsage;
  assert.deepEqual(await usage.read(alpha.ownerOpenid), { freeUsed: 1, rewardUses: 0 });
});

test('拍照解题次数跨机构持久化并按一次提交扣减，激励挑战并发完成只入账一次', async (t) => {
  const f = await fixture(t, { withAdmin: true, photoSolving: { solve: async () => ({ answer: '解题完成' }) } });
  const teacher = await f.owner();
  const guest = await f.login('fixture-photo-guest');
  await f.scope(beta.id).collection('mmw_accounts').doc(alpha.ownerOpenid).set({ data: { role: 'teacher', active: true } });
  const sameAccount = await f.login(alpha.ownerOpenid, { organizationId: beta.id });
  const otherAccount = await f.owner(beta);
  const config = (org) => f.scope(org).collection('mmw_config').doc('utility-tools');
  await config(alpha.id).set({ data: { enabled: true, adsEnabled: true } });
  await config(beta.id).set({ data: { enabled: true, adsEnabled: true } });
  let cookie;
  async function loginAdmin() {
    const response = await f.adminRequest('POST', '/session', f.adminLogin);
    accepted(response);
    cookie = response.response.headers.get('set-cookie').split(';', 1)[0];
  }
  await loginAdmin();
  let revision = 0;
  async function saveTool(changes, valid = true) {
    const tool = {
      key: 'photo-solving', teacherVisible: true, parentVisible: true, adEnabled: true, adProbability: 100, ...changes,
    };
    const result = await f.adminRequest('PUT', '/tools/catalog', {
      revision, categories: [{ id: 'homework', name: '作业工具', teacherVisible: true, parentVisible: true, tools: [tool] }],
    }, cookie);
    if (!valid) { rejected(result, 400, 'INVALID_INPUT'); return; }
    const { settings } = accepted(result);
    revision = settings.revision;
    return settings.categories[0].tools[0].photoSolvingAd;
  }
  await saveTool({ photoSolvingAd: { freeUses: 101, rewardUses: 3 } }, false);
  await saveTool({ photoSolvingAd: { freeUses: 2, rewardUses: 0 } }, false);
  assert.deepEqual(await saveTool(), { freeUses: 3, rewardUses: 5 });
  assert.deepEqual(await saveTool({ photoSolvingAd: { freeUses: 2, rewardUses: 3 } }), { freeUses: 2, rewardUses: 3 });
  assert.deepEqual(await saveTool(), { freeUses: 2, rewardUses: 3 });
  const submissionId = (number) => 'fixture-photo-submission-' + number;
  const send = (operation, number, token = teacher, org = alpha.id) => f.post(`/api/v1/tools/photo-solving/${operation}`, {
    categoryId: 'homework', submissionId: submissionId(number),
  }, token, org);
  const prepare = (number, ...args) => send('prepare', number, ...args);
  const reward = (number, ...args) => send('reward', number, ...args);
  function solve(number, token = teacher, org = alpha.id) {
    const body = new FormData();
    body.set('categoryId', 'homework');
    if (number !== undefined) body.set('submissionId', submissionId(number));
    body.set('image', new Blob([png], { type: 'image/png' }), 'test.png');
    return f.post('/api/v1/tools/photo-solving/solve', body, token, org);
  }
  const ready = (remaining, rewardUses = 3) => ({ state: 'ready', rewardUses, remaining });
  const needsAd = (rewardUses) => ({ state: 'ad_required', rewardUses, remaining: 0 });

  rejected(await prepare(1, guest), 403, 'NOT_BOUND');
  assert.deepEqual((await Promise.all([prepare(1, guest, null), prepare(1, guest, null)])).map(accepted), [ready(1), ready(1)]);
  assert.deepEqual(accepted(await solve(1, guest, null)), { answer: '解题完成' });
  assert.deepEqual(accepted(await prepare(2, guest, null)), ready(0));
  assert.deepEqual(accepted(await prepare(3, guest, null)), needsAd(3));
  rejected(await solve(3, guest, null), 403, 'PHOTO_SOLVING_AD_REQUIRED');
  assert.deepEqual((await Promise.all([reward(3, guest, null), reward(3, guest, null)])).map(accepted), [ready(2), ready(2)]);
  assert.deepEqual(accepted(await solve(3, guest, null)), { answer: '解题完成' });
  rejected(await solve(), 409, 'PHOTO_SOLVING_PERMIT_REQUIRED');
  rejected(await reward(1), 409, 'PHOTO_SOLVING_PERMIT_REQUIRED');
  const duplicateFree = await Promise.all([prepare(1), prepare(1)]);
  assert.deepEqual(duplicateFree.map(accepted), [ready(1), ready(1)]);
  assert.deepEqual((await Promise.all([solve(1), solve(1)])).map(accepted), [{ answer: '解题完成' }, { answer: '解题完成' }]);
  rejected(await prepare(1, sameAccount, beta.id), 409, 'PHOTO_SOLVING_PERMIT_REQUIRED');
  assert.deepEqual(accepted(await prepare(1, otherAccount, beta.id)), ready(1));
  assert.deepEqual(accepted(await prepare(2, sameAccount, beta.id)), ready(0));
  assert.deepEqual(accepted(await prepare(3)), needsAd(3));
  rejected(await solve(3), 403, 'PHOTO_SOLVING_AD_REQUIRED');
  await saveTool({ photoSolvingAd: { freeUses: 2, rewardUses: 7 } });
  assert.deepEqual(accepted(await prepare(3)), needsAd(3));
  const duplicateReward = await Promise.all([reward(3), reward(3)]);
  assert.deepEqual(duplicateReward.map(accepted), [ready(2), ready(2)]);
  accepted(await solve(3));
  await f.reopenStore();
  await loginAdmin();
  assert.deepEqual(accepted(await prepare(4)), ready(1, 7));
  assert.deepEqual(accepted(await prepare(5)), ready(0, 7));
  assert.deepEqual(accepted(await prepare(6)), needsAd(7));
  f.advance(24 * 60 * 60 * 1000 + 1);
  rejected(await solve(3), 409, 'PHOTO_SOLVING_PERMIT_REQUIRED');
  rejected(await reward(6), 409, 'PHOTO_SOLVING_PERMIT_REQUIRED');
  assert.deepEqual(accepted(await prepare(7)), needsAd(7));

  await loginAdmin();
  await saveTool({ teacherAdExempt: true, photoSolvingAd: { freeUses: 4, rewardUses: 7 } });
  assert.deepEqual(accepted(await prepare(7)), { ...ready(2, 7), exempt: true });
  accepted(await solve());
  const parent = await f.login('fixture-photo-parent');
  await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  assert.deepEqual(accepted(await prepare(8, parent)), ready(3, 7));
  await saveTool({ adProbability: 0 });
  assert.deepEqual(accepted(await prepare(9)), { ...ready(2, 7), exempt: true });
  await saveTool({ adEnabled: false });
  assert.deepEqual(accepted(await prepare(10)), { ...ready(2, 7), exempt: true });
  await saveTool();
  await config(alpha.id).set({ data: { enabled: true, adsEnabled: false } });
  assert.deepEqual(accepted(await prepare(11)), { ...ready(2, 7), exempt: true });
  await config(alpha.id).set({ data: { enabled: true, adsEnabled: true } });
  accepted(await solve(11));
  assert.deepEqual(accepted(await prepare(12)), ready(1, 7));
  assert.deepEqual(accepted(await prepare(13)), ready(0, 7));
  assert.deepEqual(accepted(await prepare(14)), needsAd(7));
  await config(alpha.id).set({ data: { enabled: true, adsEnabled: false } });
  assert.deepEqual(accepted(await reward(14)), { ...ready(6, 7), exempt: true });
  await config(alpha.id).set({ data: { enabled: true, adsEnabled: true } });
  assert.deepEqual(accepted(await prepare(15)), ready(5, 7));

  await t.test('次数用完才抽概率，未命中只放行本次且重试沿用相同结果', async (t) => {
    await saveTool({ adProbability: 35, photoSolvingAd: { freeUses: 0, rewardUses: 5 } });
    const roll = t.mock.method(require('node:crypto'), 'randomInt', () => 95);
    const fresh = await f.login('fixture-photo-probability');
    await f.joinOrganization(teacher, fresh, alpha.id, 'teacher');
    assert.deepEqual(accepted(await prepare(16, fresh)), ready(0, 5));
    assert.deepEqual(accepted(await prepare(16, fresh)), ready(0, 5));
    assert.equal(roll.mock.callCount(), 1);
    roll.mock.mockImplementation(() => 15);
    assert.deepEqual(accepted(await prepare(17, fresh)), needsAd(5));
    assert.equal(roll.mock.callCount(), 2);
  });
});

function previewFixturePdf(padding = 0) {
  const streams = [
    '1 0 0 rg BT /F1 52 Tf 1 0 0 1 100 720 Tm <5B664E60> Tj ET\n',
    '0 0 0 rg 100 720 100 25 re f\n' + ' '.repeat(padding),
  ];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [8 0 R] >>',
    ...streams.flatMap((stream, index) => [
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R >> >> '
        + '/Contents ' + (5 + 2 * index) + ' 0 R >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    ]),
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo '
      + '<< /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 /FontDescriptor 9 0 R >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] '
      + '/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = String(pdf.length).padStart(10, '0');
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset + ' 00000 n \n';
  });
  const xref = pdf.length;
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + offsets.join('')
    + 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf).toString('base64');
}

test('PDF 预览逐页渲染实际文件，并校验用户可见的工具', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  const guest = await f.login('pdf-preview-guest', { organizationId: alpha.id });
  const config = f.scope(alpha.id).collection('mmw_config').doc('utility-tools');
  const settings = { enabled: true, revision: 1 };
  await config.set({ data: settings });
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  accepted(login);
  const cookie = login.response.headers.get('set-cookie').split(';', 1)[0];
  accepted(await f.adminRequest('PUT', '/tools/catalog', {
    revision: 0, categories: [{
      id: 'writing', name: '字帖', teacherVisible: true, parentVisible: true,
      tools: ['zitie-hanzi', 'sd-make', 'pybz', 'kpyxhz', 'handwriting-erase'].map(key => ({
        key, teacherVisible: true, parentVisible: key === 'sd-make',
      })),
    }],
  }, cookie));
  const input = { page: 1, toolKey: 'zitie-hanzi', categoryId: 'writing', pdfBase64: previewFixturePdf() };
  const preview = (changes, token = teacher, org = alpha.id) => f.post('/api/v1/tools/pdf-preview', {
    ...input, ...changes,
  }, token, org);

  rejected(await preview({}, null), 401, 'UNAUTHENTICATED');
  rejected(await preview({}, teacher, beta.id), 409, 'ORG_CHANGED');
  rejected(await preview({}, guest), 403, 'NOT_BOUND');
  rejected(await preview({}, guest, null), 403, 'FORBIDDEN');
  assert.equal(accepted(await preview({ toolKey: 'sd-make' }, guest, null)).pageCount, 2);
  rejected(await preview({ toolKey: 'sst-make' }), 403, 'FORBIDDEN');
  rejected(await preview({ pdfBase64: 'a' }), 400, 'INVALID_INPUT');
  rejected(await preview({ page: 0 }), 400, 'INVALID_INPUT');
  rejected(await preview({ pdfBase64: Buffer.from('not pdf').toString('base64') }), 422, 'PDF_PREVIEW_INVALID');
  rejected(await preview({ pdfBase64: Buffer.alloc(1536 * 1024 + 1).toString('base64') }), 413, 'INPUT_TOO_LARGE');
  rejected(await preview({ page: 3 }), 422, 'PDF_PREVIEW_PAGE');

  const response = await preview();
  const first = accepted(response);
  const second = accepted(await preview({ page: 2 }));
  assert.match(response.response.headers.get('cache-control'), /\bno-store\b/);
  assert.deepEqual([first.page, first.pageCount, second.page, second.pageCount], [1, 2, 2, 2]);
  assert.equal(first.width, 900);
  assert.ok(Math.abs(first.width / first.height - 595.28 / 841.89) < 0.001);
  const pngBytes = Buffer.from(first.imageBase64, 'base64');
  assert.equal(pngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(pngBytes.readUInt32BE(16), first.width);
  assert.equal(pngBytes.readUInt32BE(20), first.height);
  assert.notEqual(first.imageBase64, second.imageBase64);
  for (const toolKey of ['sd-make', 'pybz', 'kpyxhz']) {
    assert.equal(accepted(await preview({ toolKey })).pageCount, 2);
  }
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const target = createCanvas(first.width, first.height).getContext('2d');
  target.drawImage(await loadImage(pngBytes), 0, 0);
  const pixels = target.getImageData(0, 0, first.width, first.height).data;
  let hasRedGlyphs = false;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index] > 180 && pixels[index + 1] < 150 && pixels[index + 2] < 150) {
      hasRedGlyphs = true;
      break;
    }
  }
  assert.ok(hasRedGlyphs);

  const finalPdf = Buffer.from(previewFixturePdf(1536 * 1024), 'base64');
  const uploadPreview = (page, { token = teacher, org = alpha.id, bytes = finalPdf } = {}) => {
    const form = new FormData();
    form.append('categoryId', 'writing');
    form.append('page', page);
    form.append('pdf', new Blob([bytes], { type: 'application/pdf' }), 'worksheet.pdf');
    return f.post('/api/v1/tools/pdf-preview', form, token, org);
  };
  rejected(await uploadPreview('1', { token: null }), 401, 'UNAUTHENTICATED');
  rejected(await uploadPreview('1', { token: guest, org: null }), 403, 'FORBIDDEN');
  rejected(await uploadPreview('1', { org: beta.id }), 409, 'ORG_CHANGED');
  rejected(await uploadPreview('1x'), 400, 'INVALID_INPUT');
  rejected(await uploadPreview('1', { bytes: Buffer.from('not pdf') }), 422, 'PDF_PREVIEW_INVALID');
  rejected(await uploadPreview('1', { bytes: Buffer.alloc(10 * 1024 * 1024 + 1) }), 413, 'INPUT_TOO_LARGE');
  const multipartFirst = accepted(await uploadPreview('1'));
  const multipartSecond = accepted(await uploadPreview('2'));
  assert.deepEqual([multipartFirst.pageCount, multipartSecond.pageCount], [2, 2]);
  assert.equal(multipartFirst.imageBase64, first.imageBase64);
  assert.equal(multipartSecond.imageBase64, second.imageBase64);

  await config.set({ data: { ...settings, enabled: false } });
  rejected(await preview(), 403, 'FORBIDDEN');
  rejected(await uploadPreview('1'), 403, 'FORBIDDEN');
});

test('平台工具图标跨机构使用，图片票据随可见性、图标引用和机构开关撤销', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  const otherTeacher = await f.owner(beta);
  const parent = await f.login('tool-icon-fixture-parent');
  const guest = await f.login('tool-icon-fixture-guest');
  await f.joinOrganization(teacher, parent, alpha.id, 'parent');

  async function adminCookie(credentials) {
    const login = await f.adminRequest('POST', '/session', credentials);
    accepted(login);
    return login.response.headers.get('set-cookie').split(';', 1)[0];
  }
  const platform = await adminCookie(f.adminLogin);
  const credentials = { username: 'tool-icon-manager', password: randomBytes(18).toString('base64url') };
  accepted(await f.adminRequest('POST', '/accounts', { ...credentials, organizationIds: [alpha.id] }, platform));
  const manager = await adminCookie(credentials);
  const path = '/tools/catalog';
  function upload(bytes, cookie) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/png' }), 'fixture-icon.png');
    return f.adminRequest('POST', path + '/icons', form, cookie);
  }

  rejected(await upload(png), 401, 'UNAUTHENTICATED');
  rejected(await upload(png, manager), 403, 'FORBIDDEN');
  rejected(await upload(gif, platform), 400, 'INVALID_UPLOAD');
  const maxIconBytes = 512 * 1024;
  accepted(await upload(Buffer.concat([png, Buffer.alloc(maxIconBytes - png.length)]), platform));
  rejected(await upload(Buffer.concat([png, Buffer.alloc(maxIconBytes + 1 - png.length)]), platform),
    413, 'IMAGE_TOO_LARGE');
  const { id } = accepted(await upload(png, platform));
  const normalPhoto = accepted(await f.upload(teacher, alpha.id));
  rejected(await f.call(teacher, 'publishPost', {
    type: 'daily', date: futureDay, title: '作为动态照片使用的工具图标', assetIds: [id],
  }, alpha.id), 400, 'INVALID_UPLOAD');
  const previewPath = path + '/icons/' + id;
  rejected(await f.adminRequest('GET', previewPath), 401, 'UNAUTHENTICATED');
  rejected(await f.adminRequest('GET', previewPath, undefined, manager), 403, 'FORBIDDEN');
  rejected(await f.adminRequest('GET', path + '/icons/' + normalPhoto.id, undefined, platform), 404, 'NOT_FOUND');
  const preview = await f.adminFetch('GET', previewPath, undefined, platform);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.match(preview.headers.get('cache-control'), /\bno-store\b/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);

  const draft = (iconId, revision = 0, { teacherVisible = true } = {}) => ({
    revision,
    categories: [{ id: 'daily', name: '日常工具', parentVisible: true, teacherVisible, tools: [
      { key: 'focus-timer', parentVisible: true, teacherVisible: true, icon: 'timer', iconId },
    ] }],
  });
  const save = body => f.adminRequest('PUT', path, body, platform);
  rejected(await save(draft('not-an-id')), 400, 'INVALID_INPUT');
  rejected(await save(draft(normalPhoto.id)), 400, 'INVALID_UPLOAD');
  const { settings } = accepted(await save(draft(id)));
  assert.equal(settings.categories[0].tools[0].iconId, id);
  assert.deepEqual(accepted(await f.adminRequest('GET', path, undefined, platform)).settings, settings);

  const updateOrganization = (organization, settings) =>
    f.adminRequest('PUT', '/organizations/' + organization.id + '/tools', settings, platform);
  accepted(await updateOrganization(alpha, { enabled: true, revision: 0 }));
  accepted(await updateOrganization(beta, { enabled: true, revision: 0 }));
  async function list(token, organization = alpha) {
    return (await f.good(token, 'listTools', {}, organization.id)).categories;
  }
  const parentIcon = (await list(parent))[0].tools[0];
  const teacherIcon = (await list(teacher))[0].tools[0];
  const guestIcon = (await f.good(guest, 'listTools')).categories[0].tools[0];
  assert.equal(parentIcon.iconId, id);
  assert.equal(parentIcon.icon, 'timer');
  assert.equal(teacherIcon.iconId, id);
  await expectImage(f, parentIcon.iconUrl, png, 'image/png');
  await expectImage(f, teacherIcon.iconUrl, png, 'image/png');
  assert.equal(guestIcon.iconId, id);
  await expectImage(f, guestIcon.iconUrl, png, 'image/png');
  const otherIcon = (await list(otherTeacher, beta))[0].tools[0];
  assert.equal(otherIcon.iconId, id);
  await expectImage(f, otherIcon.iconUrl, png, 'image/png');

  accepted(await save(draft(id, 1, { teacherVisible: false })));
  assert.deepEqual(await list(teacher), []);
  await expectMissingImage(f, teacherIcon.iconUrl);
  await expectMissingImage(f, otherIcon.iconUrl);
  await expectImage(f, parentIcon.iconUrl, png, 'image/png');
  accepted(await save(draft('', 2)));
  assert.equal((await list(parent))[0].tools[0].iconUrl, '');
  await expectMissingImage(f, parentIcon.iconUrl);
  await expectMissingImage(f, guestIcon.iconUrl);
  accepted(await save(draft(id, 3)));
  const reenabledIcon = (await list(parent))[0].tools[0].iconUrl;
  await expectImage(f, reenabledIcon, png, 'image/png');
  accepted(await updateOrganization(alpha, { enabled: false, revision: 1 }));
  assert.deepEqual(await list(parent), []);
  await expectMissingImage(f, reenabledIcon);

  const stillVisible = (await list(otherTeacher, beta))[0].tools[0].iconUrl;
  await expectImage(f, stillVisible, png, 'image/png');
});

test('启蒙故事支持后台分页维护与小程序播放，草稿和已撤销的媒体不可访问', async (t) => {
  const f = await fixture(t, { withAdmin: true });
  const teacher = await f.owner();
  const parent = await f.login('story-parent');
  const guest = await f.login('story-public-guest');
  await f.joinOrganization(teacher, parent, alpha.id, 'parent');
  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  const platform = login.response.headers.get('set-cookie').split(';', 1)[0];
  const origin = new URL(login.response.url).origin;
  const admin = (method, path, body) => f.adminRequest(method, path, body, platform);
  const organizationSettings = '/organizations/' + alpha.id + '/tools';
  accepted(await admin('PUT', organizationSettings, { enabled: true, revision: 0 }));
  const storyCatalog = { revision: 0, categories: [{
    id: 'voice-stories', name: '语音故事', parentVisible: true, teacherVisible: true,
    tools: [{ key: 'story-library', name: '启蒙故事', parentVisible: true, teacherVisible: true, adEnabled: false },
      { key: 'idiom-stories', name: '成语故事', parentVisible: true, teacherVisible: true }],
  }] };
  accepted(await admin('PUT', '/tools/catalog', storyCatalog));

  // Three MPEG-1 Layer III silence frames at 128 kbps / 44.1 kHz.
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x64]);
  const audio = Buffer.concat([frame, frame, frame]);
  function form(fields, clip) {
    const input = new FormData();
    for (const [key, value] of Object.entries(fields)) input.set(key, String(value));
    if (clip) {
      input.set('cover', new Blob([png], { type: 'image/png' }), 'cover.png');
      input.set('audio', new Blob([clip], { type: 'audio/mpeg' }), 'story.mp3');
    }
    return input;
  }
  const create = (id, title, order, published, clip = audio) =>
    admin('POST', '/stories', form({ id, title, order, published }, clip));
  const first = await create('story-one', '河边的风筝', 1, true);
  assert.equal(first.response.ok, true, JSON.stringify(first.body.error));
  assert.deepEqual([first.body.data.story.adEnabled, first.body.data.story.adProbability], [false, 0]);
  accepted(await admin('POST', '/stories', form({
    id: 'story-two', title: '山上的云', order: 2, published: false, description: '',
    adEnabled: true, adProbability: 100,
  }, audio)));
  const idiomQuery = '?toolKey=idiom-stories';
  const original = '第一段。\n\n第二段。';
  const idiom = accepted(await admin('POST', '/stories', form({
    id: 'idiom-one', toolKey: 'idiom-stories', title: '成语故事测试', order: 1, published: true,
    transcript: original, adEnabled: true, adProbability: 100,
  }, audio))).story;
  assert.equal(idiom.transcript, original);
  assert.equal(idiom.toolKey, 'idiom-stories');
  assert.ok(idiom.audioUrl.endsWith(idiomQuery));
  const idiomMedia = idiom.audioUrl.replace(/^\/admin-api/, '');
  assert.equal((await f.adminFetch('GET', idiomMedia, undefined, platform)).status, 200);
  rejected(await admin('GET', idiomMedia.split('?')[0]), 404, 'NOT_FOUND');
  assert.deepEqual(accepted(await admin('GET', '/stories' + idiomQuery)).items.map(s => s.id), ['idiom-one']);
  assert.deepEqual(accepted(await admin('GET', '/stories')).items.map(s => s.id), ['story-one', 'story-two']);
  rejected(await admin('PATCH', '/stories/idiom-one', form({ title: '跨库编辑' })), 404, 'NOT_FOUND');
  rejected(await admin('DELETE', '/stories/idiom-one'), 404, 'NOT_FOUND');
  rejected(await admin('PATCH', '/stories/idiom-one' + idiomQuery, form({ transcript: '字'.repeat(12001) })), 400, 'INVALID_INPUT');
  rejected(await admin('PATCH', '/stories/story-one', form({ transcript: original })), 400, 'INVALID_INPUT');
  const revisedOriginal = '新原文。\n\n' + original;
  assert.equal(accepted(await admin('PATCH', '/stories/idiom-one' + idiomQuery, form({ transcript: revisedOriginal }))).story.transcript, revisedOriginal);
  rejected(await create('story-one', '重复故事', 3, true), 409, 'ALREADY_EXISTS');
  assert.equal((await create('not-a-clip', '错误音频', 3, true, Buffer.from('audio extension only'))).response.status, 400);
  const draft = accepted(await admin('GET', '/stories?status=draft&keyword=山上&page=1&pageSize=1'));
  assert.equal(draft.total, 1);
  assert.deepEqual(draft.items.map(({ id, published }) => ({ id, published })), [{ id: 'story-two', published: false }]);
  assert.deepEqual([draft.items[0].adEnabled, draft.items[0].adProbability], [true, 100]);
  assert.deepEqual(accepted(await admin('GET', '/stories?status=draft&pageSize=1')).items.map(s => s.id), ['story-two']);
  assert.deepEqual(accepted(await admin('GET', '/stories?status=published&pageSize=1')).items.map(s => s.id), ['story-one']);
  assert.equal(accepted(await admin('GET', '/stories?status=published&keyword=山上')).total, 0);
  assert.deepEqual(accepted(await admin('GET', '/stories' + idiomQuery + '&status=published')).items.map(s => s.id), ['idiom-one']);
  assert.equal(accepted(await admin('GET', '/stories' + idiomQuery + '&status=draft')).total, 0);
  rejected(await admin('GET', '/stories?status=invalid'), 400, 'INVALID_INPUT');
  for (const invalid of [{ adEnabled: 'on' }, { adProbability: -1 }, { adProbability: 101 }, { adProbability: 0.5 }]) {
    rejected(await admin('PATCH', '/stories/story-one', form(invalid)), 400, 'INVALID_INPUT');
  }

  await admin('POST', '/accounts', { username: 'story-staff', password: 'fictional-story-pass', organizationIds: [alpha.id] });
  const staffLogin = await f.adminRequest('POST', '/session', { username: 'story-staff', password: 'fictional-story-pass' });
  const staff = staffLogin.response.headers.get('set-cookie').split(';', 1)[0];
  rejected(await f.adminRequest('DELETE', '/stories/story-one', undefined, staff), 403, 'FORBIDDEN');

  const mini = async (path = '', token = parent, query = '', organizationId = alpha.id) => {
    const response = await fetch(origin + '/api/v1/stories' + path + '?categoryId=voice-stories' + query, {
      headers: { Authorization: 'Bearer ' + token, ...(organizationId && { 'X-Organization-Id': organizationId }) },
    });
    return { response, body: await response.json() };
  };
  const published = accepted(await mini());
  assert.deepEqual(published.items.map(item => item.title), ['河边的风筝']);
  assert.deepEqual(accepted(await mini('', parent, '&status=draft')).items.map(s => s.id), ['story-one']);
  assert.equal(Object.hasOwn(published.items[0], 'audioUrl'), false);
  assert.equal(Object.hasOwn(published.items[0], 'adEnabled'), false);
  await expectImage(f, published.items[0].coverUrl, png, 'image/png');
  const guestList = accepted(await mini('', guest, '', null));
  assert.deepEqual(guestList.items.map(item => item.title), ['河边的风筝']);
  await expectImage(f, guestList.items[0].coverUrl, png, 'image/png');
  rejected(await mini('/story-two', guest, '', null), 404, 'NOT_FOUND');
  rejected(await mini('/story-two'), 404, 'NOT_FOUND');
  const detail = accepted(await mini('/story-one', teacher)).story;
  assert.equal(detail.title, '河边的风筝');
  assert.equal(Object.hasOwn(detail, 'transcript'), false);
  const idiomParam = '&toolKey=idiom-stories';
  const visibleIdioms = accepted(await mini('', parent, idiomParam));
  assert.deepEqual(visibleIdioms.items.map(s => s.id), ['idiom-one']);
  assert.equal(Object.hasOwn(visibleIdioms.items[0], 'transcript'), false);
  const miniIdiom = accepted(await mini('/idiom-one', parent, idiomParam)).story;
  assert.equal(miniIdiom.transcript, revisedOriginal);
  assert.equal(miniIdiom.adEnabled, true);
  assert.equal((await fetch(miniIdiom.audioUrl)).status, 200);
  rejected(await mini('/idiom-one'), 404, 'NOT_FOUND');
  rejected(await mini('/story-one', parent, idiomParam), 404, 'NOT_FOUND');
  assert.deepEqual([detail.adEnabled, detail.adProbability, detail.teacherAdExempt], [false, 0, false]);
  const range = await fetch(detail.audioUrl, { headers: { Range: 'bytes=0-99' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-type'), 'audio/mpeg');
  assert.equal(range.headers.get('content-range'), 'bytes 0-99/' + audio.length);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), audio.subarray(0, 100));

  accepted(await admin('PATCH', '/stories/story-one', form({ adEnabled: true, adProbability: 60 })));
  const changed = accepted(await mini('/story-one', parent)).story;
  assert.deepEqual([changed.adEnabled, changed.adProbability, changed.teacherAdExempt], [true, 60, false]);
  const guestStory = accepted(await mini('/story-one', guest, '', null)).story;
  assert.deepEqual([guestStory.adEnabled, guestStory.adProbability], [true, 60]);
  const guestAudio = await fetch(guestStory.audioUrl);
  assert.equal(guestAudio.status, 200);
  assert.deepEqual(Buffer.from(await guestAudio.arrayBuffer()), audio);
  storyCatalog.revision = 1;
  storyCatalog.categories[0].tools[0].teacherAdExempt = true;
  storyCatalog.categories[0].tools[1].parentVisible = false;
  accepted(await admin('PUT', '/tools/catalog', storyCatalog));
  const exempt = accepted(await mini('/story-one', teacher)).story;
  assert.deepEqual([exempt.adEnabled, exempt.adProbability, exempt.teacherAdExempt], [true, 60, true]);
  await expectMissingImage(f, miniIdiom.audioUrl);
  assert.equal((await fetch(changed.audioUrl)).status, 200);
  rejected(await mini('/idiom-one', parent, idiomParam), 403, 'FORBIDDEN');
  const teacherIdiom = accepted(await mini('/idiom-one', teacher, idiomParam)).story;
  assert.equal(teacherIdiom.transcript, revisedOriginal);
  accepted(await admin('DELETE', '/stories/idiom-one' + idiomQuery));
  await expectMissingImage(f, teacherIdiom.audioUrl);

  accepted(await admin('PATCH', '/stories/story-two', form({ published: true, title: '山上的白云' })));
  const pageOne = accepted(await mini('', parent, '&page=1&pageSize=1'));
  assert.deepEqual([pageOne.total, pageOne.hasMore, pageOne.items[0].id], [2, true, 'story-one']);
  const pageTwo = accepted(await mini('', parent, '&page=2&pageSize=1'));
  assert.deepEqual([pageTwo.hasMore, pageTwo.items[0].title], [false, '山上的白云']);
  accepted(await admin('PATCH', '/stories/story-one', form({ published: false })));
  await expectMissingImage(f, detail.audioUrl);
  await expectMissingImage(f, guestStory.audioUrl);
  accepted(await admin('DELETE', '/stories/story-one'));
  rejected(await mini('/story-one'), 404, 'NOT_FOUND');
  const last = accepted(await mini('/story-two')).story;
  assert.deepEqual([last.adEnabled, last.adProbability], [true, 100]);
  accepted(await admin('PUT', organizationSettings, { enabled: true, adsEnabled: false, revision: 1 }));
  const masterDisabled = accepted(await mini('/story-two')).story;
  assert.deepEqual([masterDisabled.adEnabled, masterDisabled.adProbability], [false, 100]);
  accepted(await admin('PUT', organizationSettings, { enabled: false, revision: 2 }));
  assert.equal((await mini()).response.status, 403);
  await expectMissingImage(f, last.audioUrl);
});

test('故事旧库迁移保留原内容和素材，两个故事库可独立使用同编号', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-story-ads-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const filename = join(directory, 'old.sqlite');
  const legacy = new DatabaseSync(filename);
  try {
    legacy.exec(`
      CREATE TABLE platform_stories (
        id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
        sort_order INTEGER NOT NULL, published INTEGER NOT NULL, cover_id TEXT NOT NULL,
        cover_mime TEXT NOT NULL, audio_id TEXT NOT NULL, revision INTEGER NOT NULL
      ) STRICT;
      INSERT INTO platform_stories VALUES ('old-story', '旧故事', '原简介', 27, 1, 'cover', 'image/png', 'audio', 3);
    `);
  } finally {
    legacy.close();
  }
  const store = openStore({ filename });
  try {
    assert.deepEqual(await store.findStory('old-story'), {
      id: 'old-story', title: '旧故事', description: '原简介', order: 27, published: true,
      coverId: 'cover', coverMime: 'image/png', audioId: 'audio', revision: 3, adEnabled: false, adProbability: 0,
      toolKey: 'story-library', transcript: '',
    });
    const imported = {
      id: 'old-story', toolKey: 'idiom-stories', title: '另一篇成语故事', description: '', transcript: '故事原文',
      order: 1, published: true, coverId: 'idiom-cover', coverMime: 'image/png', audioId: 'idiom-audio',
    };
    assert.equal((await store.createStory(imported)).toolKey, 'idiom-stories');
    assert.equal(await store.createStory({ ...imported, coverId: 'next-cover', audioId: 'next-audio' }), null);
    assert.equal((await store.findStoryAsset('audio', true)).toolKey, 'story-library');
    assert.equal((await store.findStoryAsset('idiom-audio', true)).toolKey, 'idiom-stories');
    assert.equal((await store.deleteStory('old-story', 'idiom-stories')).transcript, '故事原文');
    assert.equal((await store.findStory('old-story')).title, '旧故事');
  } finally {
    await store.close();
  }
});

test('审计详情区分实际操作对象与同一账号在不同机构的当前关联', async (t) => {
  const f = await fixture(t, { withAdmin: true, withAudit: true });
  const teacher = await f.owner(alpha);
  const betaTeacher = await f.owner(beta);
  const openid = 'fixture-dual-role';
  const person = await f.login(openid);
  const { student: child } = await f.joinOrganization(teacher, person, alpha.id, 'parent');
  await f.joinOrganization(betaTeacher, person, beta.id, 'teacher');
  rejected(await f.call(person, 'selectOrganization', { organizationId: 'unverified-org' }), 403, 'FORBIDDEN');
  await f.good(person, 'selectOrganization', { organizationId: alpha.id });
  const guessed = '1'.repeat(32);
  rejected(await f.call(person, 'addAssignment', { studentId: guessed, date: futureDay, note: '越权样例' }, alpha.id), 403, 'FORBIDDEN');
  await f.good(person, 'addAssignment', { date: futureDay, note: '样例内容' }, alpha.id);
  const { shareToken } = await f.good(teacher, 'saveFeedback', {
    studentId: child.id, date: futureDay, status: 'done', includeShare: true,
  }, alpha.id);
  accepted(await f.post('/api/v1/shared-records/read', { token: shareToken }));

  const login = await f.adminRequest('POST', '/session', f.adminLogin);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const route = '/security-logs/subjects';
  const query = (scope, reference, subject) => route + '?' + new URLSearchParams({
    ...(scope ? { scope, reference } : {}), ...subject,
  });
  const logs = accepted(await f.adminRequest('GET', '/security-logs?action=addAssignment', undefined, cookie)).items;
  const success = logs.find(({ status }) => status === 200);
  const denied = logs.find(({ status }) => status === 403);
  assert.deepEqual(success.subject, { organizationId: alpha.id, studentId: child.id });
  assert.deepEqual(denied.subject, { organizationId: alpha.id, studentId: null });
  const identityPath = query(success.account.scope, success.account.reference, success.subject);
  rejected(await f.adminRequest('GET', identityPath), 401, 'UNAUTHENTICATED');
  const result = accepted(await f.adminRequest('GET', identityPath, undefined, cookie));
  assert.deepEqual(result.subject, {
    organizationId: alpha.id, organizationName: alpha.name, studentId: child.id, studentName: child.name,
  });
  assert.deepEqual(result.bindings, [
    { role: 'parent', studentId: child.id, studentName: child.name, organizationId: alpha.id, organizationName: alpha.name },
    { role: 'teacher', name: '测试老师', organizationId: beta.id, organizationName: beta.name },
  ]);
  assert.deepEqual(success.bindings, result.bindings);
  assert.equal(success.bindingCount, 2);
  assert.doesNotMatch(JSON.stringify(result), /fixture-dual-role|13000000100/);
  await f.adminRequest('GET', '/organizations/' + alpha.id + '/students/' + child.id + '/homework?date=' + futureDay, undefined, cookie)
    .then(accepted);
  const adminEvent = accepted(await f.adminRequest('GET', '/security-logs?keyword=homework', undefined, cookie)).items[0];
  assert.deepEqual(adminEvent.subject, success.subject);
  assert.equal(adminEvent.account.scope, 'admin');
  const shared = accepted(await f.adminRequest('GET', '/security-logs?keyword=shared-records', undefined, cookie)).items[0];
  assert.deepEqual(shared.subject, success.subject);
  assert.equal(shared.account, null);
  const failedSwitch = accepted(await f.adminRequest('GET', '/security-logs?action=selectOrganization&status=403', undefined, cookie)).items[0];
  assert.equal(failedSwitch.subject, null);
  const platform = accepted(await f.adminRequest('GET', query('admin', accountReference(f.auditKey, 'admin', f.adminLogin.username)), undefined, cookie));
  assert.deepEqual(platform.bindings, [{ role: 'platform', name: f.adminLogin.username }]);

  const staffLogin = { username: 'audit-fixture-org', password: randomBytes(18).toString('hex') };
  accepted(await f.adminRequest('POST', '/accounts', { ...staffLogin, organizationIds: [alpha.id, beta.id] }, cookie));
  const staff = await f.adminRequest('POST', '/session', staffLogin);
  const staffCookie = staff.response.headers.get('set-cookie').split(';')[0];
  rejected(await f.adminRequest('GET', identityPath, undefined, staffCookie), 403, 'FORBIDDEN');
  const admin = accepted(await f.adminRequest('GET', query('admin', accountReference(f.auditKey, 'admin', staffLogin.username)), undefined, cookie));
  assert.deepEqual(admin.bindings[0].organizations, [
    { organizationId: alpha.id, organizationName: alpha.name }, { organizationId: beta.id, organizationName: beta.name },
  ]);
  rejected(await f.adminRequest('GET', route + '?organizationId=../unsafe', undefined, cookie), 400, 'INVALID_INPUT');

  await f.admin.unlinkParent(alpha.id, child.id, openid);
  const later = accepted(await f.adminRequest('GET', identityPath, undefined, cookie));
  assert.deepEqual(later.bindings, [result.bindings[1]]);
  assert.deepEqual(later.subject, result.subject);
  const latestList = accepted(await f.adminRequest('GET', '/security-logs?action=addAssignment', undefined, cookie));
  assert.deepEqual(latestList.items.find(({ status }) => status === 200).bindings, later.bindings);
});
