'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readdir, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const express = require('express');
const { createAdminFinance } = require('../src/admin-finance');
const { createFinanceRouter } = require('../src/admin-finance-http');
const { collections, getDocument, newId, recordId, setDocument, updateDocument } = require('../src/business-database');
const { createMediaStorage } = require('../src/media');
const { openStore } = require('../src/store');

const stageInput = {
  name: '秋季托管招生', startDate: '2026-09-01', endDate: '2027-01-31', referenceAmount: 150000,
};
const postedDate = '2026-11-20';
const operator = 'fixture-finance';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwAB/4JNP2UAAAAASUVORK5CYII=',
  'base64'
);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-finance-'));
  const store = openStore({ filename: join(directory, 'finance.sqlite') });
  t.after(async () => {
    try { await store.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  await store.createOrganization({ id: 'alpha', name: '甲机构' });
  await store.createOrganization({ id: 'beta', name: '乙机构' });
  const photoDirectory = join(directory, 'media');
  const mediaStorage = createMediaStorage({
    directory: photoDirectory, publicOrigin: 'http://127.0.0.1', secret: randomBytes(32),
  });
  let time = Date.parse('2026-11-20T00:00:00Z');
  const finance = createAdminFinance({ store, mediaStorage, now: () => ++time });

  async function student(organizationId, name, active = true) {
    const id = newId();
    await setDocument(store.scope(organizationId), collections.students, id, {
      name, active, age: 8, school: '第一小学', grade: '二年级', contact1: '010-5555-0100',
    });
    return id;
  }

  async function createStage(organizationId = 'alpha', fields = stageInput) {
    return (await finance.createStage(organizationId, fields, operator)).stage;
  }

  async function createBill(due = 150000) {
    const studentId = await student('alpha', '缴费学生');
    const stage = await createStage();
    await finance.createBills('alpha', stage.id, { items: [{ studentId, due }] }, operator);
    const { items: [bill] } = await finance.listBills('alpha', stage.id);
    return { billId: bill.id, stageId: stage.id };
  }

  async function files() {
    const folders = await readdir(photoDirectory);
    const filesByFolder = await Promise.all(folders.map((folder) => readdir(join(photoDirectory, folder))));
    return filesByFolder.flat();
  }

  return { store, finance, mediaStorage, student, createStage, createBill, files };
}

test('收费阶段批量建账按机构和学生去重，旧归档阶段继续编辑和建账', async (t) => {
  const { store, finance, student, createStage } = await fixture(t);
  const one = await student('alpha', '学生一');
  const two = await student('alpha', '学生二');
  const inactive = await student('alpha', '停用学生', false);
  const foreign = await student('beta', '另一机构学生');
  await assert.rejects(createStage('alpha', { ...stageInput, endDate: '2026-08-31' }), { code: 'INVALID_INPUT' });
  const unscheduled = await createStage('alpha', { name: '报名预备期', startDate: null });
  assert.equal(unscheduled.startDate, '');
  assert.equal(unscheduled.endDate, '');
  const stage = await createStage();
  assert.equal(stage.archived, false);

  await assert.rejects(finance.createBills('alpha', stage.id, {
    items: [{ studentId: one, due: 120000 }, { studentId: foreign, due: 30000 }],
  }, operator), { code: 'NOT_FOUND' });
  assert.equal((await finance.listBills('alpha', stage.id)).total, 0);
  await assert.rejects(finance.createBills('alpha', stage.id, {
    items: [{ studentId: inactive, due: 10000 }],
  }, operator), { code: 'NOT_FOUND' });
  assert.deepEqual((await finance.listStudents('alpha', { stageId: stage.id, search: '第一小学' })).items
    .map(({ id, contact1 }) => ({ id, contact1 })).sort((a, b) => a.id.localeCompare(b.id)),
    [one, two].sort().map((id) => ({ id, contact1: undefined })));

  const enrollment = { items: [{ studentId: one, due: 120000 }, { studentId: two, due: 150000 }] };
  assert.deepEqual(await finance.createBills('alpha', stage.id, enrollment, operator), { created: 2 });
  await assert.rejects(finance.createBills('alpha', stage.id, enrollment, operator), { code: 'CONFLICT' });
  assert.equal((await finance.listStudents('alpha', { stageId: stage.id })).total, 0);
  await assert.rejects(finance.listBills('beta', stage.id), { code: 'NOT_FOUND' });
  const filtered = await finance.listBills('alpha', stage.id, { search: '学生一', status: 'unpaid', pageSize: 1 });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].studentId, one);
  assert.deepEqual(filtered.totals, { count: 2, due: 270000, paid: 0, refunded: 0, net: 0, balance: 270000 });
  const exported = await finance.exportBills('alpha', stage.id, { status: 'unpaid', pageSize: 1 });
  assert.equal(exported.items.length, 2);
  const workbookData = await finance.exportBillsData('alpha', stage.id, {
    search: '学生一', status: 'unpaid', page: 8, pageSize: 1,
  });
  assert.deepEqual(workbookData.items, filtered.items);
  assert.deepEqual(workbookData.totals, { count: 1, due: 120000, paid: 0, refunded: 0, net: 0, balance: 120000 });
  assert.equal(Object.hasOwn(workbookData.items[0], 'contact1'), false);
  await assert.rejects(finance.exportBillsData('beta', stage.id), { code: 'NOT_FOUND' });
  const billId = filtered.items[0].id;
  await assert.rejects(finance.updateBill('alpha', billId, { due: 125000 }, operator), { code: 'INVALID_INPUT' });
  const { bill } = await finance.updateBill('alpha', billId, { due: 125000, note: '调整报名费用' }, operator);
  assert.equal(bill.due, 125000);
  const events = (await finance.listEvents('alpha', billId)).items;
  assert.deepEqual(events.map(({ type, amount }) => ({ type, amount })), [
    { type: 'adjustment', amount: 5000 }, { type: 'created', amount: 120000 },
  ]);
  assert.equal(events[0].beforeDue, 120000);
  assert.equal(events[0].afterDue, 125000);

  await updateDocument(store.scope('alpha'), collections.students, one, { active: false, archivedAt: 1 });
  await updateDocument(store.scope('alpha'), collections.financeStages, stage.id, { archived: true });
  const stages = (await finance.listStages('alpha')).items;
  assert.deepEqual(stages.map(({ id, archived }) => [id, archived]), [[stage.id, false], [unscheduled.id, false]]);
  const history = await finance.listHistory('alpha', one);
  assert.equal(history.items[0].archived, false);
  assert.equal(history.items[0].due, 125000);
  await finance.updateBill('alpha', billId, { due: 130000, note: '调整历史应收' }, operator);
  const changed = await finance.updateStage('alpha', stage.id, { name: '调整阶段', archived: true }, operator);
  assert.equal(changed.stage.name, '调整阶段');
  assert.equal(changed.stage.archived, false);
  const newcomer = await student('alpha', '阶段新增学生');
  assert.deepEqual(await finance.createBills('alpha', stage.id, { items: [{ studentId: newcomer, due: 10000 }] }, operator), { created: 1 });
});

test('财务流水校验净实收、重复提交和冲正，凭证隔离并在失败时清理', async (t) => {
  const { store, finance, student, createStage, files } = await fixture(t);
  const id = await student('alpha', '缴费学生');
  const stage = await createStage();
  await finance.createBills('alpha', stage.id, { items: [{ studentId: id, due: 150000 }] }, operator);
  const billId = (await finance.listBills('alpha', stage.id)).items[0].id;
  const transaction = (fields, photos = []) => finance.recordEvent('alpha', billId, {
    date: postedDate, note: fields.type === 'reversal' ? '更正填写错误' : '', ...fields, requestId: fields.requestId || newId(),
  }, photos, operator);
  const bank = { type: 'payment', amount: 100000, method: 'bank', requestId: 'bank-request' };
  await assert.rejects(transaction(bank, [png, Buffer.from('invalid photo')]), { code: 'INVALID_UPLOAD' });
  assert.equal((await files()).length, 0);
  assert.equal((await finance.listEvents('alpha', billId)).bill.net, 0);

  const [first, replay] = await Promise.all([transaction(bank, [png]), transaction(bank, [png])]);
  assert.equal(first.event.id, replay.event.id);
  assert.equal(first.bill.status, 'partial');
  assert.equal(first.event.photos.length, 1);
  assert.equal((await files()).length, 1);
  await assert.rejects(transaction({ ...bank, amount: 90000 }, [png]), { code: 'CONFLICT' });
  const [photo] = first.event.photos;
  assert.equal(photo.url, '/admin-api/organizations/alpha/finance/events/' + first.event.id + '/photos/' + photo.id);
  const opened = await finance.openPhoto('alpha', first.event.id, photo.id);
  assert.deepEqual(await readFile(opened.absolutePath), png);
  assert.equal(opened.mime, 'image/png');
  await assert.rejects(finance.openPhoto('beta', first.event.id, photo.id), { code: 'NOT_FOUND' });
  assert.equal(await getDocument(store.scope('alpha'), collections.uploads, photo.id), null);

  await assert.rejects(transaction({ type: 'payment', amount: 50001, method: 'cash' }), { code: 'CONFLICT' });
  await assert.rejects(finance.updateBill('alpha', billId, { due: 99999 }, operator), { code: 'CONFLICT' });
  const settle = await transaction({ type: 'payment', amount: 50000, method: 'bank' });
  assert.equal(settle.bill.status, 'paid');
  assert.deepEqual(settle.event.photos, []);
  const refund = await transaction({ type: 'refund', amount: 60000, method: 'cash' });
  assert.equal(refund.bill.net, 90000);
  await assert.rejects(transaction({ type: 'reversal', targetId: refund.event.id, note: '' }), { code: 'INVALID_INPUT' });
  await assert.rejects(transaction({ type: 'reversal', targetId: first.event.id }), { code: 'CONFLICT' });
  await assert.rejects(transaction({ type: 'refund', amount: 90001, method: 'cash' }), { code: 'CONFLICT' });
  assert.equal((await transaction({ type: 'reversal', targetId: refund.event.id })).bill.refunded, 0);
  const reversed = await transaction({ type: 'reversal', targetId: first.event.id });
  assert.equal(reversed.event.amount, first.event.amount);
  assert.equal(reversed.event.method, 'bank');
  assert.equal(reversed.bill.net, 50000);
  await assert.rejects(transaction({ type: 'reversal', targetId: first.event.id }), { code: 'CONFLICT' });
  const ledger = await finance.listEvents('alpha', billId);
  assert.equal(ledger.items.find(({ id }) => id === first.event.id).reversedBy, reversed.event.id);
  assert.equal(ledger.items.find(({ id }) => id === first.event.id).reversed, true);
  assert.equal(ledger.total, 6);

  await updateDocument(store.scope('alpha'), collections.financeStages, stage.id, { archived: true });
  const additional = await transaction({ type: 'payment', amount: 1, method: 'cash' });
  assert.equal(additional.bill.net, 50001);
  assert.equal(additional.bill.archived, false);
  assert.equal((await finance.openPhoto('alpha', first.event.id, photo.id)).mime, 'image/png');
});

test('分次收款后可按实收优惠结清，退款与冲正分别保留账款变动', async (t) => {
  const { finance, createBill } = await fixture(t);
  const { billId, stageId } = await createBill();
  const record = (fields) => finance.recordEvent('alpha', billId, {
    type: 'payment', date: postedDate, method: 'cash', requestId: newId(), ...fields,
  }, [], operator);
  const partial = await record({ amount: 50000, fullPayment: false });
  assert.equal(partial.event.fullPayment, false);
  assert.equal(partial.bill.balance, 100000);
  const exact = await record({ amount: 80000, fullPayment: true, expectedBalance: 100000 });
  assert.equal(exact.event.fullPayment, true);
  assert.equal(exact.event.discount, 20000);
  assert.equal(exact.event.beforeDue, 150000);
  assert.equal(exact.event.afterDue, 130000);
  assert.equal(exact.bill.due, 130000);
  assert.equal(exact.bill.paid, 130000);
  assert.equal(exact.bill.balance, 0);
  assert.equal(exact.bill.status, 'paid');
  assert.equal((await finance.listBills('alpha', stageId)).totals.due, 130000);

  const returned = await record({ type: 'refund', amount: 3000 });
  assert.equal(returned.bill.due, 130000);
  assert.equal(returned.bill.balance, 3000);
  await finance.updateBill('alpha', billId, { due: 140000, note: '补记其他费用' }, operator);
  const reversed = await record({
    type: 'reversal', targetId: exact.event.id, note: '原登记错误', amount: 80000,
  });
  assert.equal(reversed.bill.due, 160000);
  assert.equal(reversed.bill.paid, 50000);
  assert.equal(reversed.bill.refunded, 3000);
  assert.equal(reversed.bill.balance, 113000);
  assert.equal(reversed.event.discount, 20000);
  assert.equal(reversed.event.beforeDue, 140000);
  assert.equal(reversed.event.afterDue, 160000);
  const { items } = await finance.listEvents('alpha', billId);
  const original = items.find(({ id }) => id === exact.event.id);
  assert.equal(original.reversed, true);
  assert.equal(original.discount, 20000);
  assert.equal(original.beforeDue, 150000);
  assert.equal(original.afterDue, 130000);
});

test('全部收款以打开表单时的待收余额核对，重复提交先重放原单', async (t) => {
  const { finance, createBill } = await fixture(t);
  const { billId } = await createBill();
  const input = { type: 'payment', amount: 70000, date: postedDate, method: 'cash', fullPayment: true };
  const record = (fields) => finance.recordEvent('alpha', billId, { ...input, ...fields }, [], operator);
  await assert.rejects(record({ requestId: 'missing-balance' }), { code: 'INVALID_INPUT' });
  await assert.rejects(record({ fullPayment: 'true', expectedBalance: 150000, requestId: 'bad-full' }), { code: 'INVALID_INPUT' });
  await assert.rejects(record({ expectedBalance: '150000', requestId: 'bad-balance' }), { code: 'INVALID_INPUT' });
  await assert.rejects(record({ amount: 150001, expectedBalance: 150000, requestId: 'overpay' }), { code: 'CONFLICT' });
  const options = { expectedBalance: 150000 };
  const operations = await Promise.allSettled([
    record({ ...options, requestId: 'first' }),
    record({ ...options, requestId: 'parallel' }),
  ]);
  assert.deepEqual(operations.map(({ status }) => status), ['fulfilled', 'rejected']);
  assert.equal(operations[0].value.event.discount, 80000);
  assert.equal(operations[1].reason.code, 'CONFLICT');
  assert.match(operations[1].reason.message, /待收余额/);
  assert.equal((await finance.listEvents('alpha', billId)).total, 2);
  const replay = await record({ ...options, requestId: 'first' });
  assert.equal(replay.event.id, operations[0].value.event.id);
  await assert.rejects(record({ expectedBalance: 0, requestId: 'first' }), { code: 'CONFLICT' });
});

test('阶段移除和重新建账保留同一账单及收退款历史', async (t) => {
  const { finance, createBill, createStage, student } = await fixture(t);
  const { billId, stageId } = await createBill();
  const { items: [original] } = await finance.listBills('alpha', stageId);
  const payment = { type: 'payment', amount: 60000, date: postedDate, method: 'bank', requestId: 'payment' };
  const paid = await finance.recordEvent('alpha', billId, payment, [png], operator);
  await assert.rejects(finance.removeBill('alpha', billId, operator), { code: 'CONFLICT' });
  await assert.rejects(finance.removeBill('beta', billId, operator), { code: 'NOT_FOUND' });
  await finance.recordEvent('alpha', billId, { ...payment, type: 'refund', requestId: 'refund' }, [], operator);
  const removed = await finance.removeBill('alpha', billId, operator);
  assert.equal(removed.bill.removed, true);
  assert.equal(removed.bill.due, 150000);
  await finance.removeBill('alpha', billId, operator);
  const current = await finance.listBills('alpha', stageId);
  assert.equal(current.total, 0);
  assert.deepEqual(current.totals, { count: 0, due: 0, paid: 60000, refunded: 60000, net: 0, balance: 0 });
  const autumn = await createStage('alpha', { name: '上一学期', startDate: '2026-02-20' });
  await finance.createBills('alpha', autumn.id, { items: [{ studentId: original.studentId, due: 20000 }] }, operator);
  const overview = await finance.overview('alpha', { stageIds: [stageId, autumn.id, stageId] });
  assert.deepEqual(overview.items.map(({ stage }) => stage.id), [autumn.id, stageId]);
  assert.equal(typeof overview.items[0].stage.createdAt, 'number');
  assert.deepEqual(overview.items[1].totals, current.totals);
  assert.deepEqual(overview.totals, { count: 1, due: 20000, paid: 60000, refunded: 60000, net: 0, balance: 20000 });
  assert.equal(Object.hasOwn(overview.items[0], 'bills'), false);
  const workbook = await finance.exportOverview('alpha', { stageIds: [stageId, autumn.id, stageId] });
  assert.deepEqual(workbook.items.map(({ stage, totals }) => ({ stage, totals })), overview.items);
  assert.deepEqual(workbook.totals, overview.totals);
  assert.deepEqual(workbook.items[0].bills, (await finance.listBills('alpha', autumn.id)).items);
  assert.deepEqual(workbook.items[0].ledgerTotals, overview.items[0].totals);
  assert.deepEqual(workbook.items[1].bills, []);
  assert.deepEqual(workbook.items[1].ledgerTotals, { count: 0, due: 0, paid: 0, refunded: 0, net: 0, balance: 0 });
  await assert.rejects(finance.exportOverview('beta', { stageIds: [stageId] }), { code: 'NOT_FOUND' });
  assert.deepEqual(await finance.overview('alpha', { stageIds: [] }), {
    items: [], totals: { count: 0, due: 0, paid: 0, refunded: 0, net: 0, balance: 0 },
  });
  await assert.rejects(finance.overview('beta', { stageIds: [stageId] }), { code: 'NOT_FOUND' });
  assert.deepEqual((await finance.exportBills('alpha', stageId)).items, []);
  assert.deepEqual((await finance.listStudents('alpha', { stageId })).items.map(({ id }) => id), [original.studentId]);
  const history = await finance.listHistory('alpha', original.studentId);
  assert.equal(history.items.find(({ id }) => id === billId).removed, true);
  assert.deepEqual((await finance.listEvents('alpha', billId)).items.map(({ type }) => type), ['removed', 'refund', 'payment', 'created']);
  assert.equal((await finance.openPhoto('alpha', paid.event.id, paid.event.photos[0].id)).mime, 'image/png');
  await assert.rejects(finance.recordEvent('alpha', billId, { ...payment, requestId: 'new-payment' }, [], operator), { code: 'CONFLICT' });
  await assert.rejects(finance.updateBill('alpha', billId, { due: 120000, note: '应收变动' }, operator), { code: 'CONFLICT' });
  assert.equal((await finance.recordEvent('alpha', billId, payment, [png], operator)).event.id, paid.event.id);

  const item = { studentId: original.studentId, due: 120000 };
  const foreign = await student('beta', '外机构学生');
  await assert.rejects(finance.createBills('alpha', stageId, { items: [item, { studentId: foreign, due: 10000 }] }, operator),
    { code: 'NOT_FOUND' });
  assert.equal((await finance.listEvents('alpha', billId)).bill.removed, true);
  assert.deepEqual(await finance.createBills('alpha', stageId, { items: [item] }, operator), { created: 1 });
  const restored = await finance.listEvents('alpha', billId);
  assert.equal(restored.bill.removed, false);
  assert.equal(restored.bill.id, billId);
  assert.equal(restored.bill.createdAt, original.createdAt);
  assert.equal(restored.bill.due, 120000);
  assert.equal(restored.bill.paid, 60000);
  assert.equal(restored.bill.refunded, 60000);
  assert.deepEqual(restored.items.map(({ type }) => type), ['restored', 'removed', 'refund', 'payment', 'created']);
  assert.equal((await finance.listStudents('alpha', { stageId })).total, 0);
});

test('旧收款流水可继续重试和冲正，电子收款可选上传五张凭证', async (t) => {
  const { store, finance, mediaStorage, createBill, files } = await fixture(t);
  const { billId, stageId } = await createBill();
  const db = store.scope('alpha');
  const oldFields = { type: 'payment', note: '', amount: 60000, date: postedDate, method: 'cash' };
  const oldRequest = 'old-client';
  const eventId = recordId('finance-event', billId, oldRequest);
  const fingerprint = createHash('sha256').update(JSON.stringify([oldFields, []])).digest('hex');
  await db.runTransaction(async (tx) => {
    await setDocument(tx, collections.financeEvents, eventId, {
      ...oldFields, billId, fingerprint, username: operator, photos: [], createdAt: Date.parse(postedDate),
    });
    await updateDocument(tx, collections.financeBills, billId, { paid: oldFields.amount });
  });
  const replay = await finance.recordEvent('alpha', billId, { ...oldFields, requestId: oldRequest }, [], operator);
  assert.equal(replay.event.id, eventId);
  assert.equal(replay.event.fullPayment, false);
  assert.equal(replay.event.discount, 0);

  const app = express();
  app.use((req, _res, next) => { req.admin = { username: operator }; next(); });
  app.use('/finance/:id', createFinanceRouter({ store, mediaStorage }));
  app.use((error, _req, res, _next) => res.status(400).json({ code: error.code }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/finance/alpha';
  const url = baseUrl + '/bills/' + billId + '/events';
  async function post(fields, photos = []) {
    const body = new FormData();
    for (const [key, value] of Object.entries({ ...oldFields, requestId: newId(), ...fields })) {
      body.append(key, String(value));
    }
    for (const photo of photos) body.append('photo', new Blob([photo], { type: 'image/png' }), 'proof.png');
    const response = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(5000) });
    return response.json();
  }

  assert.equal((await post({ fullPayment: '1', expectedBalance: '90000' })).code, 'INVALID_INPUT');
  assert.equal((await post({ fullPayment: 'true', expectedBalance: '90000.0' })).code, 'INVALID_INPUT');
  const changed = await post({ fullPayment: 'false', amount: '10000', method: 'alipay' });
  assert.equal(changed.ok, true);
  assert.deepEqual(changed.data.event.photos, []);
  assert.equal(changed.data.bill.balance, 80000);
  const details = { fullPayment: 'true', expectedBalance: '80000', amount: '80000', method: 'wechat', requestId: 'wechat-no-photo' };
  const settled = await post(details);
  assert.equal(settled.ok, true);
  assert.equal(settled.data.bill.status, 'paid');
  assert.deepEqual(settled.data.event.photos, []);
  assert.equal(settled.data.event.discount, 0);
  assert.equal(settled.data.event.fullPayment, true);
  const retried = await post(details);
  assert.equal(retried.data.event.id, settled.data.event.id);
  const reversed = await finance.recordEvent('alpha', billId, {
    type: 'reversal', targetId: eventId, note: '冲正旧收款', requestId: 'reverse-legacy',
  }, [], operator);
  assert.equal(reversed.bill.due, 150000);
  assert.equal(reversed.bill.balance, 60000);
  const withProofs = { ...details, expectedBalance: '60000', amount: '60000', requestId: 'wechat-with-photos' };
  assert.equal((await post(withProofs, Array(6).fill(png))).error.code, 'INVALID_UPLOAD');
  const uploaded = await post(withProofs, Array(5).fill(png));
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.data.event.photos.length, 5);
  assert.equal(uploaded.data.bill.status, 'paid');
  assert.equal((await files()).length, 5);
  const stageExport = await fetch(baseUrl + '/stages/' + stageId + '/export-data?status=paid&page=8')
    .then((http) => http.json());
  assert.equal(stageExport.ok, true);
  assert.equal(stageExport.data.totals.paid, 150000);
  assert.deepEqual(stageExport.data.items, [uploaded.data.bill]);
  assert.equal(Object.hasOwn(stageExport.data.items[0], 'photos'), false);
  const removeUrl = url.replace(/\/events$/, '');
  const requestRemove = () => fetch(removeUrl, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).then((result) => result.json());
  assert.equal((await requestRemove()).code, 'CONFLICT');
  assert.equal((await post({ type: 'refund', amount: '150000' })).ok, true);
  assert.equal((await requestRemove()).data.bill.removed, true);
  const overviewExport = await fetch(baseUrl + '/overview/export', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stageIds: [stageId] }),
  }).then((http) => http.json());
  assert.equal(overviewExport.ok, true);
  assert.equal(overviewExport.data.totals.paid, 150000);
  assert.equal(overviewExport.data.totals.refunded, 150000);
  assert.equal(overviewExport.data.items[0].ledgerTotals.paid, 0);
  assert.deepEqual(overviewExport.data.items[0].bills, []);
});
