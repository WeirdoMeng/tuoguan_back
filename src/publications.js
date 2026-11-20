'use strict';

const { assetIds, day, documentId, fail, postType, requestId, text } = require('./validation');
const { collections, getDocument, newId, recordId, setDocument, updateDocument } = require('./business-database');

function weeklyMenuKey(value) {
  const weekStart = day(value);
  if (new Date(weekStart + 'T00:00:00Z').getUTCDay() !== 1) fail('INVALID_DATE', '请选择这一周的周一。');
  return { weekStart, id: recordId('weekly-menu', weekStart) };
}

function menuDays(value) {
  if (!Array.isArray(value) || value.length !== 5) fail('INVALID_INPUT', '请填写周一至周五的菜谱。');
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('INVALID_INPUT', '每日菜谱格式有误。');
    return {
      meat: text(item.meat, '荤菜', 200),
      vegetable: text(item.vegetable, '素菜', 200),
      soup: text(item.soup, '汤菜', 200),
    };
  });
}

function postFields(input, typeOnly) {
  return {
    type: typeOnly || postType(input.type),
    date: day(input.date),
    title: text(input.title, '动态标题', 60, true),
    note: text(input.note, '动态描述', 2000),
    assetIds: assetIds(input.assetIds),
  };
}

function postView(record, images) {
  return {
    id: record._id,
    type: record.type,
    title: record.title,
    date: record.date,
    note: record.note,
    images,
    createdAt: record.createdAt,
    revision: record.revision || 0,
  };
}

function imageReferences(type, record, ids = record.assetIds) {
  return { type, id: record._id, ids };
}

function createPublications({ media, now = Date.now, typeOnly }) {
  function requirePost(record, { allowArchived = false } = {}) {
    if (!record || (typeOnly && record.type !== typeOnly) || (!allowArchived && record.archivedAt != null)) {
      fail('NOT_FOUND', '这条动态不存在');
    }
    return record;
  }

  async function getMenu(reader, value) {
    return getDocument(reader, collections.weeklyMenus, weeklyMenuKey(value).id);
  }

  async function presentMenu(reader, record, openid, imageUrl) {
    if (!record) return null;
    const [images] = await media.read([imageReferences('weeklyMenu', record)], openid, { reader, imageUrl });
    return { weekStart: record.weekStart, days: record.days, revision: record.revision, images, image: images[0] || null };
  }

  async function saveMenu(tx, actor, input) {
    const { weekStart, id } = weeklyMenuKey(input.weekStart);
    const days = menuDays(input.days);
    if (!Number.isSafeInteger(input.revision) || input.revision < 0) fail('INVALID_INPUT', '菜谱版本无效，请重新打开。');
    const legacy = input.assetIds === undefined;
    const requestedIds = legacy && input.assetId != null && input.assetId !== ''
      ? [documentId(input.assetId)] : assetIds(input.assetIds);
    const previous = await getDocument(tx, collections.weeklyMenus, id);
    if ((previous?.revision || 0) !== input.revision) fail('MENU_CHANGED', '这周的菜谱已更新，请刷新后再保存。');
    // Older editors manage only the first image.
    const ids = legacy ? requestedIds.concat((previous?.assetIds || []).slice(1)
      .filter((photoId) => !requestedIds.includes(photoId))) : requestedIds;
    if (!ids.length && !days.some((item) => item.meat || item.vegetable || item.soup)) {
      fail('INVALID_INPUT', '请填写一道菜或上传菜谱图片。');
    }
    await media.claim(tx, actor, ids, 'weeklyMenu', id);
    const record = { weekStart, days, assetIds: ids, revision: input.revision + 1, updatedAt: now() };
    await setDocument(tx, collections.weeklyMenus, id, record);
    return { _id: id, ...record };
  }

  async function getPost(reader, id) {
    return requirePost(await getDocument(reader, collections.posts, documentId(id)));
  }

  async function presentPost(reader, record, openid, imageUrl) {
    const [images] = await media.read([imageReferences('post', record)], openid, { reader, imageUrl });
    return postView(record, images);
  }

  async function postPreviews(reader, records, openid, imageUrl) {
    const references = records.map((item) => imageReferences('post', item, item.assetIds?.slice(0, 1)));
    const firstImages = await media.read(references, openid, { reader, imageUrl });
    return records.map((item, index) => ({
      ...postView(item, firstImages[index]), photoCount: item.assetIds?.length || 0,
    }));
  }

  async function publishPost(tx, actor, input) {
    const fields = postFields(input, typeOnly);
    const retry = requestId(input.requestId);
    const admin = typeof actor.adminUsername === 'string';
    const identity = admin ? ['admin-meal-post', actor.adminUsername] : ['post', actor.openid];
    const id = retry ? recordId(...identity, retry) : newId();
    const existing = retry && await getDocument(tx, collections.posts, id);
    if (existing?.archivedAt != null) fail('NOT_FOUND', '这条动态已删除');
    if (existing) return requirePost(existing);
    await media.claim(tx, actor, fields.assetIds, 'post', id);
    const author = admin ? { authorAdminUsername: actor.adminUsername } : { authorOpenid: actor.openid };
    const data = { ...fields, ...author, createdAt: now() };
    await setDocument(tx, collections.posts, id, data);
    return { _id: id, ...data };
  }

  async function updatePost(tx, actor, idInput, input) {
    const id = documentId(idInput);
    const fields = postFields(input, typeOnly);
    const retry = requestId(input.requestId);
    const revision = input.revision;
    if (!Number.isSafeInteger(revision) || revision < 0) fail('INVALID_INPUT', '请重新打开动态后再编辑');
    const previous = await getPost(tx, id);
    const editor = typeof actor.adminUsername === 'string'
      ? { editorAdminUsername: actor.adminUsername, editorOpenid: null }
      : { editorOpenid: actor.openid, editorAdminUsername: null };
    if (retry && previous.editRequestId === retry
        && Object.entries(editor).every(([key, value]) => (previous[key] ?? null) === value)) return previous;
    if ((previous.revision || 0) !== revision) fail('CONFLICT', '这条动态已更新，请返回详情后重新编辑');
    await media.claim(tx, actor, fields.assetIds, 'post', id);
    const update = { ...fields, revision: revision + 1, updatedAt: now(), editRequestId: retry, ...editor };
    await updateDocument(tx, collections.posts, id, update);
    return { ...previous, ...update };
  }

  async function deletePost(tx, idInput) {
    const id = documentId(idInput);
    const previous = requirePost(await getDocument(tx, collections.posts, id), { allowArchived: true });
    if (previous.archivedAt == null) await updateDocument(tx, collections.posts, id, { archivedAt: now() });
    return { id };
  }

  return { getMenu, presentMenu, saveMenu, getPost, presentPost, postPreviews, publishPost, updatePost, deletePost };
}

module.exports = { createPublications };
