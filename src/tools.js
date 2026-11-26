'use strict';

const { collections, newId, getDocument, setDocument } = require('./business-database');
const { imageMime } = require('./media');
const { storyToolKey, idiomStoryToolKey } = require('./story-library');
const { documentId, fail, text } = require('./validation');

const settingsKey = 'utility-tools';
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
const categoryLimit = 30;
const toolLimit = 30;
const maxToolIconBytes = 512 * 1024;
const toolIconType = 'toolIcon';
const toolIconMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const platformIconNamespace = 'platform:tool-icons';
const rmbPracticeKey = 'rmb-practice';
const photoSolvingKey = 'photo-solving';
const handwritingEraseKey = 'handwriting-erase';
const defaultBanners = {
  tools: true, profile: false, work: false, mealPost: false,
  dailyPost: false, weeklyMenu: false, toolDetail: false,
};
const newOrganizationToolSettings = {
  enabled: true, adsEnabled: true, revision: 0,
  banners: Object.fromEntries(Object.keys(defaultBanners).map(key => [key, true])),
};
const publicBannerPlacements = ['tools', 'profile', 'toolDetail'];
const publicToolSettings = {
  enabled: true,
  adsEnabled: true,
  banners: Object.fromEntries(Object.keys(defaultBanners).map(key => [key, publicBannerPlacements.includes(key)])),
};
const toolNames = new Map([
  ['focus-timer', '专注计时'],
  ['unit-converter', '单位换算'],
  ['date-calculator', '日期计算'],
  ['image-compressor', '图片压缩'],
  ['sst-make', '算术题生成'],
  ['zitie-strokes', '基础笔画'],
  ['zitie-hanzi', '汉字描红'],
  ['zitie-number', '数字描红'],
  ['zitie-pinyin', '拼音描红'],
  ['zitie-letters', '英文字母'],
  ['zitie-words', '英文单词'],
  ['sd-make', '数独生成'],
  [rmbPracticeKey, '认识人民币'],
  [photoSolvingKey, '拍照解题'],
  [handwritingEraseKey, '试卷手写擦除'],
  ['pybz', '拼音标注'],
  ['kpyxhz', '看拼音写汉字'],
  [storyToolKey, '启蒙故事'],
  [idiomStoryToolKey, '成语故事'],
]);
const availableTools = [...toolNames].map(([key, name]) => ({ key, name }));
const toolIconNames = new Map([
  ['toolbox', '工具箱'],
  ['timer', '计时器'],
  ['ruler', '尺子'],
  ['calendar', '日历'],
  ['gallery', '图片'],
  ['school', '学校'],
  ['homework', '作业'],
  ['document', '文档'],
  ['qr', '二维码'],
  ['meal', '餐食'],
  ['message', '消息'],
  ['search', '搜索'],
]);
const iconOptions = [...toolIconNames].map(([key, name]) => ({ key, name }));

function toolName(key) {
  return key === 'zitie-make' ? '字帖生成' : toolNames.get(key);
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT', '请填写' + field);
  return value;
}

function boolean(value, field) {
  if (typeof value !== 'boolean') fail('INVALID_INPUT', field + '格式不正确');
  return value;
}

function visibility(input) {
  return {
    parentVisible: boolean(input.parentVisible, '家长端显示状态'),
    teacherVisible: boolean(input.teacherVisible, '教师端显示状态'),
  };
}

function adSettings({ adEnabled = false, adProbability = 0, teacherAdExempt = false }) {
  if (!Number.isInteger(adProbability) || adProbability < 0 || adProbability > 100) {
    fail('INVALID_INPUT', '广告触发概率须为 0–100 的整数');
  }
  return {
    adEnabled: boolean(adEnabled, '工具广告开启状态'),
    adProbability,
    teacherAdExempt: boolean(teacherAdExempt, '教师端免广告状态'),
  };
}

function practiceCount(value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function readRmbPractice(input) {
  const { regularBeforeBonus, bonusOrdersPerSet } = input ?? {};
  return {
    regularBeforeBonus: practiceCount(regularBeforeBonus, 0, 100) ? regularBeforeBonus : 3,
    bonusOrdersPerSet: practiceCount(bonusOrdersPerSet, 1, 50) ? bonusOrdersPerSet : 5,
  };
}

function rmbPracticeFrom(input, previous) {
  if (input === undefined) return readRmbPractice(previous);
  const { regularBeforeBonus, bonusOrdersPerSet } = object(input, '人民币闯关设置');
  if (!practiceCount(regularBeforeBonus, 0, 100)) {
    fail('INVALID_INPUT', '免费试玩关卡数须为 0–100 的整数');
  }
  if (!practiceCount(bonusOrdersPerSet, 1, 50)) {
    fail('INVALID_INPUT', '每次解锁关卡数须为 1–50 的整数');
  }
  return { regularBeforeBonus, bonusOrdersPerSet };
}

function readPhotoSolvingAd(input) {
  const { freeUses, rewardUses } = input ?? {};
  return {
    freeUses: practiceCount(freeUses, 0, 100) ? freeUses : 3,
    rewardUses: practiceCount(rewardUses, 1, 50) ? rewardUses : 5,
  };
}

function photoSolvingAdFrom(input, previous) {
  if (input === undefined) return readPhotoSolvingAd(previous);
  const { freeUses, rewardUses } = object(input, '工具使用次数设置');
  if (!practiceCount(freeUses, 0, 100)) fail('INVALID_INPUT', '免费解题次数须为 0–100 的整数');
  if (!practiceCount(rewardUses, 1, 50)) fail('INVALID_INPUT', '每次解锁次数须为 1–50 的整数');
  return { freeUses, rewardUses };
}

function validateBanners(input) {
  const banners = object(input, '横幅广告配置');
  for (const [key, visible] of Object.entries(banners)) {
    if (!Object.hasOwn(defaultBanners, key)) fail('INVALID_INPUT', '横幅广告位置无效');
    boolean(visible, '横幅广告开启状态');
  }
  return banners;
}

function storedBanners(record) {
  return Object.fromEntries(Object.entries(defaultBanners).map(([key, fallback]) => {
    const value = record?.banners?.[key];
    return [key, typeof value === 'boolean' ? value : fallback];
  }));
}

function toolsInCategory(input, previousTools = []) {
  if (!Array.isArray(input) || input.length > toolLimit) {
    fail('INVALID_INPUT', '每个分类最多添加 ' + toolLimit + ' 个工具');
  }
  const keys = new Set();
  return input.map((value) => {
    const item = object(value, '工具资料');
    const key = text(item.key, '工具标识', 64, true);
    if (!idPattern.test(key)) fail('INVALID_INPUT', '工具标识仅支持字母、数字、连字符和下划线');
    if (keys.has(key)) fail('INVALID_INPUT', '同一分类内的工具标识不能重复');
    const name = Object.hasOwn(item, 'name') ? item.name : toolName(key);
    const { icon = '', iconId = '' } = item;
    if (icon !== '' && !toolIconNames.has(icon)) fail('INVALID_INPUT', '请选择可用的工具图标');
    if (iconId !== '') documentId(iconId);
    keys.add(key);
    return {
      key, name: text(name, '工具名称', 32, true), icon, iconId, ...visibility(item), ...adSettings(item),
      ...(key === rmbPracticeKey && {
        rmbPractice: rmbPracticeFrom(item.rmbPractice, previousTools.find(tool => tool.key === key)?.rmbPractice),
      }),
      ...(key === photoSolvingKey && {
        photoSolvingAd: photoSolvingAdFrom(item.photoSolvingAd, previousTools.find(tool => tool.key === key)?.photoSolvingAd),
      }),
      ...(key === handwritingEraseKey && {
        handwritingEraseAd: photoSolvingAdFrom(item.handwritingEraseAd, previousTools.find(tool => tool.key === key)?.handwritingEraseAd),
      }),
    };
  });
}

function settingsFrom(input) {
  const { enabled, revision, adsEnabled, banners } = object(input, '机构工具开关');
  if (Object.hasOwn(input, 'categories')) fail('INVALID_INPUT', '请在平台工具目录中保存分类和工具');
  if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
    fail('INVALID_INPUT', '实用工具配置版本无效，请刷新后重试');
  }
  return {
    enabled: boolean(enabled, '小程序展示状态'),
    revision,
    ...(adsEnabled === undefined ? {} : { adsEnabled: boolean(adsEnabled, '机构广告开启状态') }),
    ...(banners === undefined ? {} : { banners: validateBanners(banners) }),
  };
}

function catalogFrom(input, currentCategories) {
  const { revision, categories } = object(input, '平台工具目录');
  if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
    fail('INVALID_INPUT', '平台工具目录版本无效，请刷新后重试');
  }
  const limit = Math.max(categoryLimit, currentCategories.length);
  if (!Array.isArray(categories) || categories.length > limit) {
    fail('INVALID_INPUT', '工具分类最多添加 ' + limit + ' 个');
  }
  const categoryIds = new Set();
  return {
    revision,
    categories: categories.map((item) => {
      const { id, name, tools } = object(item, '分类资料');
      if (typeof id !== 'string' || !idPattern.test(id) || categoryIds.has(id)) {
        fail('INVALID_INPUT', '分类标识无效或重复');
      }
      categoryIds.add(id);
      const previous = currentCategories.find(category => category.id === id);
      return {
        id, name: text(name, '分类名称', 32, true), ...visibility(item), tools: toolsInCategory(tools, previous?.tools),
      };
    }),
  };
}

function organizationToolSettings(record) {
  return {
    enabled: record?.enabled === true,
    adsEnabled: record?.adsEnabled !== false,
    revision: record?.revision ?? 0,
    banners: storedBanners(record),
  };
}

async function readToolSettings(reader) {
  return organizationToolSettings(await getDocument(reader, collections.config, settingsKey));
}

async function readToolCatalog(reader) {
  const { revision, categories } = await reader.getPlatformToolCatalog();
  return {
    revision,
    categories: categories.map(category => ({
      ...category,
      tools: category.tools.map(({ rmbPractice, photoSolvingAd, handwritingEraseAd, ...tool }) => ({
        ...tool,
        name: tool.name ?? toolName(tool.key) ?? tool.key,
        icon: tool.icon ?? '',
        iconId: tool.iconId ?? '',
        adEnabled: tool.adEnabled ?? false,
        adProbability: tool.adProbability ?? 0,
        teacherAdExempt: tool.teacherAdExempt ?? false,
        ...(tool.key === rmbPracticeKey && { rmbPractice: readRmbPractice(rmbPractice) }),
        ...(tool.key === photoSolvingKey && { photoSolvingAd: readPhotoSolvingAd(photoSolvingAd) }),
        ...(tool.key === handwritingEraseKey && { handwritingEraseAd: readPhotoSolvingAd(handwritingEraseAd) }),
      })),
    })),
  };
}

function visibleCategories({ categories }, role) {
  const flag = role === 'teacher' ? 'teacherVisible' : 'parentVisible';
  return categories.filter(category => category[flag]).map(({ id, name, tools }) => ({
    id, name,
    tools: tools.filter(tool => tool[flag]),
  })).filter(category => category.tools.length > 0);
}

async function listVisibleTools(reader, role, signIcon, lifetimeMember = false, settings) {
  const { enabled, adsEnabled } = settings || await readToolSettings(reader);
  if (!enabled) return { enabled, categories: [] };
  const categories = visibleCategories(await readToolCatalog(reader), role).map(({ id, name, tools }) => ({
    id, name,
    tools: tools.map(({ key, name, icon, iconId, adEnabled, adProbability, teacherAdExempt, rmbPractice, photoSolvingAd, handwritingEraseAd }) => ({
      key, name, icon, iconId, iconUrl: iconId ? signIcon(iconId) : '',
      adEnabled: !lifetimeMember && adsEnabled && adEnabled, adProbability, teacherAdExempt,
      ...(rmbPractice && { rmbPractice }),
      ...(photoSolvingAd && { photoSolvingAd }),
      ...(handwritingEraseAd && { handwritingEraseAd }),
    })),
  }));
  return { enabled, categories };
}

async function canViewToolIcon(reader, role, id) {
  const { enabled } = await readToolSettings(reader);
  return enabled && visibleCategories(await readToolCatalog(reader), role)
    .some(category => category.tools.some(tool => tool.iconId === id));
}

function isToolIcon(photo) {
  return photo?.linkType === toolIconType && photo.linkId === settingsKey && photo.state === 'ready' && toolIconMimes.has(photo.mime);
}

function createAdminTools(store, { mediaStorage } = {}) {
  function scoped(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) fail('INVALID_INPUT', '请选择有效机构');
    return store.scope(id);
  }

  return {
    async get(id) {
      return { settings: await readToolSettings(scoped(id)) };
    },
    async save(id, input) {
      const settings = settingsFrom(input);
      return scoped(id).runTransaction(async (tx) => {
        const previous = await getDocument(tx, collections.config, settingsKey);
        const current = organizationToolSettings(previous);
        if (current.revision !== settings.revision) fail('CONFLICT', '实用工具配置已更新，请刷新后重试');
        settings.revision += 1;
        settings.adsEnabled ??= current.adsEnabled;
        settings.banners = { ...current.banners, ...settings.banners };
        await setDocument(tx, collections.config, settingsKey, { ...previous, ...settings });
        return { settings };
      });
    },
    async getCatalog() {
      return { settings: await readToolCatalog(store), availableTools, iconOptions };
    },
    async saveCatalog(input) {
      const current = await store.getPlatformToolCatalog();
      const settings = catalogFrom(input, current.categories);
      return { settings: await store.updatePlatformToolCatalog(settings), availableTools, iconOptions };
    },
    async uploadIcon(buffer) {
      if (buffer?.length > maxToolIconBytes) fail('IMAGE_TOO_LARGE', '工具图标请控制在 512 KB 以内。');
      if (!mediaStorage || !toolIconMimes.has(imageMime(buffer))) {
        fail('INVALID_UPLOAD', '请选择不超过 512 KB 的 PNG、JPEG 或 WebP 图片。');
      }
      const id = newId();
      const reference = { organizationId: platformIconNamespace, id };
      const { mime } = await mediaStorage.write({ ...reference, buffer });
      try {
        await store.createPlatformToolIcon(id, { ...reference, mime });
      } catch (error) {
        await mediaStorage.remove(reference).catch(() => {});
        throw error;
      }
      return { id };
    },
    async openIcon(iconId) {
      const id = documentId(iconId);
      const photo = await store.getPlatformToolIcon(id);
      if (!mediaStorage || !photo) fail('NOT_FOUND', '工具图标不存在');
      return { absolutePath: await mediaStorage.resolve(photo), mime: photo.mime };
    },
  };
}

module.exports = {
  createAdminTools, readToolSettings, listVisibleTools, isToolIcon, canViewToolIcon, maxToolIconBytes, photoSolvingKey, handwritingEraseKey,
  publicToolSettings, organizationToolSettingsKey: settingsKey, newOrganizationToolSettings,
};
