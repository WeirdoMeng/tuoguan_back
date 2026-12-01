'use strict';

const express = require('express');
const multer = require('multer');
const { createAdminAccounts } = require('./admin-accounts');
const { createAdminData } = require('./admin-data');
const { createAdminAuth } = require('./admin-auth');
const { createAdminHomework } = require('./admin-homework');
const { maxVideoBytes, applyAttachmentHeaders } = require('./homework-attachment');
const { sendHomeworkPoster } = require('./homework-video-poster');
const { createFinanceRouter } = require('./admin-finance-http');
const { createMealContentRouter } = require('./admin-meals-content');
const { createMealExpenseRouter } = require('./admin-meal-expenses');
const { createAdminStoryRouter } = require('./story-http');
const { createAdminTools, maxToolIconBytes } = require('./tools');
const { personnelMenuKey, financeMenuKey, mealsMenuKey } = require('./admin-menus');
const { BusinessError, fail, text } = require('./validation');
const { pageItems, requestsPage } = require('./pagination');
const { createSecurityLogSubjects } = require('./security-log-subjects');

const cookieName = 'tuoguan_admin_session';
const scopes = ['/organizations/:id/teachers', '/organizations/:id/students'];
const statuses = {
  FORBIDDEN: 403, NOT_FOUND: 404, ALREADY_EXISTS: 409, ORGANIZATION_EXISTS: 409, CONFLICT: 409,
  QR_AUTH_REQUIRED: 409, QR_GENERATION_FAILED: 502, WECHAT_UNAVAILABLE: 502, QR_NOT_CONFIGURED: 503, MENU_CHANGED: 409,
  IMAGE_TOO_LARGE: 413, INPUT_TOO_LARGE: 413, UNAUTHENTICATED: 401, RATE_LIMITED: 429,
  STORY_MEDIA_TOO_LARGE: 413,
  PHOTO_SOLVING_STORAGE: 500, TOOL_MEMBERSHIP_STORAGE: 500,
  PAYMENT_UNAVAILABLE: 503, PAYMENT_UPSTREAM: 502, PAYMENT_ORDER_MISMATCH: 409,
};

function tokenFrom(req) {
  return (req.get('cookie') || '').split(';').map((item) => item.trim())
    .find((item) => item.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}

function success(res, data) {
  return res.json({ ok: true, data });
}

function failure(res, status, code, message) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

function createAdminRouter({
  store, username, passwordHash, secure, origins, qrCode, qrMode = 'wechat', mediaStorage, photoSolvingSettings,
  toolMembershipSettings, toolMembership, securityLogQuery, securityLogKey, now = Date.now,
}) {
  const router = express.Router();
  const allowedOrigins = new Set(origins);
  const auth = createAdminAuth({ store, username, passwordHash, now });
  const logSubjects = securityLogKey && createSecurityLogSubjects({ store, key: securityLogKey, platformUsername: auth.username });
  const accounts = createAdminAccounts(store, auth.username);
  const data = createAdminData(store, { now, qrCode });
  const homework = createAdminHomework({ store, mediaStorage, now });
  const tools = createAdminTools(store, { mediaStorage, now });
  const cookie = { httpOnly: true, sameSite: 'strict', secure, path: '/admin-api' };
  const json = express.json({ limit: '16kb' });
  const toolSettingsJson = express.json({ limit: '512kb' });
  const uploadPhoto = multer({
    storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 + 1, files: 1, fields: 0, parts: 2 },
  }).single('file');
  const uploadAttachment = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxVideoBytes + 1, files: 1, fields: 2, fieldSize: 2048, parts: 4 },
  }).single('file');
  const uploadToolIcon = multer({
    storage: multer.memoryStorage(), limits: { fileSize: maxToolIconBytes + 1, files: 1, fields: 0, parts: 2 },
  }).single('file');

  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    const origin = req.get('origin');
    if ((origin && !allowedOrigins.has(origin)) || req.get('sec-fetch-site') === 'cross-site') {
      return failure(res, 403, 'FORBIDDEN', '访问来源不在后台允许范围内。');
    }
    next();
  });

  router.post('/session', json, async (req, res) => {
    if (!auth.allowLogin(req.ip || req.socket.remoteAddress)) {
      return failure(res, 429, 'RATE_LIMITED', '尝试次数过多，请稍后再登录。');
    }
    const login = await auth.login(req.body?.username, req.body?.password);
    if (!login) return failure(res, 401, 'UNAUTHENTICATED', '账号或密码不正确。');
    const existing = tokenFrom(req);
    if (existing) auth.logout(existing);
    req.admin = login.actor;
    res.cookie(cookieName, login.token, { ...cookie, maxAge: auth.sessionLifetime });
    return success(res, login.actor);
  });

  router.use(async (req, res, next) => {
    req.admin = await auth.actor(tokenFrom(req));
    if (!req.admin) return failure(res, 401, 'UNAUTHENTICATED', '请先登录管理后台。');
    next();
  });

  function platformOnly(req, res, next) {
    if (req.admin.role !== 'platform') return failure(res, 403, 'FORBIDDEN', '此操作仅向超级管理员开放。');
    next();
  }

  router.get('/security-logs', platformOnly, async (req, res) => {
    if (!securityLogQuery) return failure(res, 503, 'LOGS_UNAVAILABLE', '当前环境未启用审计日志查询。');
    const connection = new AbortController();
    const abort = () => connection.abort();
    res.once('close', abort);
    try {
      const result = await securityLogQuery(req.query, AbortSignal.any([connection.signal, AbortSignal.timeout(8000)]));
      if (logSubjects) result.items = await logSubjects.summarize(result.items);
      res.locals.auditReadPolling = req.query.live === '1';
      return success(res, result);
    } catch (error) {
      if (!res.destroyed) throw error;
    } finally {
      res.removeListener('close', abort);
    }
  });
  router.get('/security-logs/subjects', platformOnly, async (req, res) => {
    if (!logSubjects) return failure(res, 503, 'LOGS_UNAVAILABLE', '当前环境未启用日志身份查询。');
    return success(res, await logSubjects.lookup(req.query));
  });

  const catalogPath = '/tools/catalog';
  router.use('/stories', platformOnly, createAdminStoryRouter({ store, mediaStorage }));
  if (photoSolvingSettings) {
    const photoSolvingPath = '/tools/photo-solving';
    router.get(photoSolvingPath, platformOnly, async (_req, res) => success(res, await photoSolvingSettings.describe()));
    router.put(photoSolvingPath, platformOnly, json, async (req, res) => success(res, await photoSolvingSettings.save(req.body)));
  }
  if (toolMembershipSettings) {
    const paymentSettingsPath = '/tool-membership/settings';
    router.get(paymentSettingsPath, platformOnly, async (_req, res) => success(res, await toolMembershipSettings.describe()));
    router.put(paymentSettingsPath, platformOnly, json, async (req, res) => success(res, await toolMembershipSettings.save(req.body)));
  }
  router.get('/tool-membership/orders', platformOnly, async (req, res) =>
    success(res, await store.toolMembershipOrders.report(req.query)));
  router.post('/tool-membership/orders/:id/sync', platformOnly, async (req, res) => {
    if (!toolMembership) fail('PAYMENT_UNAVAILABLE', '当前环境无法向微信查单。');
    return success(res, await toolMembership.syncOrder(req.params.id));
  });
  const membershipGrantsPath = '/tool-membership/grants';
  router.use(membershipGrantsPath, platformOnly);
  router.get(membershipGrantsPath + '/parents', async (req, res) =>
    success(res, await store.toolMembershipGrants.parents(req.query)));
  router.get(membershipGrantsPath, async (req, res) =>
    success(res, await store.toolMembershipGrants.list(req.query)));
  router.post(membershipGrantsPath, json, async (req, res) =>
    success(res, await store.toolMembershipGrants.create(req.body, now())));
  router.delete(membershipGrantsPath + '/:id', async (req, res) =>
    success(res, await store.toolMembershipGrants.revoke(req.params.id, now())));
  router.use(catalogPath, platformOnly);
  router.get(catalogPath, async (_req, res) => success(res, await tools.getCatalog()));
  router.put(catalogPath, toolSettingsJson, async (req, res) => success(res, await tools.saveCatalog(req.body)));
  router.post(catalogPath + '/icons', (req, res, next) => {
    uploadToolIcon(req, res, error => {
      if (error?.code === 'LIMIT_FILE_SIZE') return failure(res, 413, 'IMAGE_TOO_LARGE', '工具图标请控制在 512 KB 以内。');
      return next(error);
    });
  }, async (req, res) => success(res, await tools.uploadIcon(req.file?.buffer)));
  router.get(catalogPath + '/icons/:iconId', async (req, res, next) => {
    const { absolutePath, mime } = await tools.openIcon(req.params.iconId);
    res.type(mime).set('Referrer-Policy', 'no-referrer');
    return res.sendFile(absolutePath, { cacheControl: false, acceptRanges: false, lastModified: false }, error => {
      if (error) next(error);
    });
  });

  router.use('/organizations/:id', (req, res, next) => {
    if (req.admin.role !== 'platform' && !req.admin.organizationIds.includes(req.params.id)) {
      return failure(res, 403, 'FORBIDDEN', '该账号没有此机构的管理权限。');
    }
    res.locals.auditOrganizationId = req.params.id;
    next();
  });
  router.param('student', (_req, res, next, id) => {
    // The audit logger includes route subjects only after a successful management response.
    res.locals.auditStudentId = id;
    next();
  });
  router.use('/organizations/:id/finance', (req, res, next) => {
    if (req.admin.role !== 'platform' && !req.admin.menuKeys.includes(financeMenuKey)) {
      return failure(res, 403, 'FINANCE_FORBIDDEN', '该账号没有财务管理权限。');
    }
    next();
  }, createFinanceRouter({ store, mediaStorage, now }));
  router.use('/organizations/:id/meals', (req, res, next) => {
    if (req.admin.role !== 'platform' && !req.admin.menuKeys.includes(mealsMenuKey)) {
      return failure(res, 403, 'MEALS_FORBIDDEN', '该账号没有餐食管理权限。');
    }
    next();
  });
  router.use('/organizations/:id/meals/expenses', createMealExpenseRouter({ store, mediaStorage, now }));
  router.use('/organizations/:id/meals', createMealContentRouter({ store, mediaStorage, now }));
  router.use('/organizations/:id/meals', (_req, res) => failure(res, 404, 'NOT_FOUND', '餐食管理接口不存在。'));
  const toolsPath = '/organizations/:id/tools';
  router.use(toolsPath, (req, res, next) => {
    if (req.admin.role !== 'platform') {
      return failure(res, 403, 'TOOLS_FORBIDDEN', '实用工具管理仅向超级管理员开放。');
    }
    next();
  });
  router.get(toolsPath, async (req, res) => success(res, await tools.get(req.params.id)));
  router.put(toolsPath, json, async (req, res) => success(res, await tools.save(req.params.id, req.body)));
  router.use('/organizations/:id', (req, res, next) => {
    if (req.admin.role !== 'platform' && !req.admin.menuKeys.includes(personnelMenuKey)) {
      return failure(res, 403, 'MENU_FORBIDDEN', '该账号没有人员管理权限。');
    }
    next();
  });

  router.get('/session', (req, res) => success(res, req.admin));
  router.patch('/session/password', json, async (req, res) => {
    await auth.changePassword(tokenFrom(req), req.body);
    res.clearCookie(cookieName, cookie);
    return success(res, null);
  });
  router.delete('/session', (req, res) => {
    auth.logout(tokenFrom(req));
    res.clearCookie(cookieName, cookie);
    return success(res, null);
  });

  router.get('/accounts', platformOnly, async (req, res) => {
    const organizationId = text(req.query.organizationId, '机构标识', 64);
    const status = req.query.status || 'all';
    if (!['all', 'active', 'disabled'].includes(status)) fail('INVALID_INPUT', '请选择有效的后台账号状态');
    const { items: accountsList } = await accounts.listAccounts();
    const items = accountsList.filter(account =>
      (!organizationId || account.organizationIds.includes(organizationId)) &&
      (status === 'all' || (account.active !== false) === (status === 'active')));
    if (!requestsPage(req.query)) return success(res, { items });
    const page = pageItems(items, req.query);
    const ids = new Set(page.items.flatMap(({ organizationIds }) => organizationIds));
    const { items: organizations } = await data.listOrganizations();
    const organizationNames = Object.fromEntries(organizations.filter(({ id }) => ids.has(id)).map(({ id, name }) => [id, name]));
    return success(res, { ...page, organizationNames });
  });
  router.post('/accounts', platformOnly, json, async (req, res) => success(res, await accounts.createAccount(req.body)));
  router.patch('/accounts/:username', platformOnly, json, async (req, res) =>
    success(res, await accounts.updateAccount(req.params.username, req.body)));

  router.get('/organizations', async (req, res) => {
    const platform = req.admin.role === 'platform';
    const { items: authorized } = await data.listOrganizations(platform ? undefined : req.admin.organizationIds);
    const items = platform || req.admin.menuKeys.includes(personnelMenuKey)
      ? authorized : authorized.map(({ id, code, name }) => ({ id, code, name }));
    if (!requestsPage(req.query)) return success(res, { items });
    const page = pageItems(items, req.query);
    const selected = items.find(({ id }) => id === req.query.include);
    return success(res, { ...page, ...(selected ? { selected } : {}) });
  });
  router.post('/organizations', platformOnly, json, async (req, res) => {
    const result = await data.createOrganization(req.body);
    res.locals.auditOrganizationId = result.organization?.id;
    return success(res, result);
  });
  router.get('/organizations/:id', async (req, res) => success(res, req.query.view === 'summary'
    ? await data.organizationSummary(req.params.id) : await data.getOrganization(req.params.id)));
  router.get('/organizations/:id/records/:kind', async (req, res) =>
    success(res, await data.organizationRecords(req.params.id, req.params.kind, req.query)));
  router.get('/organizations/:id/options/:kind', async (req, res) =>
    success(res, await data.organizationOptions(req.params.id, req.params.kind, req.query)));
  router.patch('/organizations/:id', json, async (req, res) => success(res, await data.updateOrganization(req.params.id, req.body)));
  router.delete('/organizations/:id', platformOnly, async (req, res) => {
    const id = req.params.id;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return failure(res, 400, 'INVALID_INPUT', '请选择有效的机构。');
    if (!await store.archiveOrganization(id)) return failure(res, 404, 'NOT_FOUND', '机构不存在');
    return success(res, { removed: true });
  });
  const [teacherPath, studentPath] = scopes;
  router.post(teacherPath, json, async (req, res) => success(res, await data.addTeacher(req.params.id, req.body)));
  router.patch(teacherPath + '/:account', json, async (req, res) => {
    if (Object.hasOwn(req.body || {}, 'canManageFinance')
        && req.admin.role !== 'platform' && !req.admin.menuKeys.includes(financeMenuKey)) {
      return failure(res, 403, 'FINANCE_FORBIDDEN', '该账号没有分配财务管理权限的权限。');
    }
    if (Object.hasOwn(req.body || {}, 'canManageMealExpenses')
        && req.admin.role !== 'platform' && !req.admin.menuKeys.includes(mealsMenuKey)) {
      return failure(res, 403, 'MEAL_EXPENSES_FORBIDDEN', '该账号没有分配餐食费用管理权限的权限。');
    }
    return success(res, await data.updateTeacher(req.params.id, req.params.account, req.body));
  });
  router.delete(teacherPath + '/:account', async (req, res) =>
    success(res, await data.updateTeacher(req.params.id, req.params.account, { status: 'archived' })));
  router.post(studentPath, json, async (req, res) => {
    const result = await data.addStudent(req.params.id, req.body);
    res.locals.auditStudentId = result.student?.id;
    return success(res, result);
  });
  router.patch(studentPath + '/:student', json, async (req, res) =>
    success(res, await data.updateStudent(req.params.id, req.params.student, req.body)));
  router.delete(studentPath + '/:student', async (req, res) =>
    success(res, await data.deleteStudent(req.params.id, req.params.student)));
  const homeworkPath = studentPath + '/:student/homework';
  router.get(homeworkPath + '/dates', async (req, res) =>
    success(res, await homework.listDates(req.params.id, req.params.student, req.query)));
  router.get(homeworkPath, async (req, res) =>
    success(res, await homework.getDay(req.params.id, req.params.student, req.query)));
  router.put(homeworkPath + '/feedback', json, async (req, res) =>
    success(res, await homework.saveFeedback(req.params.id, req.params.student, req.body, req.admin.username)));
  router.post(homeworkPath + '/photos', uploadPhoto, async (req, res) => {
    if (!req.file) return failure(res, 400, 'INVALID_UPLOAD', '请选择要上传的图片。');
    return success(res, await homework.uploadAsset(req.params.id, req.params.student, req.query.date, req.file.buffer, req.admin.username));
  });
  router.post(homeworkPath + '/attachments', (req, res, next) => uploadAttachment(req, res, error => {
    if (error?.code === 'LIMIT_FILE_SIZE') {
      return failure(res, 413, 'INPUT_TOO_LARGE', '单个视频请控制在 30 MB 以内，文档请控制在 20 MB 以内。');
    }
    return next(error);
  }), async (req, res) => {
    if (!req.file) return failure(res, 400, 'INVALID_UPLOAD', '请选择要上传的视频或文档。');
    const { kind, name } = req.body || {};
    return success(res, await homework.uploadAsset(req.params.id, req.params.student, req.query.date, req.file.buffer,
      req.admin.username, { kind, name }));
  });
  router.get(homeworkPath + '/photos/:photo', async (req, res, next) => {
    const result = await homework.openPhoto(req.params.id, req.params.student, req.query.date, req.params.photo, req.admin.username);
    res.set('Referrer-Policy', 'no-referrer');
    if (req.query.poster === '1') return sendHomeworkPoster(res, result);
    applyAttachmentHeaders(res, result);
    return res.sendFile(result.absolutePath, { cacheControl: false, acceptRanges: result.kind === 'video', lastModified: false }, (error) => {
      if (error) next(error);
    });
  });
  router.post('/organizations/:id/assign-students', json, async (req, res) =>
    success(res, await data.assignStudents(req.params.id, req.body)));
  router.get('/organizations/:id/enrollment-codes', async (req, res) =>
    success(res, { ...await data.enrollmentCodes(req.params.id), mode: qrMode }));
  router.post('/organizations/:id/enrollment-codes/:type', json, async (req, res) => {
    const version = req.body?.version || req.body?.envVersion || 'release';
    if (req.admin.role !== 'platform' && version !== 'release') {
      return failure(res, 403, 'FORBIDDEN', '体验版和开发版登记码仅向超级管理员开放。');
    }
    return success(res, await data.configureEnrollmentCode(req.params.id, req.params.type, req.body));
  });
  router.patch('/organizations/:id/enrollment-requests/:request', json, async (req, res) => {
    const result = await data.resolveEnrollmentRequest(req.params.id, req.params.request, req.body);
    res.locals.auditStudentId = result.studentId;
    return success(res, result);
  });
  router.delete(studentPath + '/:student/parents/:parent', async (req, res) =>
    success(res, await data.unlinkParent(req.params.id, req.params.student, req.params.parent)));
  router.delete('/organizations/:id/parents/:parent', async (req, res) =>
    success(res, await data.deleteParent(req.params.id, req.params.parent)));

  router.use((_req, res) => failure(res, 404, 'NOT_FOUND', '管理接口不存在。'));
  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.code === 'LIMIT_FILE_SIZE') return failure(res, 413, 'IMAGE_TOO_LARGE', '单张图片请控制在 8 MB 以内。');
    if (error instanceof multer.MulterError) return failure(res, 400, 'INVALID_UPLOAD', '图片上传格式有误。');
    if (Object.hasOwn(statuses, error.code)) return failure(res, statuses[error.code], error.code, error.message);
    if (error instanceof BusinessError) return failure(res, 400, error.code, error.message);
    if (error.status === 400 || error.status === 413) return failure(res, error.status, 'INVALID_INPUT', '请求内容无效。');
    const code = typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'INTERNAL';
    console.error('后台请求出错', code);
    return failure(res, 500, 'INTERNAL', '后台暂时无法处理请求。');
  });
  return router;
}

module.exports = { createAdminRouter };
