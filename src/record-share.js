'use strict';

const { collections, getDocument } = require('./business-database');
const { fail } = require('./validation');

const shareCollections = Object.freeze({
  post: collections.posts,
  weeklyMenu: collections.weeklyMenus,
  feedback: collections.days,
});
const idPattern = /^[a-f0-9]{32}$/;
const invalidShare = { code: 'NOT_FOUND', message: '这张卡片的链接有误。' };
const shareUnavailable = { code: 'SHARED_RECORD_UNAVAILABLE', message: '原内容已删除或当前不可查看。' };

function parseRecordShare(storage, token) {
  const parts = storage?.recordShares?.open(token);
  // Links created during the initial rollout also contain a record fingerprint.
  if (!Array.isArray(parts) || (parts.length !== 3 && parts.length !== 4)) return null;
  const [organizationId, type, id] = parts;
  if (typeof organizationId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(organizationId)
    || typeof type !== 'string' || !Object.hasOwn(shareCollections, type) || typeof id !== 'string' || !idPattern.test(id)) return null;
  return { organizationId, type, id };
}

function createRecordShare({ db, media, storage, organizationId, auditStudent = () => {} }) {
  function issue(type, id) {
    return storage.recordShares.seal([organizationId, type, id]);
  }

  async function load(reader, reference) {
    const record = await getDocument(reader, shareCollections[reference.type], reference.id);
    if (!record || record.archivedAt != null) fail(shareUnavailable.code, shareUnavailable.message);
    let studentName;
    if (reference.type === 'feedback') {
      const student = await getDocument(reader, collections.students, record.studentId);
      if (!student?.active || student.archivedAt != null) fail(shareUnavailable.code, shareUnavailable.message);
      studentName = student.name;
    }
    return { record, studentName };
  }

  function read(reference, token) {
    return db.runTransaction(async (reader) => {
      const { record, studentName } = await load(reader, reference);
      const { type } = reference;
      const [assets] = await media.read([{ type, id: reference.id, ids: record.assetIds }], null, {
        reader,
        imageUrl: (id) => storage.sharedMediaUrl(token, id),
        includeAttachments: type === 'feedback',
      });
      const images = assets.filter(item => !item.kind);
      if (type === 'post') return { type, title: record.title, date: record.date, note: record.note, images };
      if (type === 'weeklyMenu') {
        const days = record.days.map(day => ({ meat: day.meat, vegetable: day.vegetable, soup: day.soup }));
        return { type, title: '每周菜谱', weekStart: record.weekStart, days, images };
      }
      auditStudent(record.studentId);
      return {
        type, title: '作业完成反馈', studentName, date: record.date, note: record.note, status: record.status, images,
        media: assets.filter(item => item.kind !== 'file'),
        attachments: assets.filter(item => item.kind),
      };
    });
  }

  function readAsset(reference, id) {
    return db.runTransaction(async (reader) => {
      const { record } = await load(reader, reference);
      if (!idPattern.test(id) || !record.assetIds?.includes(id)) fail('NOT_FOUND', '此附件不在共享内容中。');
      const upload = await getDocument(reader, collections.uploads, id);
      if (upload?.state !== 'ready' || !upload.mime || upload.linkId !== reference.id || upload.linkType !== reference.type
          || (upload.attachment && reference.type !== 'feedback')) fail('NOT_FOUND', '此附件不在共享内容中。');
      const absolutePath = await storage.resolve({ organizationId, id });
      if (reference.type === 'feedback') auditStudent(record.studentId);
      return { absolutePath, mime: upload.mime, ...upload.attachment };
    });
  }

  return { issue, read, readAsset };
}

module.exports = { createRecordShare, parseRecordShare, invalidShare, shareUnavailable };
