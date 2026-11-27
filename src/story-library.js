'use strict';

const { newId } = require('./business-database');
const { imageMime, maxStoryAudioBytes } = require('./media');
const { pageItems } = require('./pagination');
const { documentId, fail, text } = require('./validation');

const storyToolKey = 'story-library';
const idiomStoryToolKey = 'idiom-stories';
const namespace = 'platform:stories';
const maxStoryCoverBytes = 8 * 1024 * 1024;
const maxTranscriptLength = 12000;
const coverTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const storyIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const audioMime = 'audio/mpeg';

function storyId(value) {
  if (typeof value !== 'string' || !storyIdPattern.test(value)) fail('INVALID_INPUT', '故事编号不正确。');
  return value;
}

function storyKey(value = storyToolKey) {
  if (value !== storyToolKey && value !== idiomStoryToolKey) fail('INVALID_INPUT', '请选择有效的故事库。');
  return value;
}

function sortOrder(value) {
  const order = typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(order) || order < 0 || order > 999999) fail('INVALID_INPUT', '顺序须为 0–999999 的整数。');
  return order;
}

function toggle(value, label) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  fail('INVALID_INPUT', label + '不正确。');
}

function advertisingProbability(value) {
  const probability = typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(probability) || probability < 0 || probability > 100) {
    fail('INVALID_INPUT', '故事广告触发概率须为 0–100 的整数。');
  }
  return probability;
}

function storyMetadata(input, toolKey, current = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT', '请填写故事资料。');
  const original = input.transcript ?? current.transcript;
  const transcript = text(typeof original === 'string' ? original.replace(/\r\n?/g, '\n') : original, '故事原文', maxTranscriptLength);
  if (transcript && toolKey !== idiomStoryToolKey) fail('INVALID_INPUT', '仅成语故事支持原文。');
  return {
    title: text(input.title ?? current.title, '故事标题', 100, true),
    description: text(input.description ?? current.description, '故事简介', 500),
    order: sortOrder(input.order ?? current.order ?? 0),
    published: toggle(input.published ?? current.published ?? false, '故事发布状态'),
    adEnabled: toggle(Object.hasOwn(input, 'adEnabled') ? input.adEnabled : current.adEnabled ?? false, '故事激励广告开关'),
    adProbability: advertisingProbability(Object.hasOwn(input, 'adProbability') ? input.adProbability : current.adProbability ?? 0),
    transcript,
  };
}

function createStoryLibrary(store, { mediaStorage } = {}) {
  function media(id) {
    return { organizationId: namespace, id };
  }

  async function discard(ids) {
    await Promise.allSettled(ids.map(id => mediaStorage.remove(media(id))));
  }

  async function save(draft, { cover, audio }, persist) {
    if (!mediaStorage) fail('NOT_FOUND', '故事媒体存储未配置。');
    if (!cover && !draft.coverId) fail('INVALID_UPLOAD', '请选择故事封面。');
    if (!audio && !draft.audioId) fail('INVALID_UPLOAD', '请选择故事音频。');
    if (cover?.length > maxStoryCoverBytes) fail('STORY_MEDIA_TOO_LARGE', '故事封面请控制在 8 MB 以内。');
    if (audio?.length > maxStoryAudioBytes) fail('STORY_MEDIA_TOO_LARGE', '故事音频请控制在 24 MB 以内。');
    if (cover && !coverTypes.has(imageMime(cover))) fail('INVALID_UPLOAD', '请选择 JPEG、PNG 或 WebP 封面。');

    const uploaded = [];
    try {
      if (cover) {
        const id = newId();
        const { mime } = await mediaStorage.write({ ...media(id), buffer: cover });
        uploaded.push(id);
        draft.coverId = id;
        draft.coverMime = mime;
      }
      if (audio) {
        const id = newId();
        await mediaStorage.writeStoryAudio({ ...media(id), buffer: audio });
        uploaded.push(id);
        draft.audioId = id;
      }
      return await persist(draft);
    } catch (error) {
      await discard(uploaded);
      throw error;
    }
  }

  async function list(query = {}, publishedOnly = false) {
    const { page, pageSize } = pageItems([], query);
    const keyword = text(query.keyword, '搜索关键词', 100);
    const status = publishedOnly ? 'published' : query.status ?? '';
    if (!['', 'all', 'published', 'draft'].includes(status)) fail('INVALID_INPUT', '请选择有效的故事发布状态。');
    const published = status === 'published' ? true : status === 'draft' ? false : null;
    return store.listStories({ page, pageSize, keyword, published, toolKey: storyKey(query.toolKey) });
  }

  async function find(id, toolKey) {
    return store.findStory(storyId(id), storyKey(toolKey));
  }

  async function create(input, files = {}) {
    const toolKey = storyKey(input?.toolKey);
    const fields = storyMetadata(input, toolKey);
    const id = input.id == null ? newId() : storyId(input.id);
    if (await find(id, toolKey)) fail('ALREADY_EXISTS', '此编号的故事已存在。');
    return save({ id, toolKey, ...fields }, files, async draft => {
      const story = await store.createStory(draft);
      if (!story) fail('ALREADY_EXISTS', '此编号的故事已存在。');
      return story;
    });
  }

  async function update(id, input, files = {}, toolKey) {
    const current = await find(id, toolKey);
    if (!current) fail('NOT_FOUND', '故事不存在。');
    if (input?.toolKey !== undefined && input.toolKey !== current.toolKey) fail('INVALID_INPUT', '无法更改故事所属的故事库。');
    const next = await save({ ...current, ...storyMetadata(input, current.toolKey, current) }, files, async draft => {
      const story = await store.updateStory(draft);
      if (!story) fail('CONFLICT', '故事已经更新，请刷新后重试。');
      return story;
    });
    await discard([current.coverId, current.audioId].filter(asset => asset !== next.coverId && asset !== next.audioId));
    return next;
  }

  async function remove(id, toolKey) {
    const current = await store.deleteStory(storyId(id), storyKey(toolKey));
    if (!current) fail('NOT_FOUND', '故事不存在。');
    if (mediaStorage) await discard([current.coverId, current.audioId]);
  }

  async function resolveAsset(id, { publishedOnly = false, toolKey } = {}) {
    const story = await store.findStoryAsset(documentId(id), publishedOnly);
    if (!story || (toolKey && story.toolKey !== toolKey) || !mediaStorage) fail('NOT_FOUND', '故事媒体已失效。');
    return {
      absolutePath: await mediaStorage.resolve(media(id)),
      mime: story.coverId === id ? story.coverMime : audioMime,
      toolKey: story.toolKey,
    };
  }

  function adminView({ id, toolKey, transcript, title, description, order, published, coverId, audioId, adEnabled, adProbability }) {
    const prefix = '/admin-api/stories/media/';
    const suffix = toolKey === idiomStoryToolKey ? '?toolKey=' + idiomStoryToolKey : '';
    return {
      id, toolKey, title, description, order, published, coverUrl: prefix + coverId + suffix, audioUrl: prefix + audioId + suffix,
      adEnabled, adProbability, ...(toolKey === idiomStoryToolKey && { transcript }),
    };
  }

  function miniView({ id, toolKey, transcript, title, description, order, coverId, audioId, adEnabled, adProbability }, audience, adSettings) {
    const url = id => mediaStorage.signStory({ ...audience, id });
    return {
      id, title, description, order, coverId, coverUrl: url(coverId),
      ...(adSettings && {
        audioUrl: url(audioId), adEnabled: adSettings.adsEnabled && adEnabled,
        adProbability, teacherAdExempt: adSettings.teacherAdExempt,
        ...(toolKey === idiomStoryToolKey && { transcript }),
      }),
    };
  }

  return { list, find, create, update, remove, resolveAsset, adminView, miniView };
}

module.exports = { createStoryLibrary, storyToolKey, idiomStoryToolKey, storyKey, maxStoryCoverBytes, maxStoryAudioBytes, maxTranscriptLength };
