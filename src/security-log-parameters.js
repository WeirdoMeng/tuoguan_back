'use strict';

const paging = ['page', 'pageSize'];
const assignment = ['date', 'revision', 'imageCount', 'mediaCount', 'attachmentCount'];
const miniFields = new Map(Object.entries({
  getStudent: [],
  listStudentParents: paging,
  listLinkedStudents: paging,
  listStudents: paging,
  getDay: ['date', 'section', 'includeShare', ...paging],
  listAssignmentDates: paging,
  addAssignment: assignment,
  updateAssignment: assignment,
  withdrawAssignment: ['revision'],
  saveFeedback: ['date', 'status', 'includeShare', 'imageCount', 'mediaCount', 'attachmentCount'],
  listEnrollmentRequests: paging,
  resolveEnrollmentRequest: ['decision'],
  selectOrganization: [],
  getWeeklyMenu: ['weekStart', 'includeShare'],
  saveWeeklyMenu: ['weekStart', 'revision', 'imageCount'],
  listPosts: ['type', 'limit'],
  getPost: ['includeShare'],
  publishPost: ['type', 'date', 'imageCount'],
  updatePost: ['type', 'date', 'revision', 'imageCount'],
  deletePost: [],
}));
const adminFields = new Map(Object.entries({
  'GET /organizations': paging,
  'GET /organizations/:id': ['view'],
  'GET /organizations/:id/records/:kind': ['status', 'type', ...paging],
  'GET /organizations/:id/options/:kind': paging,
  'GET /organizations/:id/students/:student/homework/dates': paging,
  'GET /organizations/:id/students/:student/homework': ['date', 'section', ...paging],
  'PUT /organizations/:id/students/:student/homework/feedback': ['date', 'status', 'imageCount', 'mediaCount', 'attachmentCount'],
  'POST /organizations/:id/assign-students': ['studentCount'],
  'PATCH /organizations/:id/enrollment-requests/:request': ['decision'],
  'GET /students/:student/history': ['startDate', 'endDate', ...paging],
}));

const statuses = new Set([
  'all', 'active', 'disabled', 'archived', 'deleted', 'pending', 'done',
  'approved', 'rejected', 'withdrawn', 'submitted', 'unpaid', 'partial', 'paid',
]);
const sections = new Set(['summary', 'assignments', 'feedback']);
const types = new Set(['all', 'teacher', 'parent', 'meal', 'daily']);
const decisions = new Set(['approve', 'reject', 'new']);
const errorCodes = new Set([
  'INVALID_INPUT', 'INVALID_DATE', 'INVALID_UPLOAD', 'INVALID_CURSOR', 'UNKNOWN_ACTION',
  'UNAUTHENTICATED', 'FORBIDDEN', 'NOT_BOUND', 'ORG_CHANGED', 'NOT_FOUND',
  'CONFLICT', 'MENU_CHANGED', 'RATE_LIMITED', 'INPUT_TOO_LARGE', 'IMAGE_TOO_LARGE',
  'REVIEW_FORBIDDEN', 'FINANCE_FORBIDDEN', 'MEALS_FORBIDDEN', 'TOOLS_FORBIDDEN',
  'NOT_CONFIGURED', 'UNAVAILABLE', 'INTERNAL', 'ALREADY_EXISTS',
  'SHARED_RECORD_UNAVAILABLE', 'INVITE_INVALID', 'WECHAT_LOGIN', 'WECHAT_UNAVAILABLE',
]);
const countedInputs = {
  imageCount: ['assetIds', 'imageIds', 'photoIds'], mediaCount: ['mediaIds'],
  attachmentCount: ['attachmentIds'], studentCount: ['studentIds'],
};
const countedOutputs = { itemCount: 'items', assignmentCount: 'assignments', attachmentCount: 'attachments', imageCount: 'images' };
const dateKeys = new Set(['date', 'weekStart', 'startDate', 'endDate']);
const numbers = new Set([
  'page', 'pageSize', 'limit', 'revision', 'total', 'updatedCount', 'itemCount',
  'imageCount', 'mediaCount', 'attachmentCount', 'assignmentCount', 'studentCount',
]);
const booleans = new Set(['includeShare', 'ok', 'hasMore', 'hasFeedback']);
const enums = { status: statuses, decision: decisions, section: sections, type: types, errorCode: errorCodes, view: sections };
const inputFields = ['action', ...dateKeys, 'page', 'pageSize', 'limit', 'revision', 'imageCount', 'mediaCount', 'attachmentCount',
  'studentCount', 'includeShare', 'status', 'decision', 'section', 'type', 'view'];
const outputFields = ['ok', 'errorCode', 'status', 'date', 'weekStart', 'page', 'pageSize', 'total', 'updatedCount',
  'hasMore', 'hasFeedback', ...Object.keys(countedOutputs)];

function safeDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function isSafeValue(key, value) {
  if (dateKeys.has(key)) return safeDate(value);
  if (numbers.has(key)) return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
  if (booleans.has(key)) return typeof value === 'boolean';
  if (key === 'action') return miniFields.has(value);
  return enums[key]?.has(value);
}

function pick(value, names, parseNumbers = false) {
  const result = {};
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const key of names) {
    if (!Object.hasOwn(value, key)) continue;
    let field = value[key];
    if (parseNumbers && numbers.has(key) && typeof field === 'string' && /^\d{1,7}$/.test(field)) field = Number(field);
    if (isSafeValue(key, field)) result[key] = field;
  }
  return result;
}

function populated(summary) {
  return Object.keys(summary).length ? summary : null;
}

function summarizeJson(req, service, payload) {
  const route = req.route?.path;
  const miniAction = service === 'api/v1' && route === '/api/v1/actions' ? req.body?.action : null;
  const fields = miniAction ? miniFields.get(miniAction) : adminFields.get(req.method + ' ' + route);
  let requestSummary = null;
  if (fields) {
    const isQuery = req.method === 'GET';
    const input = isQuery ? req.query : req.body;
    const request = pick(input, fields, isQuery);
    if (miniAction) request.action = miniAction;
    for (const key of fields) {
      const array = countedInputs[key]?.map(name => input?.[name]).find(Array.isArray);
      if (array && isSafeValue(key, array.length)) request[key] = array.length;
    }
    requestSummary = populated(request);
  }

  if (typeof payload?.ok !== 'boolean') return { requestSummary, responseSummary: null };
  const response = { ok: payload.ok };
  if (!payload.ok && errorCodes.has(payload.error?.code)) response.errorCode = payload.error.code;
  if (payload.ok && fields && payload.data && typeof payload.data === 'object') {
    Object.assign(response, pick(payload.data, ['status', 'date', 'weekStart', 'page', 'pageSize', 'total', 'updatedCount', 'hasMore']));
    for (const [key, list] of Object.entries(countedOutputs)) {
      const values = payload.data[list];
      if (Array.isArray(values) && isSafeValue(key, values.length)) response[key] = values.length;
    }
    if (Object.hasOwn(payload.data, 'feedback')) response.hasFeedback = Boolean(payload.data.feedback);
  }
  return { requestSummary, responseSummary: response };
}

function readSummaries(entry) {
  return {
    requestSummary: populated(pick(entry.requestSummary, inputFields)),
    responseSummary: populated(pick(entry.responseSummary, outputFields)),
  };
}

module.exports = { summarizeJson, readSummaries };
