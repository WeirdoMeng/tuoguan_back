'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const { lstat, open } = require('node:fs/promises');
const { METHODS } = require('node:http');
const { isIP } = require('node:net');
const { join } = require('node:path');
const { retentionDays, routeTemplate, actions, auditSubject } = require('./security-log');
const { day, fail, text } = require('./validation');
const { readSummaries } = require('./security-log-parameters');

const dayMs = 86_400_000;
const beijingOffset = 8 * 3_600_000;
const pageSize = 40;
const chunkSize = 64 * 1024;
const scanSize = 2 * 1024 * 1024;
const maxLineSize = 2048;
const services = new Set(['admin-api', 'api/v1']);
const methods = new Set(METHODS);
const scopes = new Set(['admin', 'wechat', 'anonymous']);
const utcDay = time => new Date(time).toISOString().slice(0, 10);

function allowed(value, label, options) {
  const field = text(value, label, 64);
  if (field && !options.has(field)) fail('INVALID_INPUT', label + '不受支持。');
  return field;
}

function filters(query, now) {
  const today = utcDay(now + beijingOffset);
  const from = day(query.from ?? today);
  const to = day(query.to ?? today);
  const start = Date.parse(from + 'T00:00:00+08:00');
  const end = Date.parse(to + 'T00:00:00+08:00') + dayMs;
  if (end <= start || end - start > retentionDays * dayMs) {
    fail('INVALID_DATE', '请选择起止顺序正确且不超过 ' + retentionDays + ' 天的日期范围。');
  }
  const status = text(query.status, '响应状态', 3);
  if (status && !/^[1-5](?:\d{2}|xx)$/.test(status)) fail('INVALID_INPUT', '响应状态格式不正确。');
  if (query.live != null && query.live !== '1') fail('INVALID_INPUT', '实时刷新参数无效。');
  return {
    start, end, status,
    service: allowed(query.service, '来源', services),
    action: allowed(query.action, '业务操作', actions),
    method: allowed(query.method, '请求方法', methods),
    scope: allowed(query.scope, '账户类型', scopes),
    keyword: text(query.keyword, '关键词', 100).toLowerCase(),
  };
}

function encodePosition(key, filter, date, offset) {
  const position = date + ':' + offset;
  const signature = createHmac('sha256', key)
    .update('security-log-query\0' + JSON.stringify(filter) + '\0' + position).digest('base64url');
  return position + ':' + signature;
}

function decodePosition(value, key, filter) {
  const cursor = text(value, '翻页参数', 96);
  if (!cursor) return null;
  const match = /^(\d{4}-\d{2}-\d{2}):(\d{1,13}|end):[A-Za-z0-9_-]{43}$/.exec(cursor);
  if (!match || !timingSafeEqual(Buffer.from(cursor), Buffer.from(encodePosition(key, filter, match[1], match[2])))) {
    fail('INVALID_INPUT', '日志翻页参数已失效，请返回最新记录。');
  }
  return { date: day(match[1]), offset: match[2] === 'end' ? null : Number(match[2]) };
}

function port(value) {
  return Number.isInteger(value) && value > 0 && value < 65_536 ? value : null;
}

function address(value) {
  return typeof value === 'string' && isIP(value) ? value : null;
}

function parseEntry(line, filter) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!entry || !services.has(entry.service) || !methods.has(entry.method)
    || !Number.isInteger(entry.status) || entry.status < 100 || entry.status > 599
    || typeof entry.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(entry.at)) return null;
  const at = Date.parse(entry.at);
  if (!Number.isFinite(at) || at < filter.start || at >= filter.end) return null;
  if (filter.service && entry.service !== filter.service) return null;
  if (filter.method && entry.method !== filter.method) return null;
  if (filter.status && (filter.status.endsWith('xx')
    ? Math.floor(entry.status / 100) !== Number(filter.status[0]) : entry.status !== Number(filter.status))) return null;
  const route = typeof entry.route === 'string' && routeTemplate.test(entry.route) ? entry.route : null;
  const action = actions.has(entry.action) ? entry.action : null;
  if (filter.action && filter.action !== action) return null;
  const account = ['admin', 'wechat'].includes(entry.account?.scope)
    && typeof entry.account?.reference === 'string' && /^[a-f0-9]{64}$/.test(entry.account.reference)
    ? { scope: entry.account.scope, reference: entry.account.reference } : null;
  if (filter.scope && (account?.scope || 'anonymous') !== filter.scope) return null;
  const sourceIp = address(entry.sourceIp);
  const targetAddress = address(entry.targetAddress);
  if (filter.keyword && ![route, action, account?.reference, sourceIp, targetAddress]
    .some(value => value?.toLowerCase().includes(filter.keyword))) return null;
  return {
    at: entry.at, service: entry.service, method: entry.method, status: entry.status, route, action, account, sourceIp,
    subject: auditSubject(entry.subject?.organizationId, entry.subject?.studentId),
    ...readSummaries(entry),
    sourcePort: port(entry.sourcePort), targetAddress, targetPort: port(entry.targetPort),
    targetHost: typeof entry.targetHost === 'string' && /^[a-z0-9.:[\]-]{1,253}$/i.test(entry.targetHost) ? entry.targetHost : null,
  };
}

// Each cursor points at an exclusive byte boundary. A later append cannot move older pages.
async function scanFile(file, offset, budget, take, signal) {
  let handle;
  try {
    if (!(await lstat(file)).isFile()) return 0;
    handle = await open(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    let position = Math.min(offset ?? size, size);
    let rightBoundary = null;
    let tail = Buffer.alloc(0);
    while (position && budget.bytes) {
      signal?.throwIfAborted();
      const length = Math.min(chunkSize, position, budget.bytes);
      const start = position - length;
      const block = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(block, 0, length, start);
      if (bytesRead !== length) return 0;
      budget.bytes -= length;
      let right = length;
      for (let split = block.lastIndexOf(10); split >= 0; split = split ? block.lastIndexOf(10, split - 1) : -1) {
        if (rightBoundary !== null && tail && right - split - 1 + tail.length <= maxLineSize) {
          const line = Buffer.concat([block.subarray(split + 1, right), tail]);
          if (take(line)) return start + split + 1;
        }
        right = split;
        rightBoundary = start + split;
        tail = Buffer.alloc(0);
      }
      tail = tail && right + tail.length <= maxLineSize ? Buffer.concat([block.subarray(0, right), tail]) : null;
      position = start;
    }
    if (!position && rightBoundary !== null && tail) take(tail);
    if (!position) return 0;
    // Reread a short pending line in the next scan instead of splitting it between pages.
    return rightBoundary !== null && tail ? rightBoundary + 1 : position;
  } finally {
    await handle.close();
  }
}

function createSecurityLogQuery({ directory, key, now = Date.now }) {
  return async function securityLogQuery(query, signal) {
    const time = now();
    const filter = filters(query, time);
    const cursor = decodePosition(query.cursor, key, filter);
    const firstDate = utcDay(Math.max(filter.start, time - retentionDays * dayMs));
    let date = cursor?.date ?? utcDay(Math.min(time, filter.end - 1));
    const budget = { bytes: scanSize };
    const items = [];
    let offset = cursor?.offset ?? null;
    const take = line => {
      const record = parseEntry(line, filter);
      if (record) items.push(record);
      return items.length >= pageSize;
    };
    while (date >= firstDate && budget.bytes && items.length < pageSize) {
      signal?.throwIfAborted();
      offset = await scanFile(join(directory, 'security-' + date + '.ndjson'), offset, budget, take, signal);
      if (offset) break;
      date = utcDay(Date.parse(date) - dayMs);
      offset = null;
    }
    return {
      items, updatedAt: new Date(now()).toISOString(),
      nextCursor: date < firstDate ? null : encodePosition(key, filter, date, offset ?? 'end'),
      scanLimited: !budget.bytes && date >= firstDate && items.length < pageSize,
    };
  };
}

module.exports = { createSecurityLogQuery };
