'use strict';

const { randomBytes } = require('node:crypto');
const { fail, text, phone, childFields, parentFields, documentId, inviteToken, inviteType, normalizedGrade } = require('./validation');
const { pageItems, requestsPage } = require('./pagination');
const { studentTeacherAssignment, studentTeacherIds } = require('./student-teachers');
const {
  collections, getDocument, setDocument, updateDocument, collectRecords, recordId, newId,
} = require('./business-database');

const codeOperations = new Set(['ensure', 'view', 'rotate', 'disable', 'enable']);
const teacherDraftPrefix = 'teacher-draft-';
const teacherDraftPattern = /^teacher-draft-[a-f0-9]{32}$/;

function contacts(record) {
  const { guardian = '', contact1 = '', contact2 = '', guardianName, relationship } = record || {};
  const fields = { guardian: guardian || '', contact1: contact1 || '', contact2: contact2 || '' };
  if (guardianName) fields.guardianName = guardianName;
  if (relationship) fields.relationship = relationship;
  return fields;
}

function parentLinkId(openid, studentId) {
  return recordId('parent-link', openid, studentId);
}

function isActiveTeacher(account) {
  return account?.role === 'teacher' && account.active !== false && !account.archivedAt
    && (!account.status || account.status === 'active');
}

function canReviewEnrollment(account) {
  return isActiveTeacher(account) && account.canReviewEnrollment === true;
}

function isEnrollmentActionable(status) {
  return status === 'pending' || status === 'approved';
}

function canManageFinance(account) {
  return isActiveTeacher(account) && account.canManageFinance === true;
}

function canManageMealExpenses(account) {
  return isActiveTeacher(account) && account.canManageMealExpenses === true;
}

function isTeacherDraft(account) {
  return account?.role === 'teacher' && account.status === 'unbound'
    && teacherDraftPattern.test(account._id) && account.archivedAt == null;
}

function newTeacherDraftId() {
  return teacherDraftPrefix + newId();
}

async function activeTeacherIds(reader) {
  const accounts = await collectRecords(reader.collection(collections.accounts).where({ role: 'teacher' }).orderBy('_id', 'asc'));
  return accounts.filter(isActiveTeacher).map((account) => account._id);
}

async function linkedChildren(reader, openid, account) {
  if (!account) account = await getDocument(reader, collections.accounts, openid);
  if (account?.role !== 'parent' || account.active === false) return [];
  const links = await collectRecords(reader.collection(collections.parentLinks).where({ parentOpenid: openid, active: true }));
  const students = await Promise.all(links.map((link) => getDocument(reader, collections.students, link.studentId)));
  return links.flatMap((link, index) =>
    students[index]?.active === true ? [{ student: students[index], link }] : []
  ).sort((left, right) => left.link.createdAt - right.link.createdAt
    || left.student._id.localeCompare(right.student._id));
}

async function listLinksForStudent(reader, studentId) {
  const links = await collectRecords(reader.collection(collections.parentLinks).where({ studentId, active: true }).orderBy('_id', 'asc'));
  const accounts = await Promise.all(links.map((link) => getDocument(reader, collections.accounts, link.parentOpenid)));
  return links.flatMap((link, index) =>
    accounts[index]?.role === 'parent' && accounts[index].active !== false && accounts[index].archivedAt == null
      ? [{ bindingId: link._id, openid: link.parentOpenid, ...contacts(link) }] : []
  );
}

function comparable(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

function sameChild(left, right) {
  return comparable(left.name) === comparable(right.name) && left.age === right.age
    && comparable(left.school) === comparable(right.school) && normalizedGrade(left.grade) === normalizedGrade(right.grade);
}

function possibleChild(existing, requested, family) {
  if (comparable(existing.name) === comparable(requested.name)) return true;
  const first = [...comparable(existing.name)];
  const second = [...comparable(requested.name)];
  if (first.length < 2 || first.length !== second.length || first[0] !== second[0]) return false;
  const mismatches = first.filter((part, index) => part !== second[index]).length;
  if (mismatches !== 1 || comparable(existing.school) !== comparable(requested.school)
      || normalizedGrade(existing.grade) !== normalizedGrade(requested.grade)) return false;
  const storedPhones = [existing.contact1, existing.contact2].map((item) => String(item || '').replace(/\D/g, ''));
  const contactMatches = [family.contact1, family.contact2].some((item) => {
    const digits = String(item || '').replace(/\D/g, '');
    return digits && storedPhones.includes(digits);
  });
  return contactMatches || (first.length >= 3 && existing.age === requested.age);
}

function studentSummary(student) {
  return student ? { id: student._id, name: student.name, grade: student.grade } : undefined;
}

function teacherFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT', '请填写教师资料。');
  return { name: text(input.name, '教师姓名', 30, true), phone: phone(input.phone, '手机号', true) };
}

function codeKey(type) {
  return 'enrollment-' + type;
}

function invalidCode() {
  fail('INVITE_INVALID', '这个机构二维码暂时不可用，请联系机构获取新码。');
}

function isArchivedParent(account) {
  return account?.role === 'parent' && account.active === false && account.archivedAt != null;
}

function activeAccountAllowed(account, expected, { allowArchivedParent = false } = {}) {
  if (account && account.role !== expected) fail('ALREADY_BOUND', '当前微信在本机构已使用其他身份。');
  if (allowArchivedParent && isArchivedParent(account)) return;
  if (account?.active === false || account?.archivedAt || (account?.role === 'teacher' && !isActiveTeacher(account))) {
    fail('FORBIDDEN', '当前账号已停用，请联系机构。');
  }
}

function createEnrollment({ db, organization, qrCode, now = Date.now }) {
  const publicOrganization = { id: organization.id, name: organization.name };
  const canGenerate = typeof qrCode === 'function';

  async function resolveType(reader, openid, input) {
    if (!input.token && input.organizationId === organization.id && input.type === 'parent') {
      if (!(await linkedChildren(reader, openid)).length) fail('FORBIDDEN', '请扫描机构的家长二维码。');
      return 'parent';
    }
    const token = inviteToken(input.token);
    const invite = await getDocument(reader, collections.invites, token);
    if (invite?.kind !== 'enrollment') invalidCode();
    const config = await getDocument(reader, collections.config, codeKey(invite.type));
    if (config?.token !== token || config.enabled !== true) invalidCode();
    if (input.type && input.type !== invite.type) fail('INVALID_INPUT', '二维码的身份与申请类型不一致。');
    return invite.type;
  }

  async function inspect(openid, input) {
    const type = await resolveType(db, openid, input);
    activeAccountAllowed(await getDocument(db, collections.accounts, openid), type, { allowArchivedParent: Boolean(input.token) });
    return { type, organization: publicOrganization };
  }

  async function scopedRequest(reader, id) {
    const request = await getDocument(reader, collections.enrollmentRequests, documentId(id));
    if (!request) fail('NOT_FOUND', '申请不存在。');
    return request;
  }

  function withReviewer(openid, operation) {
    return db.runTransaction(async (tx) => {
      const account = await getDocument(tx, collections.accounts, openid);
      if (!canReviewEnrollment(account)) fail('REVIEW_FORBIDDEN', '你没有本机构的登记审核权限。');
      return operation(tx);
    });
  }

  function newRequest(request, status, patch = {}) {
    return { ...request, ...patch, status, updatedAt: now() };
  }

  async function createChild(tx, request) {
    const time = now();
    const student = {
      _id: newId(), ...request.student, ...contacts(request.parent), active: true,
      ...studentTeacherAssignment(await activeTeacherIds(tx)), createdAt: time, updatedAt: time,
    };
    await setDocument(tx, collections.students, student._id, student);
    return student;
  }

  async function activateParent(tx, request, student) {
    const account = await getDocument(tx, collections.accounts, request.openid);
    activeAccountAllowed(account, 'parent', { allowArchivedParent: request.status === 'pending' });
    if (!account) {
      await setDocument(tx, collections.accounts, request.openid, { role: 'parent', active: true, createdAt: now() });
    } else if (isArchivedParent(account)) {
      await updateDocument(tx, collections.accounts, request.openid, { active: true, archivedAt: null, updatedAt: now() });
    }
    const key = parentLinkId(request.openid, student._id);
    const previous = await getDocument(tx, collections.parentLinks, key);
    if (!previous?.active) {
      const time = now();
      await setDocument(tx, collections.parentLinks, key, {
        parentOpenid: request.openid, studentId: student._id, ...contacts(request.parent), active: true,
        createdAt: previous?.createdAt || time, updatedAt: time, guardianConsentAt: request.guardianConsentAt,
      });
      if (!Array.isArray(student.teacherOpenids)) {
        const [legacyTeacher] = studentTeacherIds(student);
        const assigned = legacyTeacher ? await getDocument(tx, collections.accounts, legacyTeacher) : null;
        const enabled = isActiveTeacher(assigned) ? [legacyTeacher] : await activeTeacherIds(tx);
        await updateDocument(tx, collections.students, student._id, { ...studentTeacherAssignment(enabled), updatedAt: time });
      }
    }
    const result = newRequest(request, 'active', { studentId: student._id });
    await setDocument(tx, collections.enrollmentRequests, request._id, result);
    return result;
  }

  function submission(request, student) {
    return {
      status: request.status, requestId: request._id, organization: publicOrganization,
      ...(student ? { student: studentSummary(student) } : {}),
    };
  }

  async function submit(openid, input) {
    return db.runTransaction(async (tx) => {
      const type = await resolveType(tx, openid, input);
      const account = await getDocument(tx, collections.accounts, openid);
      activeAccountAllowed(account, type, { allowArchivedParent: Boolean(input.token) });
      const time = now();
      if (type === 'teacher') {
        const teacher = teacherFields(input.teacher);
        const id = recordId('enrollment-teacher', organization.id, openid);
        const previous = await getDocument(tx, collections.enrollmentRequests, id);
        if (isActiveTeacher(account)) return submission({ _id: id, status: 'active' });
        if (previous?.status === 'pending') return submission(previous);
        const request = { _id: id, type, openid, teacher, status: 'pending', createdAt: time, updatedAt: time };
        await setDocument(tx, collections.enrollmentRequests, id, request);
        return submission(request);
      }
      if (input.guardianConsent !== true) fail('CONSENT_REQUIRED', '请先阅读并同意孩子资料使用说明。');
      const student = childFields(input.student);
      const family = parentFields(input.parent);
      let id = recordId('enrollment-parent', organization.id, openid, comparable(student.name), student.age,
        comparable(student.school), comparable(student.grade));
      let previous = await getDocument(tx, collections.enrollmentRequests, id);
      if (!previous) {
        const earlier = await collectRecords(tx.collection(collections.enrollmentRequests).where({ openid }));
        previous = earlier.find(item => item.type === 'parent' && item.student && sameChild(item.student, student));
        if (previous) id = previous._id;
      }
      if (previous?.status === 'pending' || previous?.status === 'approved') return submission(previous);
      const linked = await linkedChildren(tx, openid, account);
      if (previous?.status === 'active') {
        const bound = linked.find(({ student: child }) => child._id === previous.studentId);
        if (bound) return submission(previous, bound.student);
      }
      const existing = linked.find((child) => sameChild(child.student, student))?.student;
      const request = {
        _id: id, type, openid, student, parent: family, guardianConsentAt: time,
        status: 'pending', createdAt: time, updatedAt: time,
      };
      if (existing) return submission(await activateParent(tx, request, existing), existing);
      // A public code can be forwarded. Only an already verified parent has an established
      // membership; everyone else needs the institution to confirm the enrollment.
      if (linked.length) {
        const allStudents = await collectRecords(tx.collection(collections.students));
        if (!allStudents.some((item) => possibleChild(item, student, family))) {
          const child = await createChild(tx, request);
          return submission(await activateParent(tx, request, child), child);
        }
      }
      await setDocument(tx, collections.enrollmentRequests, id, request);
      return submission(request);
    });
  }

  function requestsFor(reader, openid) {
    return collectRecords(reader.collection(collections.enrollmentRequests).where({ openid })
      .orderBy('createdAt', 'desc').orderBy('_id', 'asc'));
  }

  async function completeLegacyApprovals(openid) {
    const approved = (await requestsFor(db, openid)).filter((request) => request.type === 'parent' && request.status === 'approved');
    if (!approved.length) return;
    await db.runTransaction(async (tx) => {
      for (const { _id } of approved) {
        const request = await getDocument(tx, collections.enrollmentRequests, _id);
        if (request?.openid !== openid || request.type !== 'parent' || request.status !== 'approved') continue;
        const account = await getDocument(tx, collections.accounts, openid);
        const student = request.studentId && await getDocument(tx, collections.students, request.studentId);
        if (!student?.active || student.archivedAt != null ||
            (account && (account.role !== 'parent' || account.active === false || account.archivedAt != null))) {
          await updateDocument(tx, collections.enrollmentRequests, _id, { status: 'rejected', updatedAt: now() });
        } else {
          await activateParent(tx, request, student);
        }
      }
    });
  }

  async function list(openid) {
    await completeLegacyApprovals(openid);
    const requests = await requestsFor(db, openid);
    const account = await getDocument(db, collections.accounts, openid);
    const activeChildren = new Map(account?.role === 'parent'
      ? (await linkedChildren(db, openid, account)).map(({ student }) => [student._id, student]) : []);
    const items = requests.map((request) => {
      if (request.status === 'active') {
        if (request.type === 'teacher' && !isActiveTeacher(account)) return null;
        if (request.type === 'parent' && !activeChildren.has(request.studentId)) return null;
      }
      const student = request.status === 'active' && request.type === 'parent' ? activeChildren.get(request.studentId) : null;
      return {
        id: request._id, type: request.type, status: request.status, organization: publicOrganization,
        createdAt: request.createdAt, updatedAt: request.updatedAt,
        applicantName: request.teacher?.name || request.student?.name || '',
        ...(student?.active ? { student: studentSummary(student) } : {}),
      };
    });
    return items.filter(Boolean);
  }

  async function confirm(openid, requestId) {
    return db.runTransaction(async (tx) => {
      const request = await scopedRequest(tx, requestId);
      if (request.openid !== openid) fail('NOT_FOUND', '申请不存在。');
      if (request.type !== 'parent' || !['approved', 'active'].includes(request.status)) {
        fail('CONFLICT', '这条申请尚不可确认。');
      }
      const student = await getDocument(tx, collections.students, request.studentId);
      if (!student?.active || student.archivedAt != null) fail('NOT_FOUND', '该学生档案已停用，请联系机构。');
      if (request.status === 'active') {
        const children = await linkedChildren(tx, openid);
        if (!children.some((item) => item.student._id === student._id)) fail('NOT_BOUND', '这条绑定已被解除。');
        return submission(request, student);
      }
      return submission(await activateParent(tx, request, student), student);
    });
  }

  async function codes() {
    const items = await Promise.all(['teacher', 'parent'].map(async (type) => {
      const result = await getDocument(db, collections.config, codeKey(type));
      return { type, enabled: result?.enabled === true, configured: Boolean(result?.token) };
    }));
    return { items, canGenerate };
  }

  async function createImage(token, envVersion) {
    if (!['release', 'trial', 'develop'].includes(envVersion)) fail('INVALID_INPUT', '请选择有效的小程序版本。');
    if (!canGenerate) {
      fail('QR_NOT_CONFIGURED', '当前后台未连接微信小程序码服务，请在已配置微信凭据的部署后台生成登记码。');
    }
    let image;
    try {
      image = await qrCode(token, envVersion);
    } catch (error) {
      if (error?.code === 'QR_AUTH_REQUIRED') fail('QR_AUTH_REQUIRED', '小程序完成微信认证后才能生成二维码。');
      fail('QR_GENERATION_FAILED', '二维码生成失败，请确认微信服务和小程序版本。');
    }
    if (!image?.imageBase64 || typeof image.imageBase64 !== 'string'
        || !['image/png', 'image/jpeg'].includes(image.imageMime)) {
      fail('QR_GENERATION_FAILED', '微信未返回有效的小程序码。');
    }
    return { imageBase64: image.imageBase64, imageMime: image.imageMime };
  }

  async function configureCode(value, input) {
    const type = inviteType(value);
    const operation = input?.operation;
    if (!codeOperations.has(operation)) fail('INVALID_INPUT', '请选择有效的二维码操作。');
    const ensure = operation === 'ensure';
    const stopped = { type, enabled: false, configured: true };
    const envVersion = input.envVersion || input.version || 'release';
    const key = codeKey(type);
    if (operation === 'disable' || (operation === 'enable' && !canGenerate)) {
      const changed = await db.runTransaction(async (tx) => {
        const current = await getDocument(tx, collections.config, key);
        if (!current) return null;
        const enabled = operation === 'enable';
        if (current.enabled !== enabled) {
          await updateDocument(tx, collections.config, key, { enabled, revision: current.revision + 1 });
        }
        return { type, enabled, configured: true };
      });
      if (changed || operation === 'disable') return changed || { type, enabled: false, configured: false };
    }
    const maxAttempts = ensure ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const previous = await getDocument(db, collections.config, key);
      if (ensure && previous && previous.enabled !== true) return stopped;
      const needNewToken = operation === 'rotate' || !previous;
      const token = needNewToken ? randomBytes(16).toString('base64url') : previous.token;
      const image = await createImage(token, envVersion);
      const result = await db.runTransaction(async (tx) => {
        const current = await getDocument(tx, collections.config, key);
        if (ensure && current && current.enabled !== true) return stopped;
        if (current?.revision !== previous?.revision) return null;
        const enabled = operation === 'enable' || current?.enabled !== false;
        if (needNewToken) {
          await setDocument(tx, collections.invites, token, { kind: 'enrollment', type, createdAt: now() });
          await setDocument(tx, collections.config, key, { token, enabled, revision: (current?.revision || 0) + 1 });
        } else if (operation === 'enable' && current.enabled !== true) {
          await updateDocument(tx, collections.config, key, { enabled, revision: current.revision + 1 });
        }
        return { type, enabled, configured: true, token, ...image };
      });
      if (result) return result;
    }
    fail('CONFLICT', '二维码状态已变更，请刷新后重试。');
  }

  function adminRequest(request, students = []) {
    return {
      id: request._id, type: request.type, status: request.status, openid: request.openid,
      createdAt: request.createdAt, updatedAt: request.updatedAt, studentId: request.studentId || '',
      ...(request.type === 'teacher' ? { teacher: request.teacher } : { student: request.student, parent: request.parent }),
      candidates: request.type === 'parent' && isEnrollmentActionable(request.status)
        ? students.filter((student) => student.active && (student._id === request.studentId
          || possibleChild(student, request.student, request.parent)))
          .map((student) => ({ ...studentSummary(student), school: student.school, age: student.age })) : [],
    };
  }

  async function listRequests(input = {}, reader = db) {
    const status = input.status ?? 'all';
    if (!['all', 'pending', 'handled'].includes(status)) fail('INVALID_INPUT', '请选择有效的审核状态。');
    const typeFilter = input.type || 'all';
    if (!['all', 'teacher', 'parent'].includes(typeFilter)) fail('INVALID_INPUT', '请选择有效的申请类型。');
    const search = text(input.search, '搜索内容', 120).toLocaleLowerCase();
    const requests = (await collectRecords(reader.collection(collections.enrollmentRequests)
      .orderBy('createdAt', 'desc').orderBy('_id', 'asc'))).filter(request => {
      if (typeFilter !== 'all' && request.type !== typeFilter) return false;
      if (!search) return true;
      const { teacher, student, parent } = request;
      const fields = request.type === 'teacher' ? [teacher?.name, teacher?.phone]
        : [student?.name, parent?.guardianName, parent?.guardian, parent?.contact1, parent?.contact2];
      return fields.some(value => String(value ?? '').toLocaleLowerCase().includes(search));
    });
    const pending = requests.filter((request) => isEnrollmentActionable(request.status));
    const handled = requests.filter((request) => !isEnrollmentActionable(request.status));
    const filtered = status === 'all' ? pending.concat(handled) : status === 'pending' ? pending : handled;
    const result = requestsPage(input) ? pageItems(filtered, input) : { items: filtered };
    const needStudents = input.includeCandidates !== false && result.items.some(({ type, status }) =>
      type === 'parent' && isEnrollmentActionable(status));
    const students = needStudents
      ? await collectRecords(reader.collection(collections.students).where({ active: true }))
      : [];
    return {
      ...result,
      items: result.items.map((request) => adminRequest(request, students)),
      statusCounts: { all: requests.length, pending: pending.length, handled: handled.length },
    };
  }

  async function activateTeacher(tx, request, account, draftId) {
    if (draftId != null && draftId !== '') {
      if (account) fail('CONFLICT', '该教师微信已绑定，无法合并预建档案。');
      if (typeof draftId !== 'string' || !teacherDraftPattern.test(draftId)) {
        fail('INVALID_INPUT', '请选择有效的教师档案。');
      }
      const draft = await getDocument(tx, collections.accounts, draftId);
      if (!isTeacherDraft(draft)) fail('CONFLICT', '教师档案已绑定或删除，请刷新审核列表。');
      const updatedAt = now();
      await setDocument(tx, collections.accounts, request.openid, {
        role: 'teacher', status: 'active', active: true, name: draft.name,
        phone: draft.phone || request.teacher.phone, createdAt: draft.createdAt, updatedAt, draftTeacherId: draftId,
      });
      await updateDocument(tx, collections.accounts, draftId, {
        status: 'archived', active: false, archivedAt: updatedAt, updatedAt, linkedOpenid: request.openid,
      });
    } else if (!account) {
      await setDocument(tx, collections.accounts, request.openid, {
        role: 'teacher', status: 'active', active: true, ...request.teacher, createdAt: now(),
      });
    }
    const result = newRequest(request, 'active');
    await setDocument(tx, collections.enrollmentRequests, request._id, result);
    return adminRequest(result);
  }

  async function resolveRequest(requestId, input, reviewerOpenid) {
    const resolve = async (tx) => {
      const decision = input?.decision;
      if (!['approve', 'reject', 'new'].includes(decision)) fail('INVALID_INPUT', '请选择审核结果。');
      const request = await scopedRequest(tx, requestId);
      if (!isEnrollmentActionable(request.status)) fail('CONFLICT', '这条申请已经处理。');
      if (decision === 'reject') {
        const result = newRequest(request, 'rejected', { studentId: '' });
        await setDocument(tx, collections.enrollmentRequests, request._id, result);
        return adminRequest(result);
      }
      const account = await getDocument(tx, collections.accounts, request.openid);
      activeAccountAllowed(account, request.type, { allowArchivedParent: request.status === 'pending' });
      if (request.type === 'teacher') {
        if (decision !== 'approve') fail('INVALID_INPUT', '教师申请仅支持启用或拒绝。');
        return activateTeacher(tx, request, account, input.teacherId);
      }
      if (decision === 'new') {
        const students = await collectRecords(tx.collection(collections.students).where({ active: true }));
        if (students.some((student) => sameChild(student, request.student))) {
          fail('CONFLICT', '已有相同资料的学生档案，请核对并关联。确认是另一位学生时，可先在学生管理中建档。');
        }
        const child = await createChild(tx, request);
        return adminRequest(await activateParent(tx, request, child));
      }
      const child = await getDocument(tx, collections.students, documentId(input.studentId));
      if (!child?.active || child.archivedAt != null) fail('NOT_FOUND', '找不到有效的学生档案。');
      return adminRequest(await activateParent(tx, request, child));
    };
    return reviewerOpenid === undefined ? db.runTransaction(resolve) : withReviewer(reviewerOpenid, resolve);
  }

  async function listStudentParents(studentId) {
    const student = await getDocument(db, collections.students, documentId(studentId));
    if (!student) fail('NOT_FOUND', '学生档案不存在。');
    return { items: await listLinksForStudent(db, student._id) };
  }

  async function unlinkParent(studentId, openid) {
    documentId(studentId);
    if (typeof openid !== 'string' || !openid || openid.length > 128) fail('INVALID_INPUT', '家长标识格式无效。');
    return db.runTransaction(async (tx) => {
      const key = parentLinkId(openid, studentId);
      const current = await getDocument(tx, collections.parentLinks, key);
      if (!current) fail('NOT_FOUND', '家长绑定不存在。');
      if (current.active) await updateDocument(tx, collections.parentLinks, key, { active: false, updatedAt: now() });
      // Also invalidate any previously approved request for the exact student. A fresh
      // administrator review is needed before this family can restore the connection.
      const requests = await collectRecords(tx.collection(collections.enrollmentRequests).where({ openid }));
      for (const request of requests) {
        if (request.status === 'approved' && request.studentId === studentId) {
          await updateDocument(tx, collections.enrollmentRequests, request._id, { status: 'rejected', updatedAt: now() });
        }
      }
      return { unlinked: true };
    });
  }

  return {
    inspect, submit, list, confirm, completeLegacyApprovals, codes, configureCode, listRequests, resolveRequest,
    listStudentParents, unlinkParent, withReviewer,
  };
}

module.exports = {
  createEnrollment, contacts, isActiveTeacher, isTeacherDraft, newTeacherDraftId, canReviewEnrollment, canManageFinance, canManageMealExpenses,
  linkedChildren, listLinksForStudent, parentLinkId, isEnrollmentActionable, activeTeacherIds,
};
