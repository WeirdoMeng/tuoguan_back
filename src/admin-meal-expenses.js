'use strict';

const { createHash } = require('node:crypto');
const express = require('express');
const multer = require('multer');
const { collections, collectRecords, getDocument, newId, recordId, setDocument, updateDocument } = require('./business-database');
const { canManageMealExpenses } = require('./enrollment');
const { imageMime } = require('./media');
const { pageItems } = require('./pagination');
const { day, documentId, fail, requestId, text } = require('./validation');

const categories = ['ingredients', 'catering', 'supplies', 'other'];
const maxPhotos = 5;
const maxPhotoBytes = 2 * 1024 * 1024;
const draftLifetime = 24 * 60 * 60 * 1000;
const shanghaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });

function recordForm(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT', '请填写支出记录。');
  return input;
}

function categoryValue(value, required) {
  const category = text(value, '费用类别', 30, required);
  if (category && !categories.includes(category)) fail('INVALID_INPUT', '请选择有效的费用类别。');
  return category;
}

function receiptIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxPhotos) fail('INVALID_UPLOAD', '每笔支出最多添加 5 张凭证。');
  const ids = value.map(documentId);
  if (new Set(ids).size !== ids.length) fail('INVALID_UPLOAD', '凭证图片重复。');
  return ids;
}

function expenseFields(input, previous = {}) {
  const { date, category, amount, merchant, handler, note, assetIds } = { ...previous, ...recordForm(input) };
  if (!Number.isSafeInteger(amount) || amount <= 0) fail('INVALID_INPUT', '支出金额须以大于零的整数分填写。');
  return {
    date: day(date),
    category: categoryValue(category, true),
    amount,
    merchant: text(merchant, '收款方', 80),
    handler: text(handler, '经手人', 40),
    note: text(note, '备注', 500),
    assetIds: receiptIds(assetIds),
  };
}

function revisionValue(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_INPUT', '请重新打开支出记录。');
  return value;
}

function expensePhotoUrl(organizationId, id) {
  return '/admin-api/organizations/' + encodeURIComponent(organizationId) + '/meals/expenses/photos/' + id;
}

function expenseView(record, organizationId, photoUrl) {
  const { _id: id, date, category, amount, merchant, handler, note, assetIds, revision, createdBy, createdAt, updatedBy, updatedAt } = record;
  return {
    id, date, category, amount, merchant, handler, note, revision, createdBy, createdAt, updatedBy, updatedAt,
    images: assetIds.map(photo => ({ id: photo, url: photoUrl(organizationId, photo) })),
  };
}

function fingerprint(fields, revision) {
  return createHash('sha256').update(JSON.stringify([fields, revision])).digest('hex');
}

function summaryFor(records) {
  const breakdown = new Map(categories.map(category => [category, { category, amount: 0, count: 0 }]));
  let total = 0;
  for (const record of records) {
    const item = breakdown.get(record.category);
    total += record.amount;
    if (!Number.isSafeInteger(total)) fail('INVALID_INPUT', '该月累计支出超出可记录范围。');
    item.amount += record.amount;
    item.count++;
  }
  return { total, count: records.length, categories: [...breakdown.values()] };
}

function createAdminMealExpenses({ store, mediaStorage, now = Date.now, miniProgram = false }) {
  const photoUrl = miniProgram ? (_organizationId, id) => '/api/v1/meal-expenses/photos/' + id : expensePhotoUrl;
  const view = (record, organizationId) => expenseView(record, organizationId, photoUrl);

  async function authorizeTeacher(db, openid) {
    const teacher = await getDocument(db, collections.accounts, openid);
    if (!canManageMealExpenses(teacher)) fail('MEAL_EXPENSES_FORBIDDEN', '你没有本机构的餐食费用管理权限。');
    return { key: 'teacher:' + recordId(openid), name: teacher.name || '教师' };
  }

  function inOrganization(organizationId, username, operation) {
    if (typeof organizationId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(organizationId)) {
      fail('INVALID_INPUT', '请选择有效的机构。');
    }
    return store.scope(organizationId).runTransaction(async tx => {
      const actor = miniProgram ? await authorizeTeacher(tx, username) : { key: username, name: username };
      return operation(tx, actor);
    }, { activeOrganization: true });
  }

  function monthlyRecords(tx, month, category = '') {
    const { and, gte, lte } = tx.command;
    const filters = [{ archivedAt: null }, { date: gte(month + '-01') }, { date: lte(month + '-31') }];
    if (category) filters.push({ category });
    const query = tx.collection(collections.mealExpenses).where(and(filters))
      .orderBy('date', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc');
    return collectRecords(query);
  }

  function listFilters(input) {
    const month = text(input.month, '查询月份', 7) || shanghaiDate.format(now()).slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail('INVALID_DATE', '请选择有效月份。');
    const receiptStatus = text(input.receiptStatus, '凭证状态', 10);
    if (receiptStatus && receiptStatus !== 'with' && receiptStatus !== 'without') fail('INVALID_INPUT', '请选择有效的凭证状态。');
    return { month, receiptStatus, category: categoryValue(input.category), search: text(input.search, '搜索关键词', 100) };
  }

  async function filteredRecords(tx, { month, category, receiptStatus, search }) {
    const records = await monthlyRecords(tx, month, category);
    if (!search && !receiptStatus) return records;
    const keyword = search.toLowerCase();
    return records.filter(record =>
      (!receiptStatus || Boolean(record.assetIds?.length) === (receiptStatus === 'with')) &&
      (!keyword || [record.merchant, record.handler, record.note].some(value => value.toLowerCase().includes(keyword))));
  }

  async function requireExpense(tx, id) {
    const expense = await getDocument(tx, collections.mealExpenses, documentId(id));
    if (!expense || expense.archivedAt != null) fail('NOT_FOUND', '这笔支出不存在。');
    return expense;
  }

  function draftBelongsTo(receipt, username, time) {
    return receipt.expenseId == null && receipt.discardedAt == null && receipt.createdBy === username && receipt.expiresAt > time;
  }

  async function claimReceipts(tx, expenseId, ids, username, time) {
    for (const id of ids) {
      const receipt = await getDocument(tx, collections.mealExpenseReceipts, id);
      if (receipt?.expenseId === expenseId) continue;
      if (!receipt || !draftBelongsTo(receipt, username, time)) {
        fail('INVALID_UPLOAD', '凭证已失效或属于其他记录，请重新上传。');
      }
      await updateDocument(tx, collections.mealExpenseReceipts, id, { expenseId, expiresAt: null, claimedAt: time });
    }
  }

  async function pruneExpiredReceipts(tx, organizationId, time) {
    const { data } = await tx.collection(collections.mealExpenseReceipts)
      .where({ expenseId: null, discardedAt: null, expiresAt: tx.command.lte(time) }).limit(8).get();
    for (const receipt of data) {
      try {
        await mediaStorage.remove({ organizationId, id: receipt._id });
      } catch (error) {
        if (error.code !== 'ENOENT') continue;
      }
      await updateDocument(tx, collections.mealExpenseReceipts, receipt._id, { discardedAt: time });
    }
  }

  return {
    checkTeacherAccess: (organizationId, openid) => authorizeTeacher(store.scope(organizationId), openid),

    async list(organizationId, input = {}, username) {
      const filters = listFilters(input);
      return inOrganization(organizationId, username, async tx => {
        const matches = await filteredRecords(tx, filters);
        const page = pageItems(matches, input);
        return { ...page, items: page.items.map(record => view(record, organizationId)), summary: summaryFor(matches) };
      });
    },

    async exportRecords(organizationId, input, username) {
      const filters = listFilters(input);
      return inOrganization(organizationId, username, async tx => {
        const records = await filteredRecords(tx, filters);
        return { filters, records, summary: summaryFor(records) };
      });
    },

    get: (organizationId, id, username) => inOrganization(organizationId, username, async tx => ({
      expense: view(await requireExpense(tx, id), organizationId),
    })),

    async create(organizationId, input, username) {
      const fields = expenseFields(input);
      const key = requestId(input.requestId);
      const signature = key ? fingerprint(fields) : null;
      return inOrganization(organizationId, username, async (tx, actor) => {
        const id = key ? recordId('meal-expense', actor.key, key) : newId();
        const existing = key && await getDocument(tx, collections.mealExpenses, id);
        if (existing) {
          if (existing.archivedAt != null) fail('NOT_FOUND', '这笔支出已移除。');
          if (existing.creationFingerprint !== signature) fail('CONFLICT', '这次提交已用于其他支出，请重新提交。');
          return { expense: view(existing, organizationId) };
        }
        const time = now();
        await claimReceipts(tx, id, fields.assetIds, actor.key, time);
        const record = { ...fields, createdAt: time, createdBy: actor.name, revision: 1, creationFingerprint: signature };
        await setDocument(tx, collections.mealExpenses, id, record);
        summaryFor(await monthlyRecords(tx, fields.date.slice(0, 7)));
        return { expense: view({ _id: id, ...record }, organizationId) };
      });
    },

    async update(organizationId, id, input, username) {
      const payload = recordForm(input);
      const revision = revisionValue(payload.revision);
      const key = requestId(payload.requestId);
      return inOrganization(organizationId, username, async (tx, actor) => {
        const existing = await requireExpense(tx, id);
        const fields = expenseFields(payload, existing);
        const signature = key ? fingerprint(fields, revision) : null;
        if (key && (existing.updatedByKey ?? existing.updatedBy) === actor.key && existing.updateRequest === key) {
          if (existing.updateFingerprint !== signature) fail('CONFLICT', '这次提交已用于其他修改，请重新提交。');
          return { expense: view(existing, organizationId) };
        }
        if (existing.revision !== revision) fail('CONFLICT', '这笔支出已更新，请重新打开后编辑。');
        const time = now();
        await claimReceipts(tx, id, fields.assetIds, actor.key, time);
        const patch = { ...fields, revision: revision + 1, updatedBy: actor.name, updatedByKey: actor.key, updatedAt: time,
          updateRequest: key, updateFingerprint: signature };
        await updateDocument(tx, collections.mealExpenses, id, patch);
        summaryFor(await monthlyRecords(tx, fields.date.slice(0, 7)));
        return { expense: view({ ...existing, ...patch }, organizationId) };
      });
    },

    remove: (organizationId, id, username, revision) => inOrganization(organizationId, username, async (tx, actor) => {
      const existing = await getDocument(tx, collections.mealExpenses, documentId(id));
      if (!existing) fail('NOT_FOUND', '这笔支出不存在。');
      if (existing.archivedAt == null) {
        if (revision !== undefined && revisionValue(revision) !== existing.revision) {
          fail('CONFLICT', '这笔支出已更新，请核对后再移除。');
        }
        await updateDocument(tx, collections.mealExpenses, id, {
          archivedAt: now(), archivedBy: actor.name, revision: existing.revision + 1,
        });
      }
      return { id, removed: true };
    }),

    async uploadPhoto(organizationId, buffer, username) {
      if (!mediaStorage || !Buffer.isBuffer(buffer) || buffer.length > maxPhotoBytes || !imageMime(buffer)) {
        fail('INVALID_UPLOAD', '请选择有效图片，单张付款凭证不得超过 2 MB。');
      }
      const id = newId();
      const reference = { organizationId, id };
      let written = false;
      try {
        return await inOrganization(organizationId, username, async (tx, actor) => {
          const time = now();
          await pruneExpiredReceipts(tx, organizationId, time);
          const { mime } = await mediaStorage.write({ ...reference, buffer });
          written = true;
          await setDocument(tx, collections.mealExpenseReceipts, id, {
            mime, createdAt: time, createdBy: actor.key, expiresAt: time + draftLifetime,
          });
          return { id, url: photoUrl(organizationId, id) };
        });
      } catch (error) {
        if (written) await mediaStorage.remove(reference).catch(() => {});
        throw error;
      }
    },

    openPhoto: (organizationId, id, username) => inOrganization(organizationId, username, async (tx, actor) => {
      const receipt = await getDocument(tx, collections.mealExpenseReceipts, documentId(id));
      if (!receipt?.mime || !mediaStorage) fail('NOT_FOUND', '凭证图片不存在。');
      if (receipt.expenseId) {
        const expense = await requireExpense(tx, receipt.expenseId);
        if (!expense.assetIds.includes(id)) fail('NOT_FOUND', '凭证图片不存在。');
      } else if (!draftBelongsTo(receipt, actor.key, now())) fail('NOT_FOUND', '凭证图片不存在。');
      return { absolutePath: await mediaStorage.resolve({ organizationId, id }), mime: receipt.mime };
    }),
  };
}

function createMealExpenseRouter(options) {
  const router = express.Router({ mergeParams: true });
  const expenses = createAdminMealExpenses(options);
  const json = express.json({ limit: '16kb' });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxPhotoBytes + 1, files: 1, fields: 0, parts: 2 },
  }).single('file');
  const reply = (res, data) => res.json({ ok: true, data });
  const organizationId = options.miniProgram ? req => req.organization.id : req => req.params.id;
  const username = options.miniProgram ? req => req.auth.openid : req => req.admin.username;

  if (options.miniProgram) {
    router.use(async (req, _res, next) => {
      await expenses.checkTeacherAccess(organizationId(req), username(req));
      next();
    });
  }

  router.get('/', async (req, res) => reply(res, await expenses.list(organizationId(req), req.query, username(req))));
  router.get('/workbook', async (req, res) => {
    const id = organizationId(req);
    const report = await expenses.exportRecords(id, req.query, username(req));
    const organization = req.organization || await options.store.findOrganization(id);
    const { createMealExpenseWorkbook } = await import('./meal-expense-workbook.mjs');
    const bytes = await createMealExpenseWorkbook({ ...report, organizationName: organization?.name || id });
    return res.attachment(`餐食费用-${report.filters.month}.xlsx`)
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(bytes);
  });
  router.post('/', json, async (req, res) => reply(res, await expenses.create(organizationId(req), req.body, username(req))));
  router.post('/photos', (req, res, next) => {
    if (!req.is('multipart/form-data')) fail('INVALID_UPLOAD', '请选择要上传的凭证图片。');
    upload(req, res, error => {
      if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({
        ok: false, error: { code: 'IMAGE_TOO_LARGE', message: '单张付款凭证请控制在 2 MB 以内。' },
      });
      return next(error);
    });
  }, async (req, res) => reply(res, await expenses.uploadPhoto(organizationId(req), req.file?.buffer, username(req))));
  router.get('/photos/:photo', async (req, res, next) => {
    const { absolutePath, mime } = await expenses.openPhoto(organizationId(req), req.params.photo, username(req));
    res.type(mime).set('Referrer-Policy', 'no-referrer');
    return res.sendFile(absolutePath, { cacheControl: false, acceptRanges: false, lastModified: false }, error => {
      if (error) next(error);
    });
  });
  router.get('/:expense', async (req, res) => reply(res, await expenses.get(organizationId(req), req.params.expense, username(req))));
  router.patch('/:expense', json, async (req, res) =>
    reply(res, await expenses.update(organizationId(req), req.params.expense, req.body, username(req))));
  router.delete('/:expense', json, async (req, res) => {
    const query = req.query.revision;
    const revision = req.body?.revision ?? (typeof query === 'string' && /^\d+$/.test(query) ? Number(query) : query);
    return reply(res, await expenses.remove(organizationId(req), req.params.expense, username(req), revision));
  });
  router.use(() => fail('NOT_FOUND', '费用管理接口不存在。'));
  return router;
}

module.exports = { createAdminMealExpenses, createMealExpenseRouter };
