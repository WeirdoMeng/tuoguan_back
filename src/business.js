'use strict';

const {
  BusinessError, fail, text, parentFields, childFields, day, documentId, assetIds, requestId, postType,
} = require('./validation');
const {
  collections, newId, recordId, getDocument, setDocument, updateDocument, collectRecords,
} = require('./business-database');
const { createMedia } = require('./media');
const { createHomework } = require('./homework');
const { createPublications } = require('./publications');
const { readToolSettings, listVisibleTools, isToolIcon, canViewToolIcon, photoSolvingKey, handwritingEraseKey } = require('./tools');
const { checkPhotoSolvingSubmission, photoSolvingAllowance } = require('./photo-solving-allowance');
const { pageItems, requestsPage } = require('./pagination');
const { listOrganizationOptions } = require('./admin-data');
const {
  createEnrollment, isActiveTeacher, linkedChildren, listLinksForStudent, contacts, parentLinkId, canReviewEnrollment, canManageFinance, canManageMealExpenses,
} = require('./enrollment');

function publicStudent(record, details) {
  if (!record) return null;
  return {
    id: record._id,
    name: record.name,
    age: record.age,
    school: record.school,
    grade: record.grade,
    ...contacts(details || record),
  };
}

function staff(actor) {
  if (actor.role !== 'teacher') {
    fail('FORBIDDEN', '此操作仅向老师开放');
  }
}

function member(actor) {
  if (actor.role === 'guest') fail('NOT_BOUND', '请先扫描二维码完成绑定');
}

function cursorFor(record) {
  return Buffer.from(JSON.stringify([record.type, record.date, record.createdAt, record._id])).toString('base64url');
}

function parseCursor(cursor, type) {
  if (cursor === undefined || cursor === null || cursor === '') return null;
  try {
    if (typeof cursor !== 'string' || !/^[a-zA-Z0-9_-]{1,150}$/.test(cursor)) throw new Error();
    const values = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(values) || values.length !== 4 || values[0] !== type ||
        !Number.isSafeInteger(values[2]) || values[2] < 0) throw new Error();
    return { date: day(values[1]), createdAt: values[2], id: documentId(values[3]) };
  } catch {
    fail('INVALID_CURSOR', '列表已更新，请刷新后重试');
  }
}

function createBusiness({ db, organization, qrCode, mediaStorage, now = Date.now, onError }) {
  const publicOrganization = { id: organization.id, name: organization.name };
  const media = createMedia({ storage: mediaStorage, db, organizationId: organization.id });
  const enrollment = createEnrollment({ db, organization, qrCode, now });
  const homework = createHomework({ media, now });
  const publications = createPublications({ media, now });

  async function actorFor(reader, openid) {
    const account = await getDocument(reader, collections.accounts, openid);
    if (isActiveTeacher(account)) return { openid, role: 'teacher', students: [], teacher: account };
    const students = account?.role === 'parent' ? await linkedChildren(reader, openid, account) : [];
    return { openid, role: students.length ? 'parent' : 'guest', students };
  }

  async function session(actor) {
    const students = actor.students.map(({ student, link }) => publicStudent(student, link));
    return {
      role: actor.role, students, student: students[0] || null,
      organization: actor.role === 'guest' ? null : publicOrganization,
      ...(actor.role !== 'guest' ? { toolsEnabled: (await readToolSettings(db)).enabled === true } : {}),
      ...(actor.teacher ? { teacher: {
        name: actor.teacher.name || '', phone: actor.teacher.phone || '',
        canReviewEnrollment: canReviewEnrollment(actor.teacher), canManageFinance: canManageFinance(actor.teacher),
        canManageMealExpenses: canManageMealExpenses(actor.teacher),
      } } : {}),
    };
  }

  async function scopedStudent(reader, actor, id) {
    if (actor.role === 'parent') {
      if (!id && actor.students.length !== 1) fail('INVALID_INPUT', '请选择要查看的孩子。');
      const studentId = id ? documentId(id) : actor.students[0].student._id;
      const child = actor.students.find(({ student }) => student._id === studentId);
      if (!child) fail('FORBIDDEN', '只能查看已绑定孩子的资料');
      return child.student;
    }
    staff(actor);
    const student = await getDocument(reader, collections.students, documentId(id));
    if (!student?.active || student.teacherOpenid !== actor.openid) {
      fail('FORBIDDEN', '学生不存在或没有操作权限');
    }
    return student;
  }

  function studentDetails(actor, student) {
    const link = actor.students.find((child) => child.student._id === student._id)?.link;
    return publicStudent(student, link);
  }

  function withTeacher(actor, operation) {
    staff(actor);
    return db.runTransaction(async (tx) => {
      const current = await actorFor(tx, actor.openid);
      staff(current);
      return operation(tx, current);
    });
  }

  const handlers = {
    getSession: session,

    getBannerSettings: (actor) => db.runTransaction(async (tx) => {
      member(await actorFor(tx, actor.openid));
      const { banners, adsEnabled } = await readToolSettings(tx);
      return { banners: adsEnabled ? banners : Object.fromEntries(Object.keys(banners).map(key => [key, false])) };
    }),

    listTools: (actor) => db.runTransaction(async (tx) => {
      const current = await actorFor(tx, actor.openid);
      member(current);
      return listVisibleTools(tx, current.role, id => media.sign(id, current.openid));
    }),

    listLinkedStudents: async (actor, input) => {
      if (actor.role !== 'parent') fail('FORBIDDEN', '仅绑定家长可以查看孩子资料');
      const result = pageItems(actor.students, input);
      return { ...result, items: result.items.map(({ student, link }) => publicStudent(student, link)) };
    },

    listStudents: async (actor, input) => {
      staff(actor);
      const criteria = { active: true, teacherOpenid: actor.openid };
      const students = await collectRecords(db.collection(collections.students).where(criteria).orderBy('_id', 'asc'));
      students.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN') || left._id.localeCompare(right._id));
      const query = text(input.query, '学生姓名', 60).toLowerCase();
      const matching = query ? students.filter(student => student.name.toLowerCase().includes(query)) : students;
      if (!requestsPage(input)) {
        return { items: matching.map(student => publicStudent(student)) };
      }
      const selected = input.selectedStudentId && students.find(student => student._id === input.selectedStudentId);
      const result = pageItems(matching, input);
      return {
        ...result,
        items: result.items.map(student => publicStudent(student)),
        ...(input.selectedStudentId ? { selectedStudent: publicStudent(selected) } : {}),
      };
    },

    getStudent: async (actor, input) => {
      member(actor);
      return { student: studentDetails(actor, await scopedStudent(db, actor, input.studentId)) };
    },

    listStudentParents: async (actor, input) => {
      staff(actor);
      const student = await scopedStudent(db, actor, input.studentId);
      const parents = await listLinksForStudent(db, student._id);
      const contact = parents.length ? null : contacts(student);
      if (!requestsPage(input)) return { items: parents.map(contacts), contact };
      const result = pageItems(parents, input);
      return { ...result, items: result.items.map(contacts), contact };
    },

    saveProfile: async (actor, input) => {
      if (actor.role !== 'parent') fail('FORBIDDEN', '仅绑定家长可以编辑资料');
      const family = parentFields(input.parent || input.student);
      const child = input.parent ? input.student : undefined;
      if (child !== undefined && (!child || typeof child !== 'object' || Array.isArray(child))) {
        fail('INVALID_INPUT', '请填写孩子资料');
      }
      return db.runTransaction(async (tx) => {
        const current = await actorFor(tx, actor.openid);
        if (current.role !== 'parent') fail('NOT_BOUND', '家长绑定已变更，请重新打开小程序');
        const student = await scopedStudent(tx, current, input.studentId);
        const link = current.students.find(({ student: child }) => child._id === student._id).link;
        const updatedAt = now();
        let profile = student;
        if (child && ['name', 'age', 'school', 'grade'].some(key => Object.hasOwn(child, key))) {
          const details = childFields({ ...student, ...child }, !Object.hasOwn(child, 'grade'));
          await updateDocument(tx, collections.students, student._id, { ...details, updatedAt });
          profile = { ...student, ...details };
        }
        await updateDocument(tx, collections.parentLinks, parentLinkId(current.openid, student._id), {
          ...family, updatedAt,
        });
        return { student: publicStudent(profile, { ...link, ...family }) };
      });
    },

    enrollmentInspect: (actor, input) => enrollment.inspect(actor.openid, input),
    enrollmentSubmit: (actor, input) => enrollment.submit(actor.openid, input),
    enrollmentList: async (actor) => ({ items: await enrollment.list(actor.openid) }),
    enrollmentConfirm: async (actor, input) => {
      await enrollment.confirm(actor.openid, input.requestId);
      return session(await actorFor(db, actor.openid));
    },

    listEnrollmentRequests: (actor, input) => enrollment.withReviewer(actor.openid, (tx) =>
      enrollment.listRequests({ page: input.page ?? 1, pageSize: input.pageSize }, tx)),

    listEnrollmentOptions: (actor, input) => enrollment.withReviewer(actor.openid, async (tx) => {
      const result = await listOrganizationOptions(tx, input.kind, { ...input, group: 'draft' });
      const toOption = input.kind === 'teachers'
        ? ({ openid, name, phone, status }) => ({ openid, name, phone, status })
        : ({ id, name, age, grade, school }) => ({ id, name, age, grade, school });
      const { items, selected, ...pagination } = result;
      return { ...pagination, items: items.map(toOption), ...(selected ? { selected: toOption(selected) } : {}) };
    }),

    resolveEnrollmentRequest: (actor, input) => enrollment.resolveRequest(input.requestId, input, actor.openid),

    getDay: async (actor, input) => {
      member(actor);
      const student = await scopedStudent(db, actor, input.studentId);
      return homework.getDay(db, studentDetails(actor, student), input, { openid: actor.openid });
    },

    listAssignmentDates: async (actor, input) => {
      member(actor);
      const student = await scopedStudent(db, actor, input.studentId);
      return homework.listDates(db, student._id, input);
    },

    addAssignment: async (actor, input) => {
      if (actor.role !== 'parent') fail('FORBIDDEN', '仅绑定家长可以上传作业');
      const date = day(input.date);
      const note = text(input.note, '作业说明', 2000);
      const ids = assetIds(input.assetIds);
      const retry = requestId(input.requestId);
      if (!note && !ids.length) fail('INVALID_INPUT', '请填写作业说明或添加照片');
      return db.runTransaction(async (tx) => {
        const current = await actorFor(tx, actor.openid);
        if (current.role !== 'parent') fail('NOT_BOUND', '家长绑定已变更，请重新打开小程序');
        const student = await scopedStudent(tx, current, input.studentId);
        const id = retry ? recordId('assignment', current.openid, student._id, date, retry) : newId();
        const existing = retry && await getDocument(tx, collections.assignments, id);
        if (existing) return { id };
        await media.claim(tx, current, ids, 'assignment', id);
        await setDocument(tx, collections.assignments, id, {
          studentId: student._id, date, note, assetIds: ids,
          authorOpenid: current.openid, createdAt: now(),
        });
        return { id };
      });
    },

    saveFeedback: async (actor, input) => {
      staff(actor);
      return db.runTransaction(async (tx) => {
        const current = await actorFor(tx, actor.openid);
        staff(current);
        const student = await scopedStudent(tx, current, input.studentId);
        return homework.saveFeedback(tx, student._id, input, current);
      });
    },

    getWeeklyMenu: async (actor, input) => {
      member(actor);
      const record = await publications.getMenu(db, input.weekStart);
      return { menu: await publications.presentMenu(db, record, actor.openid) };
    },

    saveWeeklyMenu: async (actor, input) => {
      const record = await withTeacher(actor, (tx, current) => publications.saveMenu(tx, current, input));
      return { menu: await publications.presentMenu(db, record, actor.openid) };
    },

    listPosts: async (actor, input) => {
      member(actor);
      const type = postType(input.type);
      const cursor = parseCursor(input.cursor, type);
      const requested = Number(input.limit);
      const limit = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 20) : 10;
      const command = db.command;
      const visible = { type, archivedAt: null };
      const criteria = cursor ? command.and([visible, command.or([
        { date: command.lt(cursor.date) },
        { date: cursor.date, createdAt: command.lt(cursor.createdAt) },
        { date: cursor.date, createdAt: cursor.createdAt, _id: command.lt(cursor.id) },
      ])]) : visible;
      const response = await db.collection(collections.posts).where(criteria)
        .orderBy('date', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc').limit(limit + 1).get();
      const records = response.data.slice(0, limit);
      return {
        items: await publications.postPreviews(db, records, actor.openid),
        nextCursor: response.data.length > limit ? cursorFor(records[records.length - 1]) : null,
      };
    },

    getPost: async (actor, input) => {
      member(actor);
      const record = await publications.getPost(db, input.id);
      return { post: await publications.presentPost(db, record, actor.openid) };
    },

    publishPost: async (actor, input) => {
      const record = await withTeacher(actor, (tx, current) => publications.publishPost(tx, current, input));
      return { post: await publications.presentPost(db, record, actor.openid) };
    },

    updatePost: async (actor, input) => {
      const record = await withTeacher(actor, (tx, current) => publications.updatePost(tx, current, input.id, input));
      return { post: await publications.presentPost(db, record, actor.openid) };
    },

    deletePost: (actor, input) => withTeacher(actor, (tx) => publications.deletePost(tx, input.id)),
  };

  function trustedIdentity(openid) {
    if (typeof openid !== 'string' || !openid || openid.length > 128 || openid.trim() !== openid) {
      fail('UNAUTHENTICATED', '请从微信小程序打开后重试');
    }
  }

  async function response(action, operation) {
    try {
      return { ok: true, data: await operation() };
    } catch (error) {
      if (error instanceof BusinessError) {
        return { ok: false, error: { code: error.code, message: error.message } };
      }
      const code = String(error && error.code || '');
      // Keep names, identities, request bodies, and private photo tickets out of logs.
      if (typeof onError === 'function') {
        onError({ action, code: /^[\w-]{1,64}$/.test(code) ? code : 'unknown' });
      }
      return { ok: false, error: { code: 'INTERNAL', message: '服务暂不可用，请稍后重试' } };
    }
  }

  function execute(input, openid) {
    const action = input && input.action;
    const supported = typeof action === 'string' && Object.prototype.hasOwnProperty.call(handlers, action);
    return response(supported ? action : 'unknown', async () => {
      if (!supported) fail('UNKNOWN_ACTION', '暂不支持此操作');
      trustedIdentity(openid);
      return handlers[action](await actorFor(db, openid), input);
    });
  }

  function photoSolvingAccess({ operation, categoryId, submissionId, toolKey = photoSolvingKey }, openid, assertAvailable) {
    return response('photoSolvingAccess', async () => {
      trustedIdentity(openid);
      if (operation !== 'cut') checkPhotoSolvingSubmission(submissionId, operation);
      const erasing = toolKey === handwritingEraseKey;
      return db.runTransaction(async (tx) => {
        const actor = await actorFor(tx, openid);
        member(actor);
        const catalog = await listVisibleTools(tx, actor.role, () => '');
        const tool = catalog.categories.find(category => category.id === categoryId)?.tools.find(item => item.key === toolKey);
        if (!catalog.enabled || !tool) fail('FORBIDDEN', erasing ? '当前账号无法使用试卷手写擦除。' : '当前账号无法使用拍照解题。');
        if (operation === 'cut') return;
        if (operation === 'prepare') await assertAvailable?.();
        return photoSolvingAllowance(erasing ? tx.handwritingEraseUsage : tx.photoSolvingUsage, {
          actor, tool, organizationId: organization.id, categoryId, submissionId, operation, time: now(),
        });
      });
    });
  }

  function upload(buffer, openid) {
    return response('upload', async () => {
      trustedIdentity(openid);
      member(await actorFor(db, openid));
      const id = newId();
      const reference = { organizationId: organization.id, id };
      const { mime } = await mediaStorage.write({ ...reference, buffer });
      try {
        await db.runTransaction(async (tx) => {
          const current = await actorFor(tx, openid);
          member(current);
          await setDocument(tx, collections.uploads, id, {
            ownerOpenid: current.openid, mime, state: 'ready', createdAt: now(),
          });
        });
      } catch (error) {
        await mediaStorage.remove(reference).catch(() => {});
        throw error;
      }
      return { id, url: media.sign(id, openid) };
    });
  }

  function openMedia(id, openid) {
    return response('openMedia', async () => {
      trustedIdentity(openid);
      documentId(id);
      return db.runTransaction(async (tx) => {
        const actor = await actorFor(tx, openid);
        member(actor);
        const toolIcon = await tx.getPlatformToolIcon(id);
        if (toolIcon) {
          if (!(await canViewToolIcon(tx, actor.role, id))) fail('NOT_FOUND', '工具图标不存在');
          return { absolutePath: await mediaStorage.resolve(toolIcon), mime: toolIcon.mime };
        }

        const photo = await getDocument(tx, collections.uploads, id);
        if (!photo || photo.state !== 'ready' || !photo.mime || isToolIcon(photo)) fail('NOT_FOUND', '照片不存在');
        if (!photo.linkId) {
          if (photo.ownerOpenid !== openid) fail('FORBIDDEN', '没有查看这张照片的权限');
        } else {
          const collection = {
            assignment: collections.assignments,
            feedback: collections.days,
            post: collections.posts,
            weeklyMenu: collections.weeklyMenus,
          }[photo.linkType];
          const record = collection && await getDocument(tx, collection, photo.linkId);
          if (!record || (photo.linkType === 'post' && record.archivedAt != null)
              || !Array.isArray(record.assetIds) || !record.assetIds.includes(id)) {
            fail('NOT_FOUND', '照片不存在');
          }
          if (photo.linkType === 'assignment' || photo.linkType === 'feedback') await scopedStudent(tx, actor, record.studentId);
        }
        const absolutePath = await mediaStorage.resolve({ organizationId: organization.id, id });
        return { absolutePath, mime: photo.mime };
      });
    });
  }

  return { execute, photoSolvingAccess, upload, openMedia };
}

module.exports = { createBusiness };
