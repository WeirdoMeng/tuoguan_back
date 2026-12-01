'use strict';

const express = require('express');
const multer = require('multer');
const { createAdminFinance, maxFinancePhotos, maxFinancePhotoBytes } = require('./admin-finance');
const { sendOverviewWorkbook, sendStageWorkbook } = require('./finance-workbook-http');
const { fail } = require('./validation');

const statusLabels = { unpaid: '待缴费', partial: '部分缴费', paid: '已结清' };
const eventFieldLimit = 8;

function csvText(value) {
  const text = String(value ?? '');
  const safe = /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(text) ? "'" + text : text;
  return '"' + safe.replace(/"/g, '""') + '"';
}

function yuan(cents) {
  return Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
}

function financeCsv(stage, bills) {
  const rows = [['阶段', '学生', '学校', '年级', '应收（元）', '已收（元）', '退款（元）', '净实收（元）', '未收（元）', '缴费状态']];
  for (const bill of bills) {
    rows.push([stage.name, bill.studentName, bill.school, bill.grade,
      yuan(bill.due), yuan(bill.paid), yuan(bill.refunded), yuan(bill.net), yuan(bill.balance), statusLabels[bill.status]]);
  }
  return '\ufeff' + rows.map(row => row.map(csvText).join(',')).join('\r\n');
}

function createFinanceRouter(options) {
  const router = express.Router({ mergeParams: true });
  const finance = createAdminFinance(options);
  const json = express.json({ limit: '16kb' });
  const uploadProofs = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFinancePhotoBytes + 1,
      files: maxFinancePhotos,
      fields: eventFieldLimit,
      fieldSize: 4096,
      parts: eventFieldLimit + maxFinancePhotos + 1,
    },
  }).array('photo', maxFinancePhotos);
  const reply = (res, data) => res.json({ ok: true, data });

  router.post('/overview', json, async (req, res) =>
    reply(res, await finance.overview(req.params.id, req.body)));
  router.post('/overview/export', json, async (req, res) =>
    reply(res, await finance.exportOverview(req.params.id, req.body)));
  router.post('/overview/workbook', json, async (req, res) => {
    const organization = await options.store.findOrganization(req.params.id);
    if (!organization) fail('NOT_FOUND', '机构不存在');
    const data = await finance.exportOverview(req.params.id, req.body);
    return sendOverviewWorkbook(res, organization.name, data);
  });
  router.get('/stages', async (req, res) => reply(res, await finance.listStages(req.params.id, req.query)));
  router.post('/stages', json, async (req, res) =>
    reply(res, await finance.createStage(req.params.id, req.body, req.admin.username)));
  router.patch('/stages/:stage', json, async (req, res) =>
    reply(res, await finance.updateStage(req.params.id, req.params.stage, req.body, req.admin.username)));
  router.get('/students', async (req, res) => reply(res, await finance.listStudents(req.params.id, req.query)));
  router.get('/students/:student/history', async (req, res) => {
    const result = await finance.listHistory(req.params.id, req.params.student, req.query);
    res.locals.auditStudentId = req.params.student;
    return reply(res, result);
  });
  router.get('/stages/:stage/bills', async (req, res) =>
    reply(res, await finance.listBills(req.params.id, req.params.stage, req.query)));
  router.post('/stages/:stage/bills', json, async (req, res) =>
    reply(res, await finance.createBills(req.params.id, req.params.stage, req.body, req.admin.username)));
  router.get('/stages/:stage/export', async (req, res) => {
    const { stage, items } = await finance.exportBills(req.params.id, req.params.stage, req.query);
    return res.attachment('收费台账.csv').type('text/csv').send(financeCsv(stage, items));
  });
  router.get('/stages/:stage/export-data', async (req, res) =>
    reply(res, await finance.exportBillsData(req.params.id, req.params.stage, req.query)));
  router.get('/stages/:stage/workbook', async (req, res) => {
    const organization = await options.store.findOrganization(req.params.id);
    if (!organization) fail('NOT_FOUND', '机构不存在');
    const data = await finance.exportBillsData(req.params.id, req.params.stage, req.query);
    return sendStageWorkbook(res, organization.name, data);
  });
  router.patch('/bills/:bill', json, async (req, res) =>
    reply(res, await finance.updateBill(req.params.id, req.params.bill, req.body, req.admin.username)));
  router.delete('/bills/:bill', async (req, res) =>
    reply(res, await finance.removeBill(req.params.id, req.params.bill, req.admin.username)));
  router.get('/bills/:bill/events', async (req, res) =>
    reply(res, await finance.listEvents(req.params.id, req.params.bill, req.query)));

  router.post('/bills/:bill/events', (req, res, next) => {
    if (!req.is('multipart/form-data')) return fail('INVALID_INPUT', '请通过财务表单登记收退款');
    return uploadProofs(req, res, error => {
      if (error?.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ ok: false, error: { code: 'IMAGE_TOO_LARGE', message: '单张付款凭证请控制在 2 MB 以内。' } });
      }
      if (error?.code === 'LIMIT_FILE_COUNT' || error?.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ ok: false, error: { code: 'INVALID_UPLOAD', message: `每笔最多上传 ${maxFinancePhotos} 张付款凭证。` } });
      }
      return next(error);
    });
  }, async (req, res) => {
    const input = { ...req.body };
    for (const field of ['amount', 'expectedBalance']) {
      if (typeof input[field] === 'string' && /^\d+$/.test(input[field])) input[field] = Number(input[field]);
    }
    if (Object.hasOwn(input, 'fullPayment')) {
      if (!['true', 'false'].includes(input.fullPayment)) fail('INVALID_INPUT', '全部收款状态无效');
      input.fullPayment = input.fullPayment === 'true';
    }
    const data = await finance.recordEvent(req.params.id, req.params.bill, input, req.files.map(file => file.buffer), req.admin.username);
    return reply(res, data);
  });

  router.get('/events/:event/photos/:photo', async (req, res, next) => {
    const { absolutePath, mime } = await finance.openPhoto(req.params.id, req.params.event, req.params.photo);
    res.type(mime).set('Referrer-Policy', 'no-referrer');
    return res.sendFile(absolutePath, { cacheControl: false, acceptRanges: false, lastModified: false }, error => {
      if (error) next(error);
    });
  });

  router.use(() => fail('NOT_FOUND', '财务接口不存在。'));
  return router;
}

module.exports = { createFinanceRouter };
