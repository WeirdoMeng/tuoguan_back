'use strict';

const { collections, getDocument, newId, setDocument } = require('./business-database');
const { createHomework, feedbackId } = require('./homework');
const { createMedia } = require('./media');
const { day, documentId, fail } = require('./validation');

function canEdit(student) {
  return student.active === true && student.archivedAt == null;
}

function photoUrl(organizationId, studentId, date, id) {
  return '/admin-api/organizations/' + encodeURIComponent(organizationId) + '/students/' + studentId
    + '/homework/photos/' + id + '?date=' + date;
}

function createAdminHomework({ store, mediaStorage, now = Date.now }) {
  async function withStudent(organizationId, studentId, write, operation) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(organizationId)) fail('INVALID_INPUT', '请选择有效的机构');
    const organization = await store.findOrganization(organizationId);
    if (!organization) fail('NOT_FOUND', '机构不存在');
    const db = store.scope(organization.id);
    return db.runTransaction(async (tx) => {
      const student = await getDocument(tx, collections.students, documentId(studentId));
      if (!student) fail('NOT_FOUND', '学生不存在');
      if (write && !canEdit(student)) fail('CONFLICT', '该学生档案已停用或删除，只能查看历史作业。');
      const media = createMedia({ storage: mediaStorage, db: tx, organizationId });
      return operation(tx, student, createHomework({ media, now }));
    });
  }

  return {
    listDates: (organizationId, studentId, input) => withStudent(organizationId, studentId, false, (tx, student, homework) =>
      homework.listDates(tx, student._id, input)),

    getDay: (organizationId, studentId, input) => withStudent(organizationId, studentId, false, async (tx, student, homework) => {
      const date = day(input.date);
      const data = await homework.getDay(tx, {
        id: student._id, name: student.name, age: student.age, school: student.school, grade: student.grade,
      }, { date, page: input.page ?? 1, pageSize: input.pageSize ?? 10 }, {
        imageUrl: id => photoUrl(organizationId, studentId, date, id),
      });
      return { ...data, editable: canEdit(student) };
    }),

    saveFeedback: (organizationId, studentId, input, adminUsername) =>
      withStudent(organizationId, studentId, true, (tx, student, homework) =>
        homework.saveFeedback(tx, student._id, input || {}, { adminUsername })),

    async uploadPhoto(organizationId, studentId, dateInput, buffer, username) {
      let writtenPhoto;
      try {
        return await withStudent(organizationId, studentId, true, async (tx, student) => {
          const date = day(dateInput);
          const id = newId();
          const reference = { organizationId, id };
          const { mime } = await mediaStorage.write({ ...reference, buffer });
          writtenPhoto = reference;
          await setDocument(tx, collections.uploads, id, {
            mime, state: 'ready', createdAt: now(), adminUpload: { username, feedbackId: feedbackId(student._id, date) },
          });
          return { id, url: photoUrl(organizationId, studentId, date, id) };
        });
      } catch (error) {
        if (writtenPhoto) await mediaStorage.remove(writtenPhoto).catch(() => {});
        throw error;
      }
    },

    openPhoto: (organizationId, studentId, dateInput, id, username) =>
      withStudent(organizationId, studentId, false, async (tx, student) => {
        const date = day(dateInput);
        const photo = await getDocument(tx, collections.uploads, documentId(id));
        if (!photo || photo.state !== 'ready' || !photo.mime) fail('NOT_FOUND', '照片不存在');
        if (photo.linkId) {
          const collection = { assignment: collections.assignments, feedback: collections.days }[photo.linkType];
          const record = collection && await getDocument(tx, collection, photo.linkId);
          if (record?.studentId !== student._id || record.date !== date || record.archivedAt != null
              || !Array.isArray(record.assetIds) || !record.assetIds.includes(id)) {
            fail('NOT_FOUND', '照片不存在');
          }
        } else if (!canEdit(student) || photo.adminUpload?.username !== username
            || photo.adminUpload?.feedbackId !== feedbackId(student._id, date)) {
          fail('NOT_FOUND', '照片不存在');
        }
        return { absolutePath: await mediaStorage.resolve({ organizationId, id }), mime: photo.mime };
      }),
  };
}

module.exports = { createAdminHomework };
