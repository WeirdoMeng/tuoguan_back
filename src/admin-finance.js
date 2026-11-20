'use strict';

const { createHash } = require('node:crypto');
const { collections, getDocument, newId, recordId, setDocument, updateDocument } = require('./business-database');
const { pageItems } = require('./pagination');
const { day, documentId, fail, requestId, text } = require('./validation');

const dateInShanghai = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const paymentMethods = new Set(['wechat', 'alipay', 'bank', 'cash', 'other']);
const billStatuses = new Set(['unpaid', 'partial', 'paid']);
const paymentTypes = new Set(['payment', 'refund']);
const maxFinancePhotos = 5;
const maxFinancePhotoBytes = 2 * 1024 * 1024;

function form(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT', '请填写财务记录');
  return value;
}

function money(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) fail('INVALID_INPUT', label + '须以整数分填写');
  return value;
}

function sum(left, right) {
  const value = left + right;
  if (!Number.isSafeInteger(value)) fail('INVALID_INPUT', '该阶段累计金额超出可记录范围');
  return value;
}

function searchTerm(input) {
  return text(input.search, '搜索关键词', 100).toLowerCase();
}

function matches(needle, ...values) {
  return !needle || values.some((value) => String(value ?? '').toLowerCase().includes(needle));
}

function stageFields(input, previous = {}) {
  const values = { ...previous, ...form(input) };
  const name = text(values.name, '收费阶段名称', 80, true);
  const optionalDay = (value) => value == null || value === '' ? '' : day(value);
  const startDate = optionalDay(values.startDate);
  const endDate = optionalDay(values.endDate);
  if (startDate && endDate && startDate > endDate) fail('INVALID_INPUT', '收费阶段结束日期不得早于开始日期');
  const referenceAmount = values.referenceAmount == null ? null : money(values.referenceAmount, '参考金额');
  return { name, startDate, endDate, referenceAmount };
}

function stageView(record) {
  const { _id: id, name, startDate, endDate, referenceAmount } = record;
  return { id, name, startDate, endDate, referenceAmount, archived: false };
}

function compareStageDates(left, right) {
  const start = (stage) => stage.startDate || dateInShanghai.format(stage.createdAt);
  return start(left).localeCompare(start(right)) || left.createdAt - right.createdAt || left._id.localeCompare(right._id);
}

function studentView(record) {
  return { id: record._id, name: String(record.name ?? ''), school: record.school || '', grade: record.grade || '' };
}

function readyStudent(record) {
  return record?.active === true && record.archivedAt == null;
}

function isRemoved(record) {
  return record.removedAt != null;
}

function currentBills(records) {
  return records.filter((bill) => !isRemoved(bill));
}

function billView(record) {
  const { _id: id, stageId, stageName, studentId, studentName, school, grade, due, paid, refunded, createdAt } = record;
  const net = paid - refunded;
  const balance = due - net;
  const status = balance === 0 ? 'paid' : net > 0 ? 'partial' : 'unpaid';
  return {
    id, stageId, stageName, studentId, studentName, school, grade, due, paid, refunded, net, balance,
    status, createdAt, removed: isRemoved(record), archived: false,
  };
}

function totalsFor(bills) {
  let count = 0;
  let due = 0;
  let paid = 0;
  let refunded = 0;
  for (const bill of bills) {
    if (!isRemoved(bill)) {
      count++;
      due = sum(due, bill.due);
    }
    paid = sum(paid, bill.paid);
    refunded = sum(refunded, bill.refunded);
  }
  const net = paid - refunded;
  return { count, due, paid, refunded, net, balance: due - net };
}

function filterBills(bills, input) {
  const keyword = searchTerm(input);
  const status = text(input.status, '缴费状态', 20);
  if (status && !billStatuses.has(status)) fail('INVALID_INPUT', '请选择有效的缴费状态');
  return bills.filter((bill) => (!status || bill.status === status)
    && matches(keyword, bill.studentName, bill.school, bill.grade));
}

function adminPhotoUrl(organizationId, eventId, photoId) {
  return '/admin-api/organizations/' + encodeURIComponent(organizationId) + '/finance/events/' + eventId + '/photos/' + photoId;
}

function eventView(record, organizationId, photoUrl) {
  const { _id: id, type, amount, date, createdAt, method = '', note = '', username, targetId,
    targetType, reversedBy, fullPayment = false, discount = 0, beforeDue, afterDue } = record;
  return {
    id, type, amount, date, createdAt, method, note, username, targetId, targetType, reversedBy,
    reversed: Boolean(reversedBy), fullPayment, discount,
    beforeDue, afterDue, previousDue: beforeDue, newDue: afterDue,
    photos: (record.photos || []).map((photo) => ({ id: photo.id, url: photoUrl(organizationId, id, photo.id) })),
  };
}

function validateProofBuffers(photos) {
  if (!Array.isArray(photos) || photos.length > maxFinancePhotos
      || photos.some((photo) => !Buffer.isBuffer(photo) || !photo.length || photo.length > maxFinancePhotoBytes)) {
    fail('INVALID_UPLOAD', `最多上传 ${maxFinancePhotos} 张凭证图片，单张不超过 2 MB`);
  }
}

function eventFields(input, photos, stagedSignature) {
  const { type, method, amount, targetId, date, note, fullPayment, expectedBalance, requestId: request } = form(input);
  if (!paymentTypes.has(type) && type !== 'reversal') fail('INVALID_INPUT', '请选择有效的收款记录类型');
  const key = requestId(request);
  if (!key) fail('INVALID_INPUT', '请提供收款操作的请求标识');
  validateProofBuffers(photos);
  const reversal = type === 'reversal';
  const fields = { type, note: text(note, reversal ? '冲正原因' : '备注', 500, reversal) };
  if (reversal) {
    fields.targetId = documentId(targetId);
    fields.date = date === undefined || date === '' ? null : day(date);
    if (amount !== undefined) fields.amount = money(amount, '冲正金额', 1);
  } else {
    fields.amount = money(amount, type === 'payment' ? '收款金额' : '退款金额', 1);
    fields.date = day(date);
    if (!paymentMethods.has(method)) fail('INVALID_INPUT', '请选择有效的收款方式');
    fields.method = method;
  }
  if (fullPayment !== undefined || expectedBalance !== undefined) {
    if (type !== 'payment') fail('INVALID_INPUT', '仅收款时可以设置全部收款');
    if (fullPayment !== undefined) {
      if (typeof fullPayment !== 'boolean') fail('INVALID_INPUT', '全部收款状态无效');
      fields.fullPayment = fullPayment;
    }
    if (expectedBalance !== undefined || fullPayment === true) {
      fields.expectedBalance = money(expectedBalance, '登记时的待收余额');
    }
  }
  const proofSignature = stagedSignature ?? photos.map((photo) => createHash('sha256').update(photo).digest('hex'));
  const fingerprint = createHash('sha256').update(JSON.stringify([fields, proofSignature])).digest('hex');
  return { fields, key, fingerprint };
}

function createAdminFinance({ store, mediaStorage, now = Date.now, authorize, photoUrl = adminPhotoUrl }) {
  function inOrganization(organizationId, operation) {
    if (typeof organizationId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(organizationId)) {
      fail('INVALID_INPUT', '请选择有效的机构');
    }
    return store.scope(organizationId).runTransaction(async (tx) => {
      if (authorize) await authorize(tx);
      return operation(tx);
    }, { activeOrganization: true });
  }

  async function requireStage(tx, id) {
    const stage = await getDocument(tx, collections.financeStages, documentId(id));
    if (!stage) fail('NOT_FOUND', '收费阶段不存在');
    return stage;
  }

  async function requireBill(tx, id) {
    const bill = await getDocument(tx, collections.financeBills, documentId(id));
    if (!bill) fail('NOT_FOUND', '学生账单不存在');
    await requireStage(tx, bill.stageId);
    return bill;
  }

  function assertBillWritable(bill) {
    if (isRemoved(bill)) fail('CONFLICT', '账单已移除。重新建账后可以继续登记收款或退款');
  }

  async function stageBills(tx, stageId) {
    const result = await tx.collection(collections.financeBills).where({ stageId })
      .orderBy('createdAt', 'desc').orderBy('_id', 'desc').get();
    return result.data;
  }

  async function assertTotalsAfterUpdate(tx, nextBill) {
    const bills = await stageBills(tx, nextBill.stageId);
    totalsFor(bills.map((item) => item._id === nextBill._id ? nextBill : item));
  }

  async function snapshot(tx, stageId, input) {
    const stage = await requireStage(tx, stageId);
    const records = await stageBills(tx, stage._id);
    const rows = currentBills(records).map(billView);
    return { stage: stageView(stage), items: filterBills(rows, input), totals: totalsFor(records) };
  }

  async function overviewSnapshot(tx, input, includeBills = false) {
    const { stageIds } = form(input);
    if (!Array.isArray(stageIds)) fail('INVALID_INPUT', '请选择有效的收费阶段');
    const stages = [];
    for (const id of new Set(stageIds.map(documentId))) stages.push(await requireStage(tx, id));
    stages.sort(compareStageDates);
    const reports = [];
    for (const stage of stages) {
      const { _id: id, name, startDate, endDate, createdAt } = stage;
      reports.push({ stage: { id, name, startDate, endDate, createdAt }, bills: await stageBills(tx, id) });
    }
    const items = reports.map(({ stage, bills }) => {
      const item = { stage, totals: totalsFor(bills) };
      if (!includeBills) return item;
      const ledger = currentBills(bills);
      return { ...item, bills: ledger.map(billView), ledgerTotals: totalsFor(ledger) };
    });
    return { totals: totalsFor(reports.flatMap(({ bills }) => bills)), items };
  }

  return {
    listStages: (organizationId, input = {}) => inOrganization(organizationId, async (tx) => {
      const keyword = searchTerm(input);
      const { data } = await tx.collection(collections.financeStages).get();
      const stages = data.filter((stage) => matches(keyword, stage.name)).sort((left, right) =>
        right.createdAt - left.createdAt || right._id.localeCompare(left._id));
      return pageItems(stages.map(stageView), input);
    }),

    overview: (organizationId, input) => inOrganization(organizationId, (tx) => overviewSnapshot(tx, input)),

    exportOverview: (organizationId, input) => inOrganization(organizationId, (tx) =>
      overviewSnapshot(tx, input, true)),

    createStage: (organizationId, input, username) => inOrganization(organizationId, async (tx) => {
      const fields = stageFields(input);
      const stage = { _id: newId(), ...fields, createdAt: now(), createdBy: username };
      await setDocument(tx, collections.financeStages, stage._id, stage);
      return { stage: stageView(stage) };
    }),

    updateStage: (organizationId, stageId, input, username) => inOrganization(organizationId, async (tx) => {
      const previous = await requireStage(tx, stageId);
      const fields = stageFields(input, previous);
      const changed = Object.keys(fields).filter((key) => fields[key] !== previous[key]);
      if (!changed.length) return { stage: stageView(previous) };
      const patch = { ...fields, updatedAt: now(), updatedBy: username };
      await updateDocument(tx, collections.financeStages, stageId, patch);
      return { stage: stageView({ ...previous, ...patch }) };
    }),

    listStudents: (organizationId, input = {}) => inOrganization(organizationId, async (tx) => {
      const keyword = searchTerm(input);
      let excluded = new Set();
      if (input.stageId !== undefined && input.stageId !== '') {
        const stage = await requireStage(tx, input.stageId);
        excluded = new Set(currentBills(await stageBills(tx, stage._id)).map((bill) => bill.studentId));
      }
      const { data } = await tx.collection(collections.students).where({ active: true }).get();
      const students = data.filter((record) => readyStudent(record) && !excluded.has(record._id)
        && matches(keyword, record.name, record.school, record.grade)).map(studentView);
      students.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN') || left.id.localeCompare(right.id));
      return pageItems(students, input);
    }),

    listBills: (organizationId, stageId, input = {}) => inOrganization(organizationId, async (tx) => {
      const { stage, items, totals } = await snapshot(tx, stageId, input);
      return { stage, totals, ...pageItems(items, input) };
    }),

    exportBills: (organizationId, stageId, input = {}) => inOrganization(organizationId, async (tx) => {
      const { stage, items } = await snapshot(tx, stageId, input);
      return { stage, items };
    }),

    exportBillsData: (organizationId, stageId, input = {}) => inOrganization(organizationId, async (tx) => {
      const { stage, items } = await snapshot(tx, stageId, input);
      return { stage, items, totals: totalsFor(items) };
    }),

    createBills: (organizationId, stageId, input, username) => inOrganization(organizationId, async (tx) => {
      const stage = await requireStage(tx, stageId);
      const { items } = form(input);
      if (!Array.isArray(items) || !items.length) fail('INVALID_INPUT', '请选择要建账的学生');
      const existing = await stageBills(tx, stage._id);
      const billsByStudent = new Map(existing.map((bill) => [bill.studentId, bill]));
      const createdAt = now();
      const selected = new Map();
      for (const item of items) {
        const { studentId, due } = form(item);
        documentId(studentId);
        if (selected.has(studentId)) fail('INVALID_INPUT', '同一学生只能选择一次');
        const previous = billsByStudent.get(studentId);
        if (previous && !isRemoved(previous)) fail('CONFLICT', '选中的学生已在本阶段建账，请刷新后重试');
        const student = await getDocument(tx, collections.students, studentId);
        if (!readyStudent(student)) fail('NOT_FOUND', '所选学生不存在或已停用，请刷新后重试');
        const amount = money(due, '应收金额');
        const bill = previous ? { ...previous, due: amount, removedAt: null, removedBy: null } : {
          _id: recordId('finance-bill', stage._id, studentId), stageId: stage._id, stageName: stage.name, studentId,
          studentName: student.name, school: student.school || '', grade: student.grade || '',
          due: amount, paid: 0, refunded: 0, createdAt,
        };
        selected.set(studentId, { bill, restoring: Boolean(previous) });
        billsByStudent.set(studentId, bill);
      }
      totalsFor([...billsByStudent.values()]);
      for (const { bill, restoring } of selected.values()) {
        await setDocument(tx, collections.financeBills, bill._id, bill);
        await setDocument(tx, collections.financeEvents, newId(), {
          billId: bill._id, type: restoring ? 'restored' : 'created', amount: bill.due,
          ...(restoring ? { beforeDue: 0, afterDue: bill.due } : {}),
          date: dateInShanghai.format(createdAt), createdAt, username,
        });
      }
      return { created: selected.size };
    }),

    removeBill: (organizationId, billId, username) => inOrganization(organizationId, async (tx) => {
      const bill = await requireBill(tx, billId);
      if (isRemoved(bill)) return { bill: billView(bill) };
      if (bill.paid !== bill.refunded) fail('CONFLICT', '这笔账单仍有净实收，请先退款或冲正，再移除学生');
      const time = now();
      const patch = { removedAt: time, removedBy: username };
      await updateDocument(tx, collections.financeBills, billId, patch);
      await setDocument(tx, collections.financeEvents, newId(), {
        billId, type: 'removed', amount: bill.due ? -bill.due : 0, beforeDue: bill.due, afterDue: 0,
        date: dateInShanghai.format(time), createdAt: time, username,
      });
      return { bill: billView({ ...bill, ...patch }) };
    }),

    updateBill: (organizationId, billId, input, username) => inOrganization(organizationId, async (tx) => {
      const bill = await requireBill(tx, billId);
      assertBillWritable(bill);
      const { due: value, note: rawNote } = form(input);
      const due = money(value, '应收金额');
      if (due < bill.paid - bill.refunded) fail('CONFLICT', '应收金额不得低于当前净实收');
      if (due === bill.due) return { bill: billView(bill) };
      const note = text(rawNote, '应收调整原因', 500, true);
      const time = now();
      const next = { ...bill, due };
      await assertTotalsAfterUpdate(tx, next);
      await updateDocument(tx, collections.financeBills, billId, { due });
      await setDocument(tx, collections.financeEvents, newId(), {
        billId, type: 'adjustment', amount: due - bill.due, beforeDue: bill.due, afterDue: due,
        date: dateInShanghai.format(time), createdAt: time, note, username,
      });
      return { bill: billView(next) };
    }),

    listHistory: (organizationId, studentId, input = {}) => inOrganization(organizationId, async (tx) => {
      const student = await getDocument(tx, collections.students, documentId(studentId));
      if (!student) fail('NOT_FOUND', '学生不存在');
      const { data } = await tx.collection(collections.financeBills).where({ studentId })
        .orderBy('createdAt', 'desc').orderBy('_id', 'desc').get();
      return { student: studentView(student), ...pageItems(data.map(billView), input) };
    }),

    checkProofBill: (organizationId, billId) => inOrganization(organizationId, async (tx) => {
      assertBillWritable(await requireBill(tx, billId));
    }),

    listEvents: (organizationId, billId, input = {}) => inOrganization(organizationId, async (tx) => {
      const bill = await requireBill(tx, billId);
      const { data } = await tx.collection(collections.financeEvents).where({ billId })
        .orderBy('createdAt', 'desc').orderBy('_id', 'desc').get();
      const page = pageItems(data, input);
      return { bill: billView(bill), ...page, items: page.items.map((event) => eventView(event, organizationId, photoUrl)) };
    }),

    async recordEvent(organizationId, billId, input, photoBuffers = [], username, stagedProofs) {
      const { fields, key, fingerprint } = eventFields(input, photoBuffers, stagedProofs?.signature);
      const saved = [];
      try {
        return await inOrganization(organizationId, async (tx) => {
          const bill = await requireBill(tx, billId);
          const eventId = recordId('finance-event', billId, key);
          const existing = await getDocument(tx, collections.financeEvents, eventId);
          if (existing) {
            if (existing.fingerprint !== fingerprint) fail('CONFLICT', '该请求已用于其他收款内容，请刷新后重新提交');
            return { event: eventView(existing, organizationId, photoUrl), bill: billView(bill) };
          }
          assertBillWritable(bill);
          const time = now();
          const event = { _id: eventId, billId, ...fields, fingerprint, username, createdAt: time, photos: [] };
          let due = bill.due;
          let paid = bill.paid;
          let refunded = bill.refunded;
          if (event.type === 'payment') {
            if (event.fullPayment) {
              const balance = bill.due - (bill.paid - bill.refunded);
              if (event.expectedBalance !== balance) fail('CONFLICT', '待收余额已变化，请刷新账单后重新登记');
              if (event.amount > balance) fail('CONFLICT', '收款金额不得超过当前待收余额');
              const discount = balance - event.amount;
              due -= discount;
              Object.assign(event, { discount, beforeDue: bill.due, afterDue: due });
            }
            paid = sum(paid, event.amount);
          } else if (event.type === 'refund') {
            refunded = sum(refunded, event.amount);
          } else {
            const target = await getDocument(tx, collections.financeEvents, event.targetId);
            if (target?.billId !== billId || !paymentTypes.has(target.type)) fail('NOT_FOUND', '可冲正的原记录不存在');
            if (target.reversedBy) fail('CONFLICT', '该笔记录已冲正');
            if (event.amount !== undefined && event.amount !== target.amount) fail('INVALID_INPUT', '冲正金额应与原记录一致');
            Object.assign(event, {
              targetType: target.type, amount: target.amount, method: target.method, date: event.date || dateInShanghai.format(time),
            });
            if (target.type === 'payment') {
              paid -= target.amount;
              const discount = target.discount ?? 0;
              if (target.fullPayment || discount > 0) {
                due = sum(due, discount);
                Object.assign(event, { discount, beforeDue: bill.due, afterDue: due });
              }
            } else {
              refunded -= target.amount;
            }
            await updateDocument(tx, collections.financeEvents, target._id, { reversedBy: eventId });
          }
          const net = paid - refunded;
          if (net < 0) fail('CONFLICT', '本次记录会使净实收小于零');
          if (net > due) fail('CONFLICT', '本次记录会使净实收超过应收金额');
          const next = { ...bill, due, paid, refunded };
          await assertTotalsAfterUpdate(tx, next);

          const buffers = stagedProofs ? stagedProofs.take() : photoBuffers;
          validateProofBuffers(buffers);
          for (const buffer of buffers) {
            if (!mediaStorage) fail('INVALID_UPLOAD', '财务凭证存储未配置');
            const reference = { organizationId, id: newId() };
            const { mime } = await mediaStorage.write({ ...reference, buffer });
            saved.push(reference);
            event.photos.push({ id: reference.id, mime });
          }
          await updateDocument(tx, collections.financeBills, billId, { due, paid, refunded });
          await setDocument(tx, collections.financeEvents, eventId, event);
          return { event: eventView(event, organizationId, photoUrl), bill: billView(next) };
        });
      } catch (error) {
        await Promise.allSettled(saved.map((reference) => mediaStorage.remove(reference)));
        throw error;
      }
    },

    openPhoto: (organizationId, eventId, photoId) => inOrganization(organizationId, async (tx) => {
      const id = documentId(photoId);
      const event = await getDocument(tx, collections.financeEvents, documentId(eventId));
      const photo = event?.photos?.find((item) => item.id === id);
      if (!photo?.mime || !mediaStorage) fail('NOT_FOUND', '收款凭证不存在');
      await requireBill(tx, event.billId);
      return { absolutePath: await mediaStorage.resolve({ organizationId, id }), mime: photo.mime };
    }),
  };
}

module.exports = { createAdminFinance, maxFinancePhotos, maxFinancePhotoBytes };
