'use strict';

const express = require('express');
const multer = require('multer');
const { createAdminFinance, maxFinancePhotos, maxFinancePhotoBytes } = require('./admin-finance');
const { collections, getDocument, newId } = require('./business-database');
const { canManageFinance } = require('./enrollment');
const { sendOverviewWorkbook, sendStageWorkbook } = require('./finance-workbook-http');
const { imageMime } = require('./media');
const { documentId, fail } = require('./validation');

const proofLifetime = 15 * 60 * 1000;
const maxStagedProofBytes = 64 * 1024 * 1024;
const maxStagedProofs = 64;
const maxStagedProofsPerTeacher = maxFinancePhotos * 3;

function createProofBuffer(now) {
  const entries = new Map();
  let totalBytes = 0;

  function remove(entry) {
    entries.delete(entry.id);
    totalBytes -= entry.buffer.length;
  }

  return {
    add(scope, openid, buffer) {
      const time = now();
      let teacherCount = 0;
      for (const entry of entries.values()) {
        if (!entry.reserved && entry.expiresAt <= time) remove(entry);
        else if (entry.openid === openid) teacherCount += 1;
      }
      if (entries.size >= maxStagedProofs || totalBytes + buffer.length > maxStagedProofBytes
          || teacherCount >= maxStagedProofsPerTeacher) {
        fail('CONFLICT', '暂存的凭证数量过多，请稍后再上传。');
      }
      const id = newId();
      entries.set(id, { id, scope, openid, buffer, expiresAt: time + proofLifetime, reserved: false });
      totalBytes += buffer.length;
      return id;
    },
    reserve(scope, ids, acquired) {
      const time = now();
      const selected = ids.map((id) => entries.get(id));
      if (selected.some((entry) => !entry || entry.scope !== scope || entry.expiresAt <= time || entry.reserved)) {
        fail('INVALID_UPLOAD', '付款凭证已失效或不属于本次账单，请重新上传。');
      }
      for (const entry of selected) {
        entry.reserved = true;
        acquired.push(entry);
      }
      return selected.map((entry) => entry.buffer);
    },
    finish(acquired, committed) {
      for (const entry of acquired) {
        if (committed) remove(entry);
        else entry.reserved = false;
      }
    },
  };
}

function readProofIds(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > maxFinancePhotos || new Set(input).size !== input.length) {
    fail('INVALID_UPLOAD', '每笔最多上传 ' + maxFinancePhotos + ' 张付款凭证，不能重复提交。');
  }
  return input.map(documentId);
}

function proofScope(req) {
  return JSON.stringify([req.organization.id, req.auth.openid, req.params.bill]);
}

function createMiniFinanceRouter({ store, mediaStorage, now }) {
  const router = express.Router();
  const json = express.json({ limit: '16kb' });
  const staged = createProofBuffer(now);
  const uploadProof = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxFinancePhotoBytes + 1, files: 1, fields: 0, parts: 2 },
  }).single('file');
  const reply = (res, data) => res.json({ ok: true, data });

  router.use(async (req, _res, next) => {
    const { openid } = req.auth;
    const authorize = async (db) => {
      const account = await getDocument(db, collections.accounts, openid);
      if (!canManageFinance(account)) fail('FINANCE_FORBIDDEN', '你没有本机构的财务管理权限。');
      return account;
    };
    const teacher = await authorize(store.scope(req.organization.id));
    req.financeUsername = teacher.name || '教师';
    req.finance = createAdminFinance({
      store, mediaStorage, now, authorize,
      photoUrl: (_organizationId, eventId, photoId) => '/api/v1/finance/events/' + eventId + '/photos/' + photoId,
    });
    next();
  });

  router.get('/stages', async (req, res) =>
    reply(res, await req.finance.listStages(req.organization.id, req.query)));
  router.post('/stages', json, async (req, res) =>
    reply(res, await req.finance.createStage(req.organization.id, req.body, req.financeUsername)));
  router.patch('/stages/:stage', json, async (req, res) =>
    reply(res, await req.finance.updateStage(req.organization.id, req.params.stage, req.body, req.financeUsername)));
  router.get('/students', async (req, res) =>
    reply(res, await req.finance.listStudents(req.organization.id, req.query)));
  router.get('/students/:student/history', async (req, res) => {
    const result = await req.finance.listHistory(req.organization.id, req.params.student, req.query);
    res.locals.auditStudentId = req.params.student;
    return reply(res, result);
  });
  router.get('/stages/:stage/bills', async (req, res) =>
    reply(res, await req.finance.listBills(req.organization.id, req.params.stage, req.query)));
  router.post('/stages/:stage/bills', json, async (req, res) =>
    reply(res, await req.finance.createBills(req.organization.id, req.params.stage, req.body, req.financeUsername)));
  router.patch('/bills/:bill', json, async (req, res) =>
    reply(res, await req.finance.updateBill(req.organization.id, req.params.bill, req.body, req.financeUsername)));
  router.delete('/bills/:bill', async (req, res) =>
    reply(res, await req.finance.removeBill(req.organization.id, req.params.bill, req.financeUsername)));
  router.get('/bills/:bill/events', async (req, res) =>
    reply(res, await req.finance.listEvents(req.organization.id, req.params.bill, req.query)));

  router.post('/bills/:bill/proofs', async (req, _res, next) => {
    if (!req.is('multipart/form-data')) fail('INVALID_UPLOAD', '请选择要上传的凭证图片。');
    await req.finance.checkProofBill(req.organization.id, req.params.bill);
    next();
  }, (req, res, next) => uploadProof(req, res, (error) => {
    if (error?.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ ok: false, error: { code: 'IMAGE_TOO_LARGE', message: '单张付款凭证请控制在 2 MB 以内。' } });
    }
    return next(error);
  }), async (req, res) => {
    const buffer = req.file?.buffer;
    if (!buffer || !imageMime(buffer)) fail('INVALID_UPLOAD', '请选择可识别的凭证图片。');
    await req.finance.checkProofBill(req.organization.id, req.params.bill);
    return reply(res, { id: staged.add(proofScope(req), req.auth.openid, buffer) });
  });

  router.post('/bills/:bill/events', json, async (req, res) => {
    const proofIds = readProofIds(req.body?.proofIds);
    const acquired = [];
    const stagedProofs = proofIds.length ? {
      signature: { openid: req.auth.openid, proofIds },
      take: () => staged.reserve(proofScope(req), proofIds, acquired),
    } : undefined;
    let result;
    try {
      result = await req.finance.recordEvent(req.organization.id, req.params.bill, req.body, [], req.financeUsername, stagedProofs);
    } finally {
      staged.finish(acquired, Boolean(result));
    }
    return reply(res, result);
  });

  router.get('/events/:event/photos/:photo', async (req, res, next) => {
    const { absolutePath, mime } = await req.finance.openPhoto(req.organization.id, req.params.event, req.params.photo);
    res.type(mime);
    return res.sendFile(absolutePath, { cacheControl: false, acceptRanges: false, lastModified: false }, (error) => {
      if (error) next(error);
    });
  });

  router.post('/overview', json, async (req, res) =>
    reply(res, await req.finance.overview(req.organization.id, req.body)));
  router.post('/overview/workbook', json, async (req, res) => {
    const data = await req.finance.exportOverview(req.organization.id, req.body);
    return sendOverviewWorkbook(res, req.organization.name, data);
  });
  router.get('/stages/:stage/workbook', async (req, res) => {
    const data = await req.finance.exportBillsData(req.organization.id, req.params.stage, req.query);
    return sendStageWorkbook(res, req.organization.name, data);
  });

  router.use(() => fail('NOT_FOUND', '财务接口不存在。'));
  return router;
}

module.exports = { createMiniFinanceRouter };
