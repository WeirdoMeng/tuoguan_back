'use strict';

const express = require('express');
const multer = require('multer');
const { createStoryLibrary, storyKey, maxStoryAudioBytes } = require('./story-library');
const { readToolSettings } = require('./tools');
const { BusinessError, fail } = require('./validation');

function success(res, data) {
  return res.json({ ok: true, data });
}

function sendAsset(res, next, { absolutePath, mime }) {
  res.type(mime);
  return res.sendFile(absolutePath, { cacheControl: false, acceptRanges: mime === 'audio/mpeg', lastModified: false }, error => {
    if (error?.status === 416 && !res.headersSent) {
      return res.set(error.headers || {}).sendStatus(416);
    }
    if (error) next(error);
  });
}

function createAdminStoryRouter({ store, mediaStorage }) {
  const router = express.Router();
  const library = createStoryLibrary(store, { mediaStorage });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 2, fileSize: maxStoryAudioBytes, fields: 9, fieldSize: 60 * 1024, parts: 12 },
  }).fields([{ name: 'cover', maxCount: 1 }, { name: 'audio', maxCount: 1 }]);
  const json = express.json({ limit: '96kb' });

  function parseMutation(req, res, next) {
    if (req.is('application/json')) return json(req, res, next);
    return upload(req, res, error => {
      if (error?.code === 'LIMIT_FILE_SIZE') {
        return next(new BusinessError('STORY_MEDIA_TOO_LARGE', '故事封面和音频须分别小于 8 MB 和 24 MB。'));
      }
      next(error);
    });
  }

  function files(req) {
    return { cover: req.files?.cover?.[0]?.buffer, audio: req.files?.audio?.[0]?.buffer };
  }

  router.get('/', async (req, res) => {
    const result = await library.list(req.query);
    return success(res, { ...result, items: result.items.map(library.adminView) });
  });
  router.post('/', parseMutation, async (req, res) => {
    const story = await library.create(req.body, files(req));
    return success(res, { story: library.adminView(story) });
  });
  router.patch('/:id', parseMutation, async (req, res) => {
    const story = await library.update(req.params.id, req.body, files(req), req.query.toolKey);
    return success(res, { story: library.adminView(story) });
  });
  router.delete('/:id', async (req, res) => {
    await library.remove(req.params.id, req.query.toolKey);
    return success(res, null);
  });
  router.get('/media/:id', async (req, res, next) => {
    const asset = await library.resolveAsset(req.params.id, { toolKey: storyKey(req.query.toolKey) });
    return sendAsset(res, next, asset);
  });
  return router;
}

function createMiniStoryRouter({ store, mediaStorage, requireAuth, assertOrganization, businessFor }) {
  const router = express.Router();
  const library = createStoryLibrary(store, { mediaStorage });
  const categoryPattern = /^[A-Za-z0-9_-]{1,64}$/;

  async function visibleStoryTool(organization, openid, toolKey, categoryId) {
    const tools = await businessFor(organization).execute({ action: 'listTools' }, openid);
    if (!tools.ok || !tools.data.enabled) return null;
    return tools.data.categories.filter(category => !categoryId || category.id === categoryId)
      .flatMap(category => category.tools).find(tool => tool.key === toolKey);
  }

  function audience(req) {
    return { organizationId: req.organization.id, openid: req.auth.openid };
  }

  router.get('/media/:ticket', async (req, res, next) => {
    const ticket = mediaStorage?.parseStoryTicket(req.params.ticket);
    const organization = ticket && await store.findOrganization(ticket.organizationId);
    if (!organization) fail('NOT_FOUND', '故事媒体已失效。');
    const asset = await library.resolveAsset(ticket.id, { publishedOnly: true });
    if (!await visibleStoryTool(organization, ticket.openid, asset.toolKey)) fail('NOT_FOUND', '故事媒体已失效。');
    return sendAsset(res, next, asset);
  });

  router.use(requireAuth, assertOrganization, async (req, _res, next) => {
    const { categoryId } = req.query;
    if (typeof categoryId !== 'string' || !categoryPattern.test(categoryId)) fail('INVALID_INPUT', '故事分类不正确。');
    req.storyToolKey = storyKey(req.query.toolKey);
    req.storyTool = await visibleStoryTool(req.organization, req.auth.openid, req.storyToolKey, categoryId);
    if (!req.storyTool) fail('FORBIDDEN', '当前机构无法使用此故事库。');
    next();
  });

  router.get('/', async (req, res) => {
    const result = await library.list(req.query, true);
    return success(res, { ...result, items: result.items.map(story => library.miniView(story, audience(req))) });
  });
  router.get('/:id', async (req, res) => {
    const story = await library.find(req.params.id, req.storyToolKey);
    if (!story?.published) fail('NOT_FOUND', '故事已下架。');
    const { adsEnabled } = await readToolSettings(store.scope(req.organization.id));
    const teacherAdExempt = req.storyTool.teacherAdExempt === true;
    return success(res, { story: library.miniView(story, audience(req), { adsEnabled, teacherAdExempt }) });
  });
  return router;
}

module.exports = { createAdminStoryRouter, createMiniStoryRouter };
