'use strict';

const { createHmac } = require('node:crypto');
const { appendFileSync, mkdirSync, readdirSync, unlinkSync } = require('node:fs');
const { isIP } = require('node:net');
const path = require('node:path');
const { summarizeJson } = require('./security-log-parameters');

const retentionDays = 190;
const dayMs = 24 * 60 * 60 * 1000;
const dailyLog = /^security-(\d{4}-\d{2}-\d{2})\.ndjson$/;
const routeTemplate = /^\/[A-Za-z0-9_/.:*-]{0,180}$/;
const organizationIdPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const studentIdPattern = /^[a-f0-9]{32}$/;
const actions = new Set([
  'enrollmentSubmit', 'enrollmentConfirm', 'resolveEnrollmentRequest', 'selectOrganization',
  'addAssignment', 'updateAssignment', 'withdrawAssignment', 'saveFeedback',
  'getStudent', 'getDay', 'listAssignmentDates', 'listStudentParents',
  'publishPost', 'updatePost', 'deletePost', 'saveWeeklyMenu',
]);
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function port(value) {
  if (!/^\d{1,5}$/.test(String(value))) return null;
  const number = Number(value);
  return number >= 1 && number <= 65535 ? number : null;
}

function validIp(value) {
  return typeof value === 'string' && isIP(value) ? value : null;
}

function accountReference(key, scope, id) {
  return createHmac('sha256', key).update('mmw security log ' + scope + '\0' + id).digest('hex');
}

function auditSubject(organizationId, studentId) {
  if (typeof organizationId !== 'string' || !organizationIdPattern.test(organizationId)) return null;
  return {
    organizationId,
    studentId: typeof studentId === 'string' && studentIdPattern.test(studentId) ? studentId : null,
  };
}

function createSecurityLog({ directory, key, publicOrigin, trustProxyMetadata = false, now = Date.now, onError = () => {} }) {
  const site = new URL(publicOrigin);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let lastPruned = '';
  let lastError = -Infinity;

  function report(error, time, code) {
    if (time - lastError < 60_000) return;
    lastError = time;
    onError({ code, cause: error });
  }

  function prune(time, day) {
    if (day === lastPruned) return;
    const cutoff = new Date(time - retentionDays * dayMs).toISOString().slice(0, 10);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const date = dailyLog.exec(entry.name)?.[1];
      if (entry.isFile() && date && date < cutoff) unlinkSync(path.join(directory, entry.name));
    }
    lastPruned = day;
  }

  function save(entry, time) {
    const day = entry.at.slice(0, 10);
    try {
      const output = path.join(directory, 'security-' + day + '.ndjson');
      appendFileSync(output, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch (error) {
      report(error, time, 'SECURITY_LOG_WRITE_FAILED');
      return;
    }
    try {
      prune(time, day);
    } catch (error) {
      report(error, time, 'SECURITY_LOG_RETENTION_FAILED');
    }
  }

  function account(req) {
    const id = req.admin?.username || req.auth?.openid;
    if (typeof id !== 'string' || !id) return null;
    const scope = req.admin ? 'admin' : 'wechat';
    return { scope, reference: accountReference(key, scope, id) };
  }

  return function securityLog(req, res, next) {
    const match = /^\/(admin-api|api\/v1)\//.exec(req.path);
    if (!match) return next();
    const service = match[1];
    const time = now();
    const at = new Date(time).toISOString();
    const sourceIp = validIp(req.ip);
    const proxy = loopback.has(req.socket.remoteAddress);
    const metadata = proxy && trustProxyMetadata;
    const sourcePort = metadata
      ? port(req.get('x-mmw-client-port'))
      : sourceIp === req.socket.remoteAddress ? port(req.socket.remotePort) : null;
    const targetAddress = (metadata && validIp(req.get('x-mmw-target-address'))) || validIp(req.socket.localAddress);

    let summaries;
    const json = res.json;
    res.json = function auditJson(payload) {
      // Keep only the projection, so audit processing never retains a raw response body.
      try {
        summaries = summarizeJson(req, service, payload);
      } catch (error) {
        summaries = null;
        report(error, now(), 'SECURITY_LOG_PARAMETERS_FAILED');
      }
      return json.call(this, payload);
    };

    // The route is the Express template. Do not save raw paths for media and share links.
    res.once('close', () => {
      const template = typeof req.route?.path === 'string' && routeTemplate.test(req.route.path) ? req.route.path : null;
      if (template === '/security-logs' && req.admin?.role === 'platform' && res.locals.auditReadPolling
        && res.writableFinished && res.statusCode === 200) return;
      const action = template === '/api/v1/actions' && actions.has(req.body?.action) ? req.body.action : null;
      const status = res.writableFinished ? res.statusCode : 499;
      const subject = service === 'admin-api' && status >= 400 ? null
        : auditSubject(res.locals.auditOrganizationId, res.locals.auditStudentId);
      const record = {
        at, service, method: req.method, route: template, action, account: account(req),
        ...(subject ? { subject } : {}),
        ...(summaries?.requestSummary ? { requestSummary: summaries.requestSummary } : {}),
        ...(res.writableFinished && summaries?.responseSummary ? { responseSummary: summaries.responseSummary } : {}),
        sourceIp, sourcePort, targetAddress, targetHost: site.hostname,
        targetPort: port(site.port) || (site.protocol === 'https:' ? 443 : 80),
        status,
      };
      save(record, time);
    });
    next();
  };
}

module.exports = { createSecurityLog, retentionDays, routeTemplate, actions, accountReference, auditSubject };
