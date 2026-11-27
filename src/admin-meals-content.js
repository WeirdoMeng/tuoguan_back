'use strict';

const express = require('express');
const multer = require('multer');
const { createMedia, mealUploadScope } = require('./media');
const { createPublications } = require('./publications');
const { collections, getDocument, newId, setDocument } = require('./business-database');
const { pageItems } = require('./pagination');
const { day, documentId, fail } = require('./validation');

function photoUrl(organizationId, photoId) {
  return '/admin-api/organizations/' + encodeURIComponent(organizationId) + '/meals/photos/' + photoId;
}

function createMealContentRouter({ store, mediaStorage, now = Date.now }) {
  const router = express.Router({ mergeParams: true });
  const json = express.json({ limit: '64kb' });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 + 1, files: 1, fields: 0, parts: 2 },
  }).single('file');

  function perform(req, operation) {
    const organizationId = req.params.id;
    const db = store.scope(organizationId);
    const media = createMedia({ storage: mediaStorage, db, organizationId });
    const publications = createPublications({ media, now, typeOnly: 'meal' });
    const actor = { adminUsername: req.admin.username };
    const imageUrl = id => photoUrl(organizationId, id);
    return db.runTransaction(tx => operation(tx, publications, actor, imageUrl), { activeOrganization: true });
  }

  function respond(operation) {
    return async (req, res) => {
      const data = await perform(req, (tx, publications, actor, imageUrl) =>
        operation(req, tx, publications, actor, imageUrl));
      return res.json({ ok: true, data });
    };
  }

  router.get('/weekly-menu', respond(async (req, tx, publications, _actor, imageUrl) => {
    const record = await publications.getMenu(tx, req.query.weekStart);
    return { menu: await publications.presentMenu(tx, record, undefined, imageUrl) };
  }));

  router.put('/weekly-menu', json, respond(async (req, tx, publications, actor, imageUrl) => {
    const fields = req.body || {};
    const record = await publications.saveMenu(tx, actor, { ...fields, assetIds: fields.assetIds === undefined ? [] : fields.assetIds });
    return { menu: await publications.presentMenu(tx, record, undefined, imageUrl) };
  }));

  router.get('/posts', respond(async (req, tx, publications, _actor, imageUrl) => {
    const { date, startDate, endDate } = req.query;
    const { and, gte, lte } = tx.command;
    const filters = [{ type: 'meal', archivedAt: null }];
    const start = startDate === undefined || startDate === '' ? '' : day(startDate);
    const end = endDate === undefined || endDate === '' ? '' : day(endDate);
    if (start && end && start > end) fail('INVALID_DATE', '起始日期不得晚于结束日期。');
    if (date !== undefined && date !== '') filters.push({ date: day(date) });
    if (start) filters.push({ date: gte(start) });
    if (end) filters.push({ date: lte(end) });
    const { data } = await tx.collection(collections.posts).where(and(filters))
      .orderBy('date', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc').get();
    const page = pageItems(data, req.query);
    return { ...page, items: await publications.postPreviews(tx, page.items, undefined, imageUrl) };
  }));

  router.get('/posts/:post', respond(async (req, tx, publications, _actor, imageUrl) => {
    const record = await publications.getPost(tx, req.params.post);
    return { post: await publications.presentPost(tx, record, undefined, imageUrl) };
  }));

  router.post('/posts', json, respond(async (req, tx, publications, actor, imageUrl) => {
    const record = await publications.publishPost(tx, actor, req.body || {});
    return { post: await publications.presentPost(tx, record, undefined, imageUrl) };
  }));

  router.patch('/posts/:post', json, respond(async (req, tx, publications, actor, imageUrl) => {
    const record = await publications.updatePost(tx, actor, req.params.post, req.body || {});
    return { post: await publications.presentPost(tx, record, undefined, imageUrl) };
  }));

  router.delete('/posts/:post', respond((req, tx, publications) => publications.deletePost(tx, req.params.post)));

  router.post('/photos', upload, async (req, res) => {
    if (!req.file) fail('INVALID_UPLOAD', '请选择要上传的图片。');
    if (!mediaStorage) fail('INVALID_UPLOAD', '当前服务未配置图片存储。');
    const id = newId();
    const reference = { organizationId: req.params.id, id };
    let stored = false;
    try {
      await perform(req, async (tx, _publications, actor) => {
        const { mime } = await mediaStorage.write({ ...reference, buffer: req.file.buffer });
        stored = true;
        await setDocument(tx, collections.uploads, id, {
          mime, state: 'ready', createdAt: now(), adminUpload: { username: actor.adminUsername, scope: mealUploadScope },
        });
      });
    } catch (error) {
      if (stored) await mediaStorage.remove(reference).catch(() => {});
      throw error;
    }
    return res.json({ ok: true, data: { id, url: photoUrl(req.params.id, id) } });
  });

  router.get('/photos/:photo', async (req, res, next) => {
    if (!mediaStorage) fail('NOT_FOUND', '照片不存在');
    const id = documentId(req.params.photo);
    const file = await perform(req, async (tx, _publications, actor) => {
      const row = await getDocument(tx, collections.uploads, id);
      if (!row || row.state !== 'ready' || !row.mime) fail('NOT_FOUND', '照片不存在');
      if (row.linkId) {
        const recordCollection = ({
          weeklyMenu: collections.weeklyMenus, post: collections.posts,
        })[row.linkType];
        const record = recordCollection && await getDocument(tx, recordCollection, row.linkId);
        const meal = row.linkType === 'weeklyMenu' || (record?.type === 'meal' && record.archivedAt == null);
        if (!meal || !record?.assetIds?.includes(id)) fail('NOT_FOUND', '照片不存在');
      } else if (row.adminUpload?.scope !== mealUploadScope || row.adminUpload.username !== actor.adminUsername) {
        fail('NOT_FOUND', '照片不存在');
      }
      const absolutePath = await mediaStorage.resolve({ organizationId: req.params.id, id });
      return { mime: row.mime, absolutePath };
    });
    res.type(file.mime).set('Referrer-Policy', 'no-referrer');
    return res.sendFile(file.absolutePath, { cacheControl: false, acceptRanges: false, lastModified: false }, error => {
      if (error) next(error);
    });
  });

  return router;
}

module.exports = { createMealContentRouter };
