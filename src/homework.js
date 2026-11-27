'use strict';

const { collections, collectRecords, getDocument, recordId, setDocument } = require('./business-database');
const { pageItems, requestsPage } = require('./pagination');
const { assetIds, day, documentId, fail, text } = require('./validation');

function feedbackId(studentId, date) {
  return recordId('day', studentId, date);
}

function createHomework({ media, now = Date.now }) {
  async function getDay(reader, student, input, photoContext) {
    const date = day(input.date);
    const query = reader.collection(collections.assignments).where({ studentId: student.id, date, archivedAt: null })
      .orderBy('createdAt', 'asc').orderBy('_id', 'asc');
    const mode = input.section;
    let rows = [];
    let hasAssignments = false;
    if (mode === 'summary') {
      hasAssignments = Boolean((await query.limit(1).get()).data.length);
    } else if (input.assignmentId !== undefined) {
      const selected = await getDocument(reader, collections.assignments, documentId(input.assignmentId));
      if (selected?.studentId === student.id && selected.date === date && selected.archivedAt == null) rows = [selected];
    } else if (mode !== 'feedback') {
      rows = await collectRecords(query);
    }
    const { items: assignments, ...paging } = requestsPage(input) ? pageItems(rows, input) : { items: rows };
    const completion = mode !== 'assignments'
      ? await getDocument(reader, collections.days, feedbackId(student.id, date)) : null;
    const references = assignments.map(item => ({ type: 'assignment', id: item._id, ids: item.assetIds }));
    if (completion) references.push({ type: 'feedback', id: completion._id, ids: completion.assetIds });
    const images = await media.read(references, photoContext.openid, { reader, imageUrl: photoContext.imageUrl });
    return {
      date,
      student,
      ...paging,
      ...(mode === 'summary' ? { hasAssignments } : {}),
      assignments: assignments.map((item, index) => ({
        id: item._id, note: item.note, images: images[index], createdAt: item.createdAt,
        ...(photoContext.canEditAssignments && item.authorOpenid === photoContext.openid
          ? { canEdit: true, revision: item.revision ?? 0 } : {}),
      })),
      feedback: completion ? {
        status: completion.status, note: completion.note, images: images[assignments.length], updatedAt: completion.updatedAt,
      } : null,
    };
  }

  async function listDates(reader, studentId, input) {
    const start = day(input.start);
    const end = day(input.end);
    if (start > end) fail('INVALID_DATE', '结束日期不能早于开始日期。');
    if (Date.parse(end) - Date.parse(start) >= 42 * 86400000) {
      fail('INVALID_DATE', '请选择最多 42 天的作业日期范围。');
    }
    const { command } = reader;
    const range = [{ studentId }, { date: command.gte(start) }, { date: command.lte(end) }];
    const readDates = (collection, filters) => collectRecords(reader.collection(collection)
      .where(command.and(filters)).orderBy('date', 'asc').orderBy('_id', 'asc'));
    const [assignments, feedback] = await Promise.all([
      readDates(collections.assignments, [...range, { archivedAt: null }]), readDates(collections.days, range),
    ]);
    const feedbackDates = [...new Set(feedback.map(({ date }) => date))];
    const dates = [...new Set([...assignments.map(({ date }) => date), ...feedbackDates])].sort();
    return { dates, feedbackDates };
  }

  async function saveFeedback(tx, studentId, input, actor) {
    const date = day(input.date);
    if (input.status !== 'done' && input.status !== 'pending') fail('INVALID_INPUT', '请选择整体完成情况');
    const note = text(input.note, '老师反馈', 2000);
    const ids = assetIds(input.assetIds);
    const id = feedbackId(studentId, date);
    const previous = await getDocument(tx, collections.days, id);
    await media.claim(tx, actor, ids, 'feedback', id);
    const updatedAt = now();
    const author = actor.adminUsername ? { authorAdminUsername: actor.adminUsername } : { authorOpenid: actor.openid };
    await setDocument(tx, collections.days, id, {
      studentId, date, status: input.status, note, assetIds: ids, ...author,
      createdAt: previous ? previous.createdAt : updatedAt, updatedAt,
    });
    return { id };
  }

  return { getDay, listDates, saveFeedback };
}

module.exports = { createHomework, feedbackId };
