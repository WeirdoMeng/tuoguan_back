'use strict';

const { collections, collectRecords, getDocument, newId, setDocument, updateDocument } = require('./business-database');
const {
  contacts, createEnrollment, isActiveTeacher, isEnrollmentActionable, isTeacherDraft, listLinksForStudent, newTeacherDraftId, activeTeacherIds,
} = require('./enrollment');
const { studentTeacherAssignment, studentTeacherIds } = require('./student-teachers');
const { documentId, fail, parentFields, phone, studentFields, text } = require('./validation');
const { pageItems } = require('./pagination');
const { openidPattern } = require('./wechat');

const organizationPattern = /^[A-Za-z0-9_-]{1,64}$/;
const profileKeys = ['name', 'age', 'school', 'grade', 'contact1', 'contact2', 'guardian', 'guardianName', 'relationship'];
const teacherStatuses = new Set(['active', 'disabled', 'archived']);

function form(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT', '请填写资料');
  return value;
}

function organizationId(value) {
  if (typeof value !== 'string' || !organizationPattern.test(value)) {
    fail('INVALID_INPUT', '机构编号应包含 1–64 位字母、数字、下划线或连字符');
  }
  return value;
}

function openid(value, label) {
  const result = text(value, label, 128, true);
  if (!openidPattern.test(result)) fail('INVALID_INPUT', label + '格式不正确');
  return result;
}

function activeValue(input, fallback) {
  if (!Object.hasOwn(input, 'active')) return fallback;
  if (typeof input.active !== 'boolean') fail('INVALID_INPUT', '启用状态格式不正确');
  return input.active;
}

function teacherProfile(input, requireName = false, requirePhone = false) {
  const profile = {};
  if (requireName || Object.hasOwn(input, 'name')) profile.name = text(input.name, '老师姓名', 30, true);
  if (requireName || requirePhone || Object.hasOwn(input, 'phone')) {
    profile.phone = phone(input.phone, '老师联系电话', requirePhone);
  }
  return profile;
}

function teacherStatus(record) {
  if (record.status === 'archived' || record.archivedAt) return 'archived';
  if (isTeacherDraft(record)) return 'unbound';
  return isActiveTeacher(record) ? 'active' : 'disabled';
}

function teacherStatusFrom(input, previous = 'active') {
  if (Object.hasOwn(input, 'status')) {
    if (previous === 'unbound' && input.status === 'unbound') return 'unbound';
    if (!teacherStatuses.has(input.status)) fail('INVALID_INPUT', '请选择有效的老师账号状态');
    return input.status;
  }
  if (!Object.hasOwn(input, 'active')) return previous;
  return activeValue(input) ? 'active' : 'disabled';
}

function teacherView(record, studentCount = 0) {
  const status = teacherStatus(record);
  return {
    openid: record._id,
    name: record.name || '',
    phone: record.phone || '',
    active: status === 'active',
    status,
    role: 'teacher',
    studentCount,
    canReviewEnrollment: record.canReviewEnrollment === true,
    canManageFinance: record.canManageFinance === true,
    canManageMealExpenses: record.canManageMealExpenses === true,
  };
}

function studentStatus(record) {
  if (record.archivedAt != null) return 'archived';
  return record.active === true ? 'active' : 'disabled';
}

function boundContact(bindingId, record) {
  return { bindingId, ...contacts(record) };
}

function studentView(record, teachers = [], boundParentContacts = []) {
  const status = studentStatus(record);
  const assigned = status === 'archived' ? [] : teachers.filter(teacher => teacher?.active)
    .map(({ openid, name }) => ({ openid, name }));
  return {
    id: record._id,
    name: record.name || '',
    age: record.age ?? null,
    school: record.school || '',
    grade: record.grade || '',
    ...contacts(record),
    teacherOpenid: assigned[0]?.openid || '',
    teacherName: assigned[0]?.name || '',
    teacherOpenids: assigned.map(teacher => teacher.openid),
    teachers: assigned,
    assignmentStatus: assigned.length ? 'assigned' : 'unassigned',
    active: status === 'active',
    status,
    boundParentCount: boundParentContacts.length,
    boundParentContacts,
  };
}

function organizationView({ id, code, name, teacherCount, studentCount }) {
  return { id, code, name, ...(teacherCount !== undefined ? { teacherCount, studentCount } : {}) };
}

function compareNames(left, right) {
  return left.name.localeCompare(right.name, 'zh-CN') ||
    (left.openid || left.id).localeCompare(right.openid || right.id);
}

function matchesSearch(values, search) {
  return !search || values.some(value => String(value ?? '').toLocaleLowerCase().includes(search));
}

function personnelCounts({ teachers, students, parents }) {
  return {
    teachers: teachers.filter(({ status }) => status !== 'archived').length,
    students: students.filter(({ status }) => status !== 'archived').length,
    parents: parents.length,
  };
}

function organizationRecordPage(detail, kind, input) {
  const search = text(input.search, '搜索内容', 120).toLocaleLowerCase();
  if (kind === 'parents') {
    const binding = input.binding || 'all';
    if (!['all', 'bound', 'unbound'].includes(binding)) fail('INVALID_INPUT', '请选择有效的家长绑定状态');
    const parents = detail.parents.filter(parent =>
      (binding === 'all' || (parent.students.length > 0) === (binding === 'bound')) &&
      matchesSearch([parent.guardianName, parent.guardian, parent.contact1, parent.contact2,
        ...parent.students.map(student => student.name)], search));
    return pageItems(parents, input);
  }
  if (kind !== 'teachers' && kind !== 'students') fail('INVALID_INPUT', '请选择有效的记录类别');
  const status = input.status === 'inactive' ? 'disabled' : input.status;
  const archiveMode = status === 'archived';
  const teacherMode = kind === 'teachers';
  const { assignment, teacherFilter } = input;
  if (!teacherMode && !archiveMode && assignment && !['all', 'assigned', 'unassigned'].includes(assignment)) {
    fail('INVALID_INPUT', '请选择有效的学生分配状态');
  }
  const records = detail[kind].filter(item => {
    if ((item.status === 'archived') !== archiveMode) return false;
    if (!archiveMode && status && status !== 'all' && item.status !== status) return false;
    if (teacherMode) return matchesSearch([item.name, item.phone, item.openid], search);
    if (!archiveMode) {
      if (assignment && assignment !== 'all' && item.assignmentStatus !== assignment) return false;
      if (teacherFilter && (teacherFilter === 'unassigned' ? item.teacherOpenids.length : !item.teacherOpenids.includes(teacherFilter))) {
        return false;
      }
    }
    return matchesSearch([item.name, item.school, item.grade], search) ||
      [item, ...item.boundParentContacts].some(contact => matchesSearch(
        [contact.guardianName, contact.relationship, contact.guardian, contact.contact1, contact.contact2], search));
  });
  return pageItems(records, input);
}

function teacherList(reader) {
  return collectRecords(reader.collection(collections.accounts).where({ role: 'teacher' }).orderBy('_id', 'asc'));
}

async function listOrganizationOptions(reader, kind, input) {
  if (kind !== 'teachers' && kind !== 'students') fail('INVALID_INPUT', '请选择有效的档案类别');
  const search = text(input.search, '搜索内容', 120).toLocaleLowerCase();
  const entries = kind === 'teachers'
    ? (await teacherList(reader)).map(record => teacherView(record)).filter(item => input.group === 'draft'
      ? item.status === 'unbound' : item.active)
    : (await collectRecords(reader.collection(collections.students).where({ active: true }).orderBy('_id', 'asc')))
      .filter(item => studentStatus(item) === 'active').map(record => studentView(record));
  entries.sort(compareNames);
  const page = pageItems(entries.filter(item => matchesSearch([item.name, item.phone, item.school, item.grade], search)), input);
  const selected = entries.find(item => (item.id || item.openid) === input.include);
  return { ...page, ...(selected ? { selected } : {}) };
}

function createAdminData(store, { now = Date.now, qrCode } = {}) {
  async function organizationFor(id) {
    const organization = await store.findOrganization(organizationId(id));
    if (!organization) fail('NOT_FOUND', '机构不存在');
    return organization;
  }

  async function inOrganization(id, operation) {
    const organization = await organizationFor(id);
    return store.scope(organization.id).runTransaction(operation);
  }

  async function enrollmentFor(id) {
    const organization = await organizationFor(id);
    return createEnrollment({ db: store.scope(organization.id), organization, qrCode, now });
  }

  async function lookupTeacher(tx, id) {
    if (!id) return null;
    const account = await getDocument(tx, collections.accounts, id);
    return account?.role === 'teacher' ? teacherView(account) : null;
  }

  function assignmentInput(data) {
    if (Object.hasOwn(data, 'teacherOpenids')) {
      if (!Array.isArray(data.teacherOpenids)) fail('INVALID_INPUT', '请选择负责老师名单');
      return [...new Set(data.teacherOpenids.map(id => openid(id, '负责老师 OpenID')))];
    }
    if (!Object.hasOwn(data, 'teacherOpenid')) return null;
    return data.teacherOpenid === null || data.teacherOpenid === '' ? [] : [openid(data.teacherOpenid, '负责老师 OpenID')];
  }

  async function assignedTeachers(tx, ids, validate = false) {
    const teachers = await Promise.all(ids.map(id => lookupTeacher(tx, id)));
    if (validate && teachers.some(teacher => !teacher?.active)) fail('INVALID_INPUT', '请选择本机构已启用的老师');
    return teachers;
  }

  function studentsForTeacher(tx, teacherOpenid) {
    return tx.collection(collections.students).where({ teacherOpenids: tx.command.includes(teacherOpenid) }).orderBy('_id', 'asc');
  }

  function parentLinks(tx, criteria = {}) {
    return tx.collection(collections.parentLinks).where({ ...criteria, active: true }).orderBy('_id', 'asc');
  }

  async function deactivateParentLinks(tx, criteria, updatedAt) {
    const links = await collectRecords(parentLinks(tx, criteria));
    for (const link of links) {
      await updateDocument(tx, collections.parentLinks, link._id, { active: false, updatedAt });
    }
    return links.length;
  }

  async function rejectRequests(tx, query, shouldReject, updatedAt) {
    const requests = await collectRecords(query.orderBy('_id', 'asc'));
    for (const request of requests) {
      if (shouldReject(request)) {
        await updateDocument(tx, collections.enrollmentRequests, request._id, { status: 'rejected', updatedAt });
      }
    }
  }

  return {
    async listOrganizations(allowedIds) {
      const organizations = await store.listOrganizations();
      return { items: organizations.filter(({ id }) => !allowedIds || allowedIds.includes(id)).map(organizationView) };
    },

    async createOrganization(input) {
      const data = form(input);
      try {
        const organization = await store.createOrganization({
          id: organizationId(data.id),
          name: text(data.name, '机构名称', 60, true),
        });
        return { organization: organizationView(organization) };
      } catch (error) {
        if (error.code === 'ORGANIZATION_EXISTS') fail('ALREADY_EXISTS', '机构编号已存在');
        throw error;
      }
    },

    async updateOrganization(id, input) {
      const data = form(input);
      const current = await organizationFor(id);
      if (Object.hasOwn(data, 'id') && data.id !== current.id && data.id !== current.code) {
        fail('FORBIDDEN', '机构编号创建后固定');
      }
      const organization = await store.renameOrganization(current.id, text(data.name, '机构名称', 60, true));
      if (!organization) fail('NOT_FOUND', '机构不存在');
      return { organization: organizationView(organization) };
    },

    async getOrganization(id, { loadRequests = true, requestCandidates = true } = {}) {
      const organization = await organizationFor(id);
      const db = store.scope(organization.id);
      return db.runTransaction(async (tx) => {
        const teacherAccounts = await teacherList(tx);
        const parentAccounts = await collectRecords(tx.collection(collections.accounts).where({ role: 'parent' }).orderBy('_id', 'asc'));
        const records = await collectRecords(tx.collection(collections.students).orderBy('_id', 'asc'));
        const links = await collectRecords(tx.collection(collections.parentLinks).orderBy('_id', 'asc'));
        const accountViews = teacherAccounts.filter((record) => !record.linkedOpenid).map((record) => teacherView(record)).sort(compareNames);
        const teachersById = new Map(accountViews.map((teacher) => [teacher.openid, teacher]));
        const studentsById = new Map(records.map((record) => [record._id, record]));
        const parentsById = new Map(parentAccounts.filter((account) => account.archivedAt == null).map((account) => [
          account._id, { id: account._id, contact: contacts(account.parentProfile), students: [], enabled: account.active !== false,
            hasCurrentContact: false, updatedAt: -1 },
        ]));
        const contactsByStudent = new Map();

        for (const link of links) {
          const parent = parentsById.get(link.parentOpenid);
          if (!parent) continue;
          const record = studentsById.get(link.studentId);
          const current = Boolean(parent.enabled && link.active && record && studentStatus(record) !== 'archived');
          const updatedAt = link.updatedAt || link.createdAt || 0;
          const contact = contacts(link);
          if (current === parent.hasCurrentContact ? updatedAt >= parent.updatedAt : current) {
            Object.assign(parent, { contact, hasCurrentContact: current, updatedAt });
          }
          if (current) {
            if (!contactsByStudent.has(record._id)) contactsByStudent.set(record._id, []);
            contactsByStudent.get(record._id).push(boundContact(link._id, contact));
            const { guardianName, relationship } = contact;
            parent.students.push({
              id: record._id, name: record.name || '', active: record.active === true,
              ...(guardianName ? { guardianName } : {}),
              ...(relationship ? { relationship } : {}),
            });
          }
        }

        const students = records.map((record) => {
          const teachers = studentTeacherIds(record).map(id => teachersById.get(id));
          if (record.active === true && studentStatus(record) !== 'archived') {
            for (const teacher of teachers) if (teacher?.active) teacher.studentCount++;
          }
          return studentView(record, teachers, contactsByStudent.get(record._id));
        }).sort(compareNames);
        const parents = [...parentsById.values()].map(({ updatedAt, enabled, hasCurrentContact, contact, ...parent }) =>
          ({ ...parent, ...contact })).sort((left, right) =>
          (left.guardianName || left.guardian).localeCompare(right.guardianName || right.guardian, 'zh-CN') ||
          left.id.localeCompare(right.id));
        const requests = loadRequests
          ? (await createEnrollment({ db: tx, organization, qrCode, now }).listRequests({ includeCandidates: requestCandidates })).items
          : [];
        return { organization: organizationView(organization), teachers: accountViews, students, parents, requests };
      });
    },

    async organizationSummary(id) {
      const { organization, teachers, students, parents, requests } = await this.getOrganization(id, { requestCandidates: false });
      return {
        organization,
        teachers: teachers.filter(({ active }) => active).map(({ openid, name, phone, active }) => ({ openid, name, phone, active })),
        counts: {
          ...personnelCounts({ teachers, students, parents }),
          requests: requests.filter(({ status }) => isEnrollmentActionable(status)).length,
          unassigned: students.filter(({ active, teacherOpenids }) => active && !teacherOpenids.length).length,
        },
      };
    },

    async organizationRecords(id, kind, input) {
      if (kind === 'requests') return (await enrollmentFor(id)).listRequests({ ...input, page: input.page ?? 1 });
      const detail = await this.getOrganization(id, { loadRequests: false });
      return { ...organizationRecordPage(detail, kind, input), counts: personnelCounts(detail) };
    },

    async organizationOptions(id, kind, input) {
      return inOrganization(id, (tx) => listOrganizationOptions(tx, kind, input));
    },

    async addTeacher(id, input) {
      const data = form(input);
      const draft = data.openid == null || data.openid === '';
      const accountId = draft ? newTeacherDraftId() : openid(data.openid, '老师 OpenID');
      const profile = teacherProfile(data, true, draft);
      const status = draft ? 'unbound' : teacherStatusFrom(data);
      return inOrganization(id, async (tx) => {
        const previous = await getDocument(tx, collections.accounts, accountId);
        if (previous?.role === 'parent') fail('FORBIDDEN', '该微信账号已经绑定为家长');
        if (previous) fail('ALREADY_EXISTS', '该微信账号已在本机构登记');
        const createdAt = now();
        const record = {
          ...profile, role: 'teacher', status, active: status === 'active', createdAt, updatedAt: createdAt,
          ...(status === 'archived' ? { archivedAt: createdAt } : {}),
        };
        await setDocument(tx, collections.accounts, accountId, record);
        return { teacher: teacherView({ ...record, _id: accountId }) };
      });
    },

    async updateTeacher(id, accountId, input) {
      accountId = openid(accountId, '老师 OpenID');
      const data = form(input);
      if (Object.hasOwn(data, 'openid') && openid(data.openid, '老师 OpenID') !== accountId) {
        fail('FORBIDDEN', '老师 OpenID 创建后固定');
      }
      const profile = teacherProfile(data);
      if (Object.hasOwn(data, 'canReviewEnrollment')) {
        if (typeof data.canReviewEnrollment !== 'boolean') fail('INVALID_INPUT', '登记审核权限格式不正确');
        profile.canReviewEnrollment = data.canReviewEnrollment;
      }
      if (Object.hasOwn(data, 'canManageFinance')) {
        if (typeof data.canManageFinance !== 'boolean') fail('INVALID_INPUT', '财务管理权限格式不正确');
        profile.canManageFinance = data.canManageFinance;
      }
      if (Object.hasOwn(data, 'canManageMealExpenses')) {
        if (typeof data.canManageMealExpenses !== 'boolean') fail('INVALID_INPUT', '餐食费用管理权限格式不正确');
        profile.canManageMealExpenses = data.canManageMealExpenses;
      }
      return inOrganization(id, async (tx) => {
        const previous = await getDocument(tx, collections.accounts, accountId);
        if (previous?.role !== 'teacher') fail('NOT_FOUND', '老师不存在');
        const previousStatus = teacherStatus(previous);
        const status = teacherStatusFrom(data, previousStatus);
        if (previousStatus === 'unbound' && !['unbound', 'archived'].includes(status)) {
          fail('CONFLICT', '教师扫码并审核绑定后才能启用');
        }
        if (previousStatus === 'archived') {
          if (status === 'archived' && !Object.keys(profile).length) {
            return { teacher: teacherView(previous), unassignedCount: 0 };
          }
          fail('CONFLICT', '该老师已删除，无法编辑');
        }
        const active = status === 'active';
        if (!active && (profile.canReviewEnrollment === true || profile.canManageFinance === true || profile.canManageMealExpenses === true)) {
          fail('CONFLICT', '请先启用该教师账号');
        }
        const updatedAt = now();
        const patch = {
          ...profile, status, active, updatedAt,
          archivedAt: status === 'archived' ? (previous.archivedAt ?? updatedAt) : null,
        };
        const assigned = await collectRecords(studentsForTeacher(tx, accountId));
        await updateDocument(tx, collections.accounts, accountId, patch);
        let unassignedCount = 0;
        if (!active) {
          for (const student of assigned) {
            const remaining = studentTeacherIds(student).filter(id => id !== accountId);
            await updateDocument(tx, collections.students, student._id, { ...studentTeacherAssignment(remaining), updatedAt });
            if (!remaining.length) unassignedCount++;
          }
        }
        return {
          teacher: teacherView({ ...previous, ...patch }, active ? assigned.filter((student) => student.active).length : 0),
          unassignedCount,
        };
      });
    },

    async addStudent(id, input) {
      const data = form(input);
      const profile = studentFields(data);
      const active = activeValue(data, true);
      const studentId = newId();
      const selection = assignmentInput(data);
      return inOrganization(id, async (tx) => {
        const ids = selection ?? await activeTeacherIds(tx);
        const teachers = await assignedTeachers(tx, ids, selection !== null);
        const createdAt = now();
        const record = {
          ...profile, ...studentTeacherAssignment(ids), active, createdAt, updatedAt: createdAt,
          ...(active ? {} : { removedAt: createdAt }),
        };
        await setDocument(tx, collections.students, studentId, record);
        return { student: studentView({ ...record, _id: studentId }, teachers) };
      });
    },

    async updateStudent(id, studentId, input) {
      studentId = documentId(studentId);
      const data = form(input);
      const selection = assignmentInput(data);
      return inOrganization(id, async (tx) => {
        const previous = await getDocument(tx, collections.students, studentId);
        if (!previous) fail('NOT_FOUND', '学生不存在');
        if (studentStatus(previous) === 'archived') fail('CONFLICT', '该学生已删除，无法编辑');
        const changes = Object.fromEntries(profileKeys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
        const profile = Object.keys(changes).length ? studentFields(changes, previous) : {};
        const active = activeValue(data, previous.active === true);
        const teachers = await assignedTeachers(tx, selection ?? studentTeacherIds(previous), selection !== null);
        const updatedAt = now();
        const patch = { ...profile, active, updatedAt, ...(selection === null ? {} : studentTeacherAssignment(selection)) };
        if (active !== (previous.active === true)) patch.removedAt = active ? null : updatedAt;
        const parents = await listLinksForStudent(tx, studentId);
        const edits = data.boundParentContacts === undefined ? [] : data.boundParentContacts;
        if (!Array.isArray(edits)) fail('INVALID_INPUT', '家长联系资料格式不正确');
        const parentsByBinding = new Map(parents.map(parent => [parent.bindingId, parent]));
        const contactEdits = new Map(edits.map(item => {
          const { bindingId, guardianName, relationship, contact1, contact2 } = form(item);
          documentId(bindingId);
          if (!parentsByBinding.has(bindingId)) fail('CONFLICT', '家长绑定已变更，请刷新学生档案后重试。');
          return [bindingId, parentFields({ guardianName, relationship, contact1, contact2 })];
        }));
        if (contactEdits.size !== edits.length) fail('INVALID_INPUT', '同一位家长的联系资料只能提交一次');
        for (const [bindingId, details] of contactEdits) {
          await updateDocument(tx, collections.parentLinks, bindingId, { ...details, updatedAt });
        }
        await updateDocument(tx, collections.students, studentId, patch);
        return { student: studentView({ ...previous, ...patch }, teachers, parents.map(parent =>
          boundContact(parent.bindingId, { ...parent, ...contactEdits.get(parent.bindingId) }))) };
      });
    },

    async deleteStudent(id, studentId) {
      studentId = documentId(studentId);
      return inOrganization(id, async (tx) => {
        const previous = await getDocument(tx, collections.students, studentId);
        if (!previous) fail('NOT_FOUND', '学生不存在');
        if (studentStatus(previous) === 'archived') return { student: studentView(previous) };
        const updatedAt = now();
        const patch = { active: false, archivedAt: updatedAt, removedAt: previous.removedAt ?? updatedAt, updatedAt };
        await updateDocument(tx, collections.students, studentId, patch);
        await deactivateParentLinks(tx, { studentId }, updatedAt);
        await rejectRequests(tx, tx.collection(collections.enrollmentRequests),
          (request) => request.type === 'parent' && request.status === 'approved' && request.studentId === studentId, updatedAt);
        return { student: studentView({ ...previous, ...patch }) };
      });
    },

    async assignStudents(id, input) {
      const data = form(input);
      if (!Array.isArray(data.studentIds) || !data.studentIds.length) fail('INVALID_INPUT', '请选择需要分配的学生');
      const studentIds = [...new Set(data.studentIds.map(documentId))];
      const selection = assignmentInput(data);
      if (selection === null) fail('INVALID_INPUT', '请选择负责老师名单');
      return inOrganization(id, async (tx) => {
        await assignedTeachers(tx, selection, true);
        const updatedAt = now();
        for (const studentId of studentIds) {
          const student = await getDocument(tx, collections.students, studentId);
          if (!student?.active) fail('NOT_FOUND', '所选学生已停用或不存在，请刷新后重试');
          await updateDocument(tx, collections.students, studentId, { ...studentTeacherAssignment(selection), updatedAt });
        }
        return { updatedCount: studentIds.length };
      });
    },

    async enrollmentCodes(id) {
      return (await enrollmentFor(id)).codes();
    },

    async configureEnrollmentCode(id, type, input) {
      const data = form(input);
      const { operation, version } = data;
      return (await enrollmentFor(id)).configureCode(type, { operation, envVersion: version || data.envVersion });
    },

    async resolveEnrollmentRequest(id, requestId, input) {
      return (await enrollmentFor(id)).resolveRequest(documentId(requestId), form(input));
    },

    async unlinkParent(id, studentId, parentId) {
      return (await enrollmentFor(id)).unlinkParent(documentId(studentId), openid(parentId, '家长标识'));
    },

    async deleteParent(id, parentId) {
      parentId = openid(parentId, '家长标识');
      return inOrganization(id, async (tx) => {
        const previous = await getDocument(tx, collections.accounts, parentId);
        if (previous?.role !== 'parent') fail('NOT_FOUND', '家长不存在');
        if (previous.archivedAt != null) return { removed: true, unlinkedCount: 0 };
        const updatedAt = now();
        await updateDocument(tx, collections.accounts, parentId, { active: false, archivedAt: updatedAt, updatedAt });
        const unlinkedCount = await deactivateParentLinks(tx, { parentOpenid: parentId }, updatedAt);
        await rejectRequests(tx, tx.collection(collections.enrollmentRequests).where({ openid: parentId }),
          (request) => request.type === 'parent' && ['pending', 'approved'].includes(request.status), updatedAt);
        return { removed: true, unlinkedCount };
      });
    },
  };
}

module.exports = { createAdminData, listOrganizationOptions };
