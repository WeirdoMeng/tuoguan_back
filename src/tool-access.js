'use strict';

const { collections, getDocument } = require('./business-database');
const { isActiveTeacher } = require('./enrollment');
const { checkPhotoSolvingSubmission, photoSolvingAllowance } = require('./photo-solving-allowance');
const { listVisibleTools, readToolSettings, publicToolSettings, photoSolvingKey, handwritingEraseKey } = require('./tools');
const { fail } = require('./validation');

const publicToolAudience = 'platform:utility-tools';

function checkToolOrganization(organizationId, expected) {
  if (!expected) return;
  if (!organizationId) fail('NOT_BOUND', '请先绑定所在机构。');
  if (organizationId !== expected) fail('ORG_CHANGED', '当前机构已变更，请刷新后再操作。');
}

function createToolAccess({ store, mediaStorage, now }) {
  function inContext(auth, expectedOrganization, operation, useDefaultOrganization = true) {
    const { openid, organizationId } = auth;
    return store.runToolTransaction(openid, organizationId, async (reader, id) => {
      checkToolOrganization(id, expectedOrganization);
      const account = id && await getDocument(reader, collections.accounts, openid);
      const role = id ? (isActiveTeacher(account) ? 'teacher' : 'parent') : 'guest';
      const settings = id ? await readToolSettings(reader) : publicToolSettings;
      const lifetimeMember = await reader.hasToolMembership(openid);
      return operation({ reader, actor: { openid, role }, organizationId: id, settings, lifetimeMember });
    }, useDefaultOrganization);
  }

  function catalog({ reader, actor, settings, lifetimeMember }, signIcon = () => '', applyMembership = true) {
    return listVisibleTools(reader, actor.role, signIcon, applyMembership && lifetimeMember, settings);
  }

  async function findTool(context, categoryId, key, applyMembership = true) {
    const { categories } = await catalog(context, undefined, applyMembership);
    return categories.filter(category => !categoryId || category.id === categoryId)
      .flatMap(category => category.tools).find(tool => tool.key === key);
  }

  function listTools(auth, expected) {
    return inContext(auth, expected, context => catalog(context, id => mediaStorage.sign({
      organizationId: context.organizationId ?? publicToolAudience, openid: auth.openid, id,
    })));
  }

  function getBannerSettings(auth, expected) {
    return inContext(auth, expected, ({ settings: { banners, adsEnabled }, lifetimeMember }) => ({
      banners: adsEnabled && !lifetimeMember ? banners : Object.fromEntries(Object.keys(banners).map(key => [key, false])),
    }));
  }

  function toolView(auth, expected, categoryId, toolKey) {
    return inContext(auth, expected, async context => ({
      tool: await findTool(context, categoryId, toolKey),
      audience: { organizationId: context.organizationId ?? publicToolAudience, openid: auth.openid },
      adsEnabled: context.settings.adsEnabled && !context.lifetimeMember,
    }));
  }

  function photoAccess(auth, expected, { operation, categoryId, submissionId, toolKey = photoSolvingKey }, assertAvailable) {
    if (operation !== 'cut') checkPhotoSolvingSubmission(submissionId, operation);
    const erasing = toolKey === handwritingEraseKey;
    return inContext(auth, expected, async context => {
      const tool = await findTool(context, categoryId, toolKey, false);
      if (!tool) fail('FORBIDDEN', erasing ? '当前账号无法使用试卷手写擦除。' : '当前账号无法使用拍照解题。');
      if (operation === 'cut') return;
      if (operation === 'prepare') await assertAvailable?.();
      const { reader, actor, lifetimeMember, organizationId } = context;
      return photoSolvingAllowance(erasing ? reader.handwritingEraseUsage : reader.photoSolvingUsage, {
        actor, tool, lifetimeMember, organizationId, categoryId, submissionId, operation, time: now(),
      });
    });
  }

  function permitMedia(ticket, operation) {
    const organizationId = ticket.organizationId === publicToolAudience ? null : ticket.organizationId;
    return inContext({ openid: ticket.openid, organizationId }, undefined, context =>
      context.organizationId === organizationId ? operation(context) : false, false);
  }

  function canReadStory(ticket, toolKey) {
    return permitMedia(ticket, async context => Boolean(await findTool(context, null, toolKey)));
  }

  function readPublicIcon(ticket) {
    return permitMedia(ticket, async context => {
      const { categories } = await catalog(context);
      if (!categories.some(category => category.tools.some(tool => tool.iconId === ticket.id))) {
        fail('NOT_FOUND', '工具图标不存在');
      }
      const icon = await context.reader.getPlatformToolIcon(ticket.id);
      if (!icon) fail('NOT_FOUND', '工具图标不存在');
      return { absolutePath: await mediaStorage.resolve(icon), mime: icon.mime };
    });
  }

  return { listTools, getBannerSettings, toolView, photoAccess, canReadStory, readPublicIcon };
}

module.exports = { createToolAccess, checkToolOrganization, publicToolAudience };
