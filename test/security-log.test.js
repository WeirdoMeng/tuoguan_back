'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const { createSecurityLog } = require('../src/security-log');

test('审计记录保存操作和可信连接信息，不保存账号原文和请求中的凭证', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mmw-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(createSecurityLog({
    directory, key: Buffer.alloc(32, 1), publicOrigin: 'https://example.com',
    now: () => Date.parse('2026-12-01T08:00:00Z'), trustProxyMetadata: true,
  }));
  app.post('/api/v1/actions', express.json(), (req, res) => {
    req.auth = { openid: 'fixture-openid' };
    res.json({ ok: true });
  });
  app.get('/api/v1/media/shared/:token/:id', (_req, res) => res.sendStatus(404));
  const admin = express.Router();
  admin.post('/session', (req, res) => {
    req.admin = { username: 'fixture-admin' };
    res.sendStatus(200);
  });
  app.use('/admin-api', admin);
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = {
    'content-type': 'application/json', 'x-forwarded-for': '198.51.100.10',
    'x-mmw-client-port': '48210', 'x-mmw-target-address': '203.0.113.10',
    authorization: 'Bearer fixture-authorization', cookie: 'session=fixture-cookie',
  };
  const log = path.join(directory, 'security-2026-12-01.ndjson');
  await writeFile(path.join(directory, 'security-2026-05-23.ndjson'), '{}\n');
  await writeFile(path.join(directory, 'security-2026-05-25.ndjson'), '{}\n');
  await writeFile(path.join(directory, 'unrelated.ndjson'), '{}\n');
  await fetch(base + '/api/v1/actions?secret=fixture-query', {
    method: 'POST', headers, body: JSON.stringify({ action: 'publishPost', note: 'fixture-body' }),
  }).then(r => r.text());
  await fetch(base + '/api/v1/actions', {
    method: 'POST', headers, body: JSON.stringify({ action: 'fixtureUnknownAction' }),
  }).then(r => r.text());
  await fetch(base + '/api/v1/media/shared/fixture-share/fixture-asset').then(r => r.text());
  await fetch(base + '/admin-api/session', { method: 'POST' }).then(r => r.text());

  const raw = await readFile(log, 'utf8');
  const records = raw.trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 4);
  assert.doesNotMatch(raw, /fixture/i);
  assert.equal(records[0].at, '2026-12-01T08:00:00.000Z');
  assert.equal(records[0].action, 'publishPost');
  assert.equal(records[0].sourceIp, '198.51.100.10');
  assert.equal(records[0].sourcePort, 48210);
  assert.equal(records[0].targetAddress, '203.0.113.10');
  assert.equal(records[0].targetHost, 'example.com');
  assert.equal(records[0].targetPort, 443);
  assert.equal(records[0].account.scope, 'wechat');
  assert.match(records[0].account.reference, /^[0-9a-f]{64}$/);
  assert.deepEqual(records[0].account, records[1].account);
  assert.equal(records[1].action, null);
  assert.equal(records[2].route, '/api/v1/media/shared/:token/:id');
  assert.equal(records[2].status, 404);
  assert.equal(records[2].sourcePort, null);
  assert.equal(records[3].service, 'admin-api');
  assert.equal(records[3].account.scope, 'admin');
  const files = await readdir(directory);
  assert.deepEqual(files.sort(), ['security-2026-05-25.ndjson', 'security-2026-12-01.ndjson', 'unrelated.ndjson']);
});

test('没有可信代理传递端口时，不将代理到应用的源端口记录为用户端口', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mmw-source-port-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(createSecurityLog({
    directory, key: Buffer.alloc(32, 2), publicOrigin: 'https://example.com',
    now: () => Date.parse('2026-12-01T08:00:00Z'),
  }));
  app.get('/api/v1/probe', (_req, res) => res.sendStatus(204));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/probe';
  await fetch(url, { headers: {
    'x-forwarded-for': '198.51.100.22', 'x-mmw-client-port': '31337', 'x-mmw-target-address': '198.51.100.33',
  } });
  const record = JSON.parse(await readFile(path.join(directory, 'security-2026-12-01.ndjson'), 'utf8'));
  assert.equal(record.sourceIp, '198.51.100.22');
  assert.equal(record.sourcePort, null);
  assert.equal(record.targetAddress, '127.0.0.1');
});

test('日志按北京时间筛选，游标从原位置续读且只返回允许的字段', async (t) => {
  const { createSecurityLogQuery } = require('../src/security-log-query');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mmw-log-query-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const query = createSecurityLogQuery({ directory, key: Buffer.alloc(32, 3), now: () => Date.parse('2026-12-01T10:00:00Z') });
  const base = {
    service: 'api/v1', method: 'POST', route: '/api/v1/actions', action: 'saveFeedback', status: 404,
    sourceIp: '198.51.100.9', sourcePort: 35000, targetAddress: '203.0.113.10', targetHost: 'example.com',
    targetPort: 443, account: { scope: 'wechat', reference: 'd'.repeat(64) }, body: 'not-exposed',
  };
  const row = (at, sourcePort, overrides = {}) => JSON.stringify({ ...base, at, sourcePort, ...overrides }) + '\n';
  await writeFile(path.join(directory, 'security-2026-11-30.ndjson'), [
    row('2026-11-30T15:59:59.999Z', 33001),
    row('2026-11-30T16:00:00.000Z', 33002),
  ].join(''));
  const file = path.join(directory, 'security-2026-12-01.ndjson');
  await writeFile(file, Array.from({ length: 47 }, (_, index) => row(
    '2026-12-01T00:00:' + String(index).padStart(2, '0') + '.000Z', 34000 + index,
  )).join('') + row('2026-12-01T00:02:00.000Z', 33101, { status: 200 }) + '{"inProgress":');
  const filters = {
    from: '2026-12-01', to: '2026-12-01', service: 'api/v1', action: 'saveFeedback',
    method: 'POST', scope: 'wechat', status: '4xx', keyword: '198.51.100.9',
  };
  const first = await query(filters);
  assert.equal(first.items.length, 40);
  assert.equal(first.items[0].sourcePort, 34046);
  assert.equal(first.items[0].targetHost, 'example.com');
  assert.equal(first.items[0].body, undefined);
  await writeFile(file, '\n' + row('2026-12-01T00:03:00.000Z', 33102), { flag: 'a' });
  const last = await query({ ...filters, cursor: first.nextCursor });
  assert.deepEqual(last.items.map(item => item.sourcePort), [34006, 34005, 34004, 34003, 34002, 34001, 34000, 33002]);
  assert.equal(last.nextCursor, null);
  await assert.rejects(query({ ...filters, status: '5xx', cursor: first.nextCursor }), { code: 'INVALID_INPUT' });
  await assert.rejects(query({ ...filters, from: '../config' }), { code: 'INVALID_DATE' });
  await assert.rejects(query({ ...filters, method: ['GET', 'POST'] }), { code: 'INVALID_INPUT' });
});

test('日志扫描达上限时可续读，且不会公开额外文件', async (t) => {
  const { createSecurityLogQuery } = require('../src/security-log-query');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mmw-log-scan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const query = createSecurityLogQuery({ directory, key: Buffer.alloc(32, 4), now: () => Date.parse('2026-12-01T10:00:00Z') });
  const valid = JSON.stringify({ at: '2026-12-01T00:00:00.000Z', service: 'admin-api', method: 'GET', status: 500 }) + '\n';
  await writeFile(path.join(directory, 'security-2026-12-01.ndjson'), valid + ('无效行'.repeat(40) + '\n').repeat(7000));
  await writeFile(path.join(directory, 'unrelated.ndjson'), valid);
  const results = await query({ status: '500' });
  assert.deepEqual(results.items, []);
  assert.equal(results.scanLimited, true);
  const older = await query({ status: '500', cursor: results.nextCursor });
  assert.equal(older.items.length, 1);
  assert.equal(older.nextCursor, null);
});

test('日志只采集固定类型的入参和出参摘要，账号凭证及业务原文不写入', async (t) => {
  const { createSecurityLogQuery } = require('../src/security-log-query');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mmw-log-parameters-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = Buffer.alloc(32, 5);
  const now = () => Date.parse('2026-12-01T08:00:00Z');
  const app = express();
  app.use(createSecurityLog({ directory, key, publicOrigin: 'https://example.com', now }));
  app.use(express.json());
  const rawText = 'PRIVATE_FIXTURE_TEXT';
  app.post('/api/v1/actions', (req, res) => {
    if (req.body.revision === -1) {
      return res.json({ ok: false, error: { code: 'CONFLICT', message: rawText } });
    }
    return res.json({ ok: true, data: {
      status: 'done', assignments: [{ note: rawText }], secret: rawText, token: rawText, hasMore: false,
    } });
  });
  const admin = express.Router();
  admin.get('/organizations/:id/records/:kind', (_req, res) => {
    res.json({ ok: true, data: { items: [{ name: rawText }], total: 1, page: 2, pageSize: 20 } });
  });
  app.use('/admin-api', admin);
  for (const route of ['/api/v1/session', '/api/v1/shared-records/read', '/api/v1/tools/membership/confirm']) {
    app.post(route, (_req, res) => res.json({ ok: true, data: { token: rawText, page: 2, status: 'done' } }));
  }
  app.get('/api/v1/media/:ticket', (_req, res) => res.type('application/octet-stream').send(Buffer.from(rawText)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(res => res.json());
  const original = await post('/api/v1/actions', {
    action: 'saveFeedback', date: '2026-12-01', status: 'done', includeShare: false,
    note: rawText, authorization: rawText, assetIds: [rawText], attachmentIds: [rawText, rawText],
  });
  assert.equal(original.data.token, rawText);
  await post('/api/v1/actions', {
    action: 'updateAssignment', revision: -1, date: rawText, status: { rawText }, note: rawText,
  });
  await fetch(base + '/admin-api/organizations/alpha/records/students?page=2&pageSize=20&status=PRIVATE_FIXTURE_TEXT')
    .then(res => res.json());
  for (const route of ['/api/v1/session', '/api/v1/shared-records/read', '/api/v1/tools/membership/confirm']) {
    await post(route, { page: 2, status: 'done', code: rawText, password: rawText, token: rawText });
  }
  await fetch(base + '/api/v1/media/' + rawText).then(res => res.text());
  const log = path.join(directory, 'security-2026-12-01.ndjson');
  const raw = await readFile(log, 'utf8');
  assert.doesNotMatch(raw, /PRIVATE_FIXTURE_TEXT/);
  const rows = raw.trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows[0].requestSummary, {
    action: 'saveFeedback', date: '2026-12-01', status: 'done', includeShare: false, imageCount: 1, attachmentCount: 2,
  });
  assert.deepEqual(rows[0].responseSummary, { ok: true, status: 'done', assignmentCount: 1, hasMore: false });
  assert.deepEqual(rows[1].requestSummary, { action: 'updateAssignment' });
  assert.deepEqual(rows[1].responseSummary, { ok: false, errorCode: 'CONFLICT' });
  assert.equal(rows[1].status, 200);
  assert.deepEqual(rows[2].requestSummary, { page: 2, pageSize: 20 });
  assert.deepEqual(rows[2].responseSummary, { ok: true, total: 1, page: 2, pageSize: 20, itemCount: 1 });
  assert.deepEqual(rows.slice(3, 6).map(({ requestSummary, responseSummary }) => [requestSummary, responseSummary]),
    Array(3).fill([undefined, { ok: true }]));
  assert.equal(rows[6].responseSummary, undefined);

  const legacy = { ...rows[2], requestSummary: { page: 3, password: rawText, pageSize: 13_000_000_000 },
    responseSummary: { ok: false, errorCode: rawText, message: rawText } };
  await writeFile(log, JSON.stringify(legacy) + '\n', { flag: 'a' });
  const query = createSecurityLogQuery({ directory, key, now });
  const result = await query({});
  assert.deepEqual(result.items[0].requestSummary, { page: 3 });
  assert.deepEqual(result.items[0].responseSummary, { ok: false });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE_TEXT/);
});
