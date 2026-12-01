'use strict';

const express = require('express');
const multer = require('multer');
const { createBusiness } = require('./business');
const { createEnrollment } = require('./enrollment');
const { createMiniFinanceRouter } = require('./mini-finance-http');
const { createMealExpenseRouter } = require('./admin-meal-expenses');
const { createMiniStoryRouter } = require('./story-http');
const { BusinessError } = require('./validation');
const { requestsPage, pageItems } = require('./pagination');
const {
  parsePdfPreviewInput, parseHandwritingPdfPreviewUpload, renderPdfPreview, PdfPreviewError,
  pdfPreviewRequestLimit, handwritingPdfPreviewBytesLimit,
} = require('./pdf-preview');
const { maxPhotoSolvingImageBytes } = require('./photo-solving');
const { handwritingEraseKey } = require('./tools');
const { createToolAccess, checkToolOrganization, publicToolAudience } = require('./tool-access');
const { createToolMembership } = require('./tool-membership');
const { createMembershipNotification } = require('./tool-membership-notification');
const { maxVideoBytes, applyAttachmentHeaders } = require('./homework-attachment');
const { sendHomeworkPoster } = require('./homework-video-poster');
const { parseRecordShare, invalidShare, shareUnavailable } = require('./record-share');

const invalidInvite = { code: 'INVITE_INVALID', message: '二维码无效或已失效，请重新获取。' };
const authRequired = { code: 'UNAUTHENTICATED', message: '登录已失效，请重新打开小程序。' };
const notBound = { code: 'NOT_BOUND', message: '请先绑定所在机构。' };
const changedOrganization = { code: 'ORG_CHANGED', message: '当前机构已变更，请刷新后再操作。' };
const invalidInput = { code: 'INVALID_INPUT', message: '请求格式有误，请检查后重试。' };
const invitePattern = /^[a-zA-Z0-9_-]{22}$/;
const organizationPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const tokenPattern = /^Bearer ([A-Za-z0-9_-]{43})$/i;
const imageLimit = 8 * 1024 * 1024;

function success(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

function reject(res, status, error) {
  return res.status(status).json({ ok: false, error });
}

function reply(res, result) {
  if (result.ok) return success(res, result.data);
  const status = {
    UNAUTHENTICATED: 401,
    FORBIDDEN: 403,
    REVIEW_FORBIDDEN: 403,
    FINANCE_FORBIDDEN: 403,
    MEAL_EXPENSES_FORBIDDEN: 403,
    NOT_BOUND: 403,
    ORG_CHANGED: 409,
    NOT_FOUND: 404,
    SHARED_RECORD_UNAVAILABLE: 404,
    INVITE_INVALID: 404,
    ALREADY_BOUND: 409,
    CONFLICT: 409,
    MENU_CHANGED: 409,
    QR_AUTH_REQUIRED: 422,
    QR_GENERATION_FAILED: 502,
    WECHAT_UNAVAILABLE: 502,
    PAYMENT_UNAVAILABLE: 503,
    PAYMENT_UPSTREAM: 502,
    PAYMENT_IN_PROGRESS: 409,
    PAYMENT_LOGIN_EXPIRED: 400,
    PAYMENT_ORDER_MISMATCH: 409,
    PAYMENT_PRICE_CHANGED: 409,
    PHOTO_SOLVING_UNAVAILABLE: 503,
    PHOTO_SOLVING_CUT_DISABLED: 503,
    PHOTO_SOLVING_UPSTREAM: 502,
    PHOTO_SOLVING_TIMEOUT: 504,
    PHOTO_SOLVING_FILTERED: 422,
    PHOTO_SOLVING_STORAGE: 500,
    PHOTO_SOLVING_PERMIT_REQUIRED: 409,
    PHOTO_SOLVING_AD_REQUIRED: 403,
    HANDWRITING_ERASE_UNAVAILABLE: 503,
    HANDWRITING_ERASE_UPSTREAM: 502,
    HANDWRITING_ERASE_TIMEOUT: 504,
    HANDWRITING_ERASE_RATE_LIMITED: 429,
    HANDWRITING_ERASE_PERMIT_REQUIRED: 409,
    HANDWRITING_ERASE_AD_REQUIRED: 403,
    HANDWRITING_RECOGNIZE_UNAVAILABLE: 503,
    HANDWRITING_RECOGNIZE_UPSTREAM: 502,
    HANDWRITING_RECOGNIZE_TIMEOUT: 504,
    HANDWRITING_RECOGNIZE_RATE_LIMITED: 429,
    IMAGE_TOO_LARGE: 413,
    INPUT_TOO_LARGE: 413,
    INTERNAL: 500,
  }[result.error.code] || 400;
  return reject(res, status, result.error);
}

function limitAttempts({ limit, windowMs, now, identify }) {
  const windows = new Map();
  let nextSweep = 0;
  return (req, res, next) => {
    const time = now();
    if (time >= nextSweep) {
      for (const [key, window] of windows) {
        if (window.until <= time) windows.delete(key);
      }
      nextSweep = time + windowMs;
    }
    const key = identify(req);
    let window = windows.get(key);
    if (!window || window.until <= time) {
      if (!window && windows.size >= 10000) return reject(res, 429, { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试。' });
      window = { count: 0, until: time + windowMs };
      windows.set(key, window);
    }
    window.count += 1;
    if (window.count > limit) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((window.until - time) / 1000))));
      return reject(res, 429, { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试。' });
    }
    next();
  };
}

function createHttpApp({ store, wechat, mediaStorage, adminRouter, adminWebDirectory, photoSolving,
  membershipConfig, readMembershipConfig, toolMembership, securityLog, now = Date.now, onError = () => {} }) {
  const app = express();
  const parseJson = express.json({ limit: '40kb' });
  const membership = toolMembership ?? createToolMembership({
    store, wechat, config: membershipConfig, readConfig: readMembershipConfig, now, onError,
  });
  const toolAccess = createToolAccess({ store, mediaStorage, now });
  const parsePdfPreviewJson = express.json({ limit: pdfPreviewRequestLimit });
  const uploadHandwritingPdfPreview = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: handwritingPdfPreviewBytesLimit + 1, files: 1, fields: 2, fieldSize: 64, parts: 4 },
  }).single('pdf');
  const limitEnrollments = limitAttempts({ limit: 12, windowMs: 60000, now, identify: (req) => req.auth.openid });
  const limitPdfPreviews = limitAttempts({ limit: 60, windowMs: 60000, now, identify: (req) => req.auth.openid });
  const uploadFile = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: imageLimit + 1, files: 1, fields: 0, parts: 2 },
  }).single('file');
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', 'loopback');
  if (securityLog) app.use(securityLog);
  app.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  });

  const businessFor = (organization, res) => createBusiness({
    organization,
    db: store.scope(organization.id),
    qrCode: wechat.qrCode,
    mediaStorage,
    now,
    onError,
    auditStudent: res ? id => { res.locals.auditStudentId = id; } : undefined,
  });

  async function requireAuth(req, res, next) {
    const token = tokenPattern.exec(req.get('authorization') || '')?.[1];
    const session = token && await store.getSession(token);
    if (!session) return reject(res, 401, authRequired);
    req.auth = session;
    next();
  }

  async function assertOrganization(req, res, next) {
    if (!req.auth.organizationId) return reject(res, 403, notBound);
    if (req.get('x-organization-id') !== req.auth.organizationId) return reject(res, 409, changedOrganization);
    const organization = await store.findOrganization(req.auth.organizationId);
    if (!organization) return reject(res, 403, notBound);
    req.organization = organization;
    res.locals.auditOrganizationId = organization.id;
    next();
  }

  function checkToolHeader(req, _res, next) {
    checkToolOrganization(req.auth.organizationId, req.get('x-organization-id'));
    next();
  }

  function guest() {
    return { role: 'guest', student: null, students: [], organization: null, toolsEnabled: true };
  }

  async function sessionDetails(session) {
    const reviewedOrganizations = await store.listEnrollmentOrganizations(session.openid);
    await Promise.all(reviewedOrganizations.map((organization) =>
      createEnrollment({ db: store.scope(organization.id), organization, now }).completeLegacyApprovals(session.openid)));
    const memberships = await store.listOrganizationsFor(session.openid);
    const active = memberships.find(({id}) => id === session.organizationId) || memberships[0];
    if (!active) return { ok: true, data: guest() };
    if (active.id !== session.organizationId && !await store.setSessionOrganization(session.id, active.id)) {
      return { ok: false, error: authRequired };
    }
    return businessFor(active).execute({ action: 'getSession' }, session.openid);
  }

  app.get('/healthz', (_req, res) => success(res, { status: 'ready' }));

  async function sharedRecordContext(token) {
    const reference = parseRecordShare(mediaStorage, token);
    if (!reference) return { error: invalidShare };
    const organization = await store.findOrganization(reference.organizationId);
    return organization ? { reference, organization } : { error: shareUnavailable };
  }

  app.post('/api/v1/shared-records/read', parseJson, async (req, res) => {
    const token = req.body?.token;
    const context = await sharedRecordContext(token);
    if (context.error) return reject(res, 404, context.error);
    const result = await businessFor(context.organization, res).readSharedRecord(context.reference, token);
    if (result.ok) res.locals.auditOrganizationId = context.organization.id;
    return reply(res, result);
  });

  app.post('/api/v1/session', limitAttempts({ limit: 25, windowMs: 60000, now, identify: (req) => req.ip }), parseJson, async (req, res) => {
    const code = req.body?.code;
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(code)) return reject(res, 400, invalidInput);
    let openid;
    try {
      openid = await wechat.exchangeCode(code);
    } catch (error) {
      if (error.code === 'WECHAT_LOGIN') return reject(res, 400, { code: error.code, message: error.message });
      if (error.code === 'WECHAT_CONFIG' || error.code === 'WECHAT_UNAVAILABLE') {
        return reject(res, 502, { code: error.code, message: error.message });
      }
      throw error;
    }
    const { token, session } = await store.createSession(openid);
    req.auth = session;
    if (typeof req.body.organizationId === 'string' && organizationPattern.test(req.body.organizationId)) {
      await store.setSessionOrganization(session.id, req.body.organizationId);
    }
    return success(res, { token });
  });

  app.post('/api/v1/actions', requireAuth, parseJson, (req, res, next) => {
    if (req.body?.action === 'enrollmentSubmit') return limitEnrollments(req, res, next);
    next();
  }, async (req, res, next) => {
    const input = req.body;
    if (!input || typeof input.action !== 'string' || !/^[a-zA-Z]+$/.test(input.action) || input.action.length > 40) {
      return reject(res, 400, invalidInput);
    }
    const { auth } = req;
    if (input.action === 'getSession') return reply(res, await sessionDetails(auth));
    if (input.action === 'listTools' || input.action === 'getBannerSettings') {
      return success(res, await toolAccess[input.action](auth, req.get('x-organization-id')));
    }
    if (input.action === 'listOrganizations') {
      const memberships = await store.listOrganizationsFor(auth.openid);
      const items = memberships.map(({ id, name }) => ({ id, name }));
      try {
        return success(res, requestsPage(input) ? pageItems(items, input) : { items });
      } catch (error) {
        if (!(error instanceof BusinessError)) throw error;
        return reply(res, { ok: false, error: { code: error.code, message: error.message } });
      }
    }
    if (input.action === 'selectOrganization') {
      if (typeof input.organizationId !== 'string' || !organizationPattern.test(input.organizationId)) {
        return reject(res, 400, invalidInput);
      }
      const selected = await store.setSessionOrganization(auth.id, input.organizationId);
      if (!selected) return reject(res, 403, { code: 'FORBIDDEN', message: '你没有查看此机构的权限。' });
      const organization = await store.findOrganization(selected.organizationId);
      if (!organization) return reject(res, 403, notBound);
      res.locals.auditOrganizationId = organization.id;
      return reply(res, await businessFor(organization).execute({ action: 'getSession' }, auth.openid));
    }
    if (input.action === 'inviteInspect' || input.action === 'inviteAccept') return reject(res, 404, invalidInvite);
    if (input.action === 'enrollmentList') {
      const organizations = await store.listEnrollmentOrganizations(auth.openid);
      const results = await Promise.all(organizations.map((org) => businessFor(org).execute(input, auth.openid)));
      const failure = results.find((result) => !result.ok);
      if (failure) return reply(res, failure);
      const items = results.flatMap((result) => result.data.items);
      items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      return success(res, { items });
    }
    if (input.action === 'enrollmentConfirm') {
      if (typeof input.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(input.requestId)) return reject(res, 400, invalidInput);
      const organization = await store.findEnrollmentOrganization(input.requestId, auth.openid);
      if (!organization) return reject(res, 404, { code: 'NOT_FOUND', message: '申请不存在。' });
      const result = await businessFor(organization).execute(input, auth.openid);
      if (result.ok && !await store.setSessionOrganization(auth.id, organization.id)) return reject(res, 403, notBound);
      if (result.ok) res.locals.auditOrganizationId = organization.id;
      return reply(res, result);
    }
    if (input.action === 'enrollmentInspect' || input.action === 'enrollmentSubmit') {
      let organization;
      if (input.token) {
        if (typeof input.token !== 'string' || !invitePattern.test(input.token)) return reject(res, 404, invalidInvite);
        organization = await store.findInviteOrganization(input.token);
      } else if (input.type === 'parent' && typeof input.organizationId === 'string' && organizationPattern.test(input.organizationId)) {
        organization = await store.findOrganization(input.organizationId);
      }
      if (!organization) return reject(res, 404, invalidInvite);
      const result = await businessFor(organization).execute(input, auth.openid);
      if (result.ok && result.data.status === 'active' && !await store.setSessionOrganization(auth.id, organization.id)) {
        return reject(res, 403, notBound);
      }
      if (result.ok) res.locals.auditOrganizationId = organization.id;
      return reply(res, result);
    }
    return assertOrganization(req, res, next);
  }, async (req, res) => reply(res, await businessFor(req.organization, res).execute(req.body, req.auth.openid)));

  app.use('/api/v1/finance', requireAuth, assertOrganization, createMiniFinanceRouter({ store, mediaStorage, now }));
  app.use('/api/v1/meal-expenses', requireAuth, assertOrganization,
    createMealExpenseRouter({ store, mediaStorage, now, miniProgram: true }));
  app.use('/api/v1/stories', createMiniStoryRouter({ store, mediaStorage, requireAuth, toolAccess }));

  const membershipPath = '/api/v1/tools/membership';
  const memberAttempts = (limit) => limitAttempts({ limit, windowMs: 60000, now, identify: (req) => req.auth.openid });
  app.post(`${membershipPath}/status`, requireAuth, memberAttempts(90), async (req, res) =>
    success(res, await membership.status(req.auth.openid)));
  app.post(`${membershipPath}/reward-popup`, requireAuth, memberAttempts(90), async (req, res) =>
    success(res, await membership.rewardPopup(req.auth.openid)));
  app.post(`${membershipPath}/create-order`, requireAuth, memberAttempts(8), parseJson, async (req, res) =>
    success(res, await membership.createOrder(req.auth.openid, req.body?.code, req.body?.expectedPriceFen)));
  app.post(`${membershipPath}/confirm-order`, requireAuth, memberAttempts(30), parseJson, async (req, res) =>
    success(res, await membership.confirmOrder(req.auth.openid, req.body?.outTradeNo)));

  if (readMembershipConfig || membershipConfig?.notifyToken) {
    const notificationForRequest = async () => createMembershipNotification(
      readMembershipConfig ? await readMembershipConfig() : membershipConfig, now);
    app.get(`${membershipPath}/notify`, async (req, res) => {
      const notification = await notificationForRequest();
      const challenge = notification.verifyUrl(req.query);
      return challenge === null ? res.sendStatus(403) : res.type('text/plain').send(challenge);
    });
    app.post(`${membershipPath}/notify`, express.text({ type: '*/*', limit: '32kb' }), async (req, res) => {
      const notification = await notificationForRequest();
      const event = notification.readEvent(req.query, req.body);
      if (!event) return res.sendStatus(403);
      try {
        const result = await membership.notify(event);
        return result ? res.json(notification.reply(result)) : res.type('text/plain').send('success');
      } catch (error) {
        onError(error);
        return res.json(notification.reply({ ErrCode: 1, ErrMsg: 'processing_failed' }));
      }
    });
  }

  if (photoSolving) {
    function uploadImage(fields) {
      const middleware = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: maxPhotoSolvingImageBytes + 1, files: 1, fields, fieldSize: 64, parts: fields + 2 },
      }).single('image');
      return (req, res, next) => middleware(req, res, error => {
        if (error?.code === 'LIMIT_FILE_SIZE') {
          return reject(res, 413, { code: 'IMAGE_TOO_LARGE', message: '题目图片请控制在 5 MB 以内。' });
        }
        return next(error);
      });
    }
    const limitPhotoSolving = limitAttempts({ limit: 20, windowMs: 60000, now, identify: req => req.auth.openid });
    const limitPhotoSolvingAccess = limitAttempts({ limit: 30, windowMs: 60000, now, identify: req => req.auth.openid });
    function access(req, operation, toolKey, assertAvailable = photoSolving.assertAvailable) {
      const { categoryId, submissionId } = req.body ?? {};
      if (typeof categoryId !== 'string' || !organizationPattern.test(categoryId)) {
        throw new BusinessError(invalidInput.code, invalidInput.message);
      }
      return toolAccess.photoAccess(req.auth, req.get('x-organization-id'), { operation, categoryId, submissionId, toolKey }, assertAvailable);
    }
    for (const operation of ['prepare', 'reward']) {
      app.post(`/api/v1/tools/photo-solving/${operation}`, requireAuth, checkToolHeader, limitPhotoSolvingAccess,
        parseJson, async (req, res) => success(res, await access(req, operation)));
    }
    for (const operation of ['cut', 'solve']) {
      const isSolve = operation === 'solve';
      app.post(`/api/v1/tools/photo-solving/${operation}`, requireAuth, checkToolHeader, limitPhotoSolving,
        uploadImage(isSolve ? 3 : 1), async (req, res) => {
          const legacyMode = req.body?.mode;
          if (isSolve && legacyMode !== undefined && legacyMode !== 'fast') {
            return reject(res, 400, { code: 'INVALID_INPUT', message: '当前解题接口不支持此模式。' });
          }
          await access(req, operation);
          if (!req.file?.size) return reject(res, 400, { code: 'INVALID_UPLOAD', message: '请选择题目照片。' });
          return success(res, await photoSolving[operation](req.file.buffer));
        });
    }
    if (photoSolving.eraseHandwriting) {
      const allowErase = (req, operation) => access(req, operation, handwritingEraseKey, photoSolving.assertHandwritingEraseAvailable);
      for (const operation of ['prepare', 'reward']) {
        app.post(`/api/v1/tools/handwriting-erase/${operation}`, requireAuth, checkToolHeader, limitPhotoSolvingAccess,
          parseJson, async (req, res) => success(res, await allowErase(req, operation)));
      }
      const imageOperations = [
        ['erase', photoSolving.eraseHandwriting], ['cut', photoSolving.cutErasedPaper],
        ['recognize', photoSolving.recognizeErasedQuestion],
      ];
      for (const [operation, run] of imageOperations) {
        if (!run) continue;
        app.post(`/api/v1/tools/handwriting-erase/${operation}`, requireAuth, checkToolHeader, limitPhotoSolving,
          uploadImage(operation === 'erase' ? 2 : 1), async (req, res) => {
            await allowErase(req, operation === 'recognize' ? 'cut' : operation);
            if (!req.file?.size) return reject(res, 400, { code: 'INVALID_UPLOAD', message: '请选择试卷图片。' });
            return success(res, await run(req.file.buffer));
          });
      }
    }
  }

  function receivePdfPreview(req, res, next) {
    if (!req.is('multipart/form-data')) return parsePdfPreviewJson(req, res, next);
    return uploadHandwritingPdfPreview(req, res, (error) => {
      if (error?.code === 'LIMIT_FILE_SIZE') {
        const failure = new PdfPreviewError('INPUT_TOO_LARGE');
        return reject(res, failure.status, { code: failure.code, message: failure.message });
      }
      return next(error);
    });
  }

  app.post('/api/v1/tools/pdf-preview', requireAuth, checkToolHeader, limitPdfPreviews, receivePdfPreview, async (req, res) => {
    try {
      const { categoryId, toolKey, pdf, page } = req.is('multipart/form-data')
        ? parseHandwritingPdfPreviewUpload(req.body, req.file?.buffer)
        : parsePdfPreviewInput(req.body);
      const { tool } = await toolAccess.toolView(req.auth, req.get('x-organization-id'), categoryId, toolKey);
      if (!tool) return reject(res, 403, { code: 'FORBIDDEN', message: '当前工具不可用。' });
      return success(res, await renderPdfPreview(pdf, page));
    } catch (error) {
      if (!(error instanceof PdfPreviewError)) throw error;
      if (error.status === 503) res.set('Retry-After', '1');
      return reject(res, error.status, { code: error.code, message: error.message });
    }
  });

  app.post('/api/v1/media', requireAuth, assertOrganization,
    limitAttempts({ limit: 45, windowMs: 60000, now, identify: (req) => req.auth.openid }), uploadFile, async (req, res) => {
      if (!req.file) return reject(res, 400, { code: 'INVALID_UPLOAD', message: '请选择要上传的图片。' });
      return reply(res, await businessFor(req.organization).upload(req.file.buffer, req.auth.openid));
    });

  const uploadHomeworkAttachment = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxVideoBytes + 1, files: 1, fields: 2, fieldSize: 2048, parts: 4 },
  }).single('file');

  app.post('/api/v1/homework/attachments', requireAuth, assertOrganization,
    limitAttempts({ limit: 45, windowMs: 60000, now, identify: req => req.auth.openid }),
    (req, res, next) => uploadHomeworkAttachment(req, res, error => {
      if (error?.code === 'LIMIT_FILE_SIZE') {
        return reject(res, 413, { code: 'INPUT_TOO_LARGE', message: '单个视频请控制在 30 MB 以内，文档请控制在 20 MB 以内。' });
      }
      if (error instanceof multer.MulterError) {
        return reject(res, 400, { code: 'INVALID_UPLOAD', message: '附件上传格式有误。' });
      }
      return next(error);
    }),
    async (req, res) => {
      if (!req.file) return reject(res, 400, { code: 'INVALID_UPLOAD', message: '请选择要上传的视频或文档。' });
      const { kind, name } = req.body || {};
      return reply(res, await businessFor(req.organization).upload(req.file.buffer, req.auth.openid, { kind, name }));
    });

  function sendMedia(res, next, asset) {
    applyAttachmentHeaders(res, asset);
    return res.sendFile(asset.absolutePath, { cacheControl: false, acceptRanges: asset.kind === 'video', lastModified: false }, (error) => {
      if (error) next(error);
    });
  }

  app.get('/api/v1/media/shared/:token/:id', async (req, res, next) => {
    const context = await sharedRecordContext(req.params.token);
    if (context.error) return reject(res, 404, context.error);
    const result = await businessFor(context.organization, res).openSharedMedia(context.reference, req.params.id);
    if (!result.ok) return reply(res, result);
    res.locals.auditOrganizationId = context.organization.id;
    if (req.query.poster === '1') return sendHomeworkPoster(res, result.data);
    return sendMedia(res, next, result.data);
  });

  app.get('/api/v1/media/:ticket', async (req, res, next) => {
    const ticket = mediaStorage.parseTicket(req.params.ticket);
    if (!ticket) return reject(res, 404, { code: 'NOT_FOUND', message: '媒体链接已失效。' });
    let asset;
    if (ticket.organizationId === publicToolAudience) {
      asset = await toolAccess.readPublicIcon(ticket);
    } else {
      const organization = await store.findOrganization(ticket.organizationId);
      if (!organization) return reject(res, 404, { code: 'NOT_FOUND', message: '媒体链接已失效。' });
      const result = await businessFor(organization, res).openMedia(ticket.id, ticket.openid);
      if (!result.ok) return reject(res, 404, { code: 'NOT_FOUND', message: '媒体链接已失效。' });
      res.locals.auditOrganizationId = organization.id;
      asset = result.data;
    }
    if (req.query.poster === '1') return sendHomeworkPoster(res, asset);
    return sendMedia(res, next, asset);
  });

  if (adminRouter) {
    app.use('/admin-api', adminRouter);
    if (adminWebDirectory) app.use('/admin', express.static(adminWebDirectory));
  }
  app.use((_req, res) => reject(res, 404, { code: 'NOT_FOUND', message: '没有找到该接口。' }));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof BusinessError) return reply(res, { ok: false, error: { code: error.code, message: error.message } });
    if (error.code === 'LIMIT_FILE_SIZE') return reject(res, 413, { code: 'IMAGE_TOO_LARGE', message: '单张图片请控制在 8 MB 以内。' });
    if (error instanceof multer.MulterError) return reject(res, 400, { code: 'INVALID_UPLOAD', message: '图片上传格式有误。' });
    if (error.status === 413) return reject(res, 413, { code: 'INPUT_TOO_LARGE', message: '请求内容过大。' });
    if (error.status === 400) return reject(res, 400, invalidInput);
    if (error.status === 404) return reject(res, 404, { code: 'NOT_FOUND', message: '没有找到该内容。' });
    onError(error);
    return reject(res, 500, { code: 'INTERNAL', message: '服务暂时不可用，请稍后重试。' });
  });

  return app;
}

module.exports = { createHttpApp };
