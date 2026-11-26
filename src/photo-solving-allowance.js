'use strict';

const crypto = require('node:crypto');
const { fail } = require('./validation');

const submissionPattern = /^[A-Za-z0-9_-]{20,64}$/;
const permitLifetime = 24 * 60 * 60 * 1000;

function checkPhotoSolvingSubmission(submissionId, operation) {
  if (submissionId === undefined && operation === 'solve') return;
  if (typeof submissionId !== 'string' || !submissionPattern.test(submissionId)) {
    fail('INVALID_INPUT', '提交标识有误，请重新提交。');
  }
}

function permitRequired(erase) {
  if (erase) fail('HANDWRITING_ERASE_PERMIT_REQUIRED', '请重新提交本次擦除。');
  fail('PHOTO_SOLVING_PERMIT_REQUIRED', '请重新提交本次解题。');
}

async function photoSolvingAllowance(records, { actor, tool, lifetimeMember = false, organizationId, categoryId, submissionId, operation, time }) {
  const { openid, role } = actor;
  const erase = Boolean(tool.handwritingEraseAd);
  const { freeUses, rewardUses } = erase ? tool.handwritingEraseAd : tool.photoSolvingAd;
  const adDisabled = !tool.adEnabled || tool.adProbability === 0 || (role === 'teacher' && tool.teacherAdExempt);
  const exempt = lifetimeMember || adDisabled;
  if (operation === 'solve' && adDisabled) return;

  const permit = submissionId && await records.readSubmission(openid, submissionId, time);
  if (permit && (permit.organizationId !== organizationId || permit.categoryId !== categoryId)) permitRequired(erase);
  if (operation === 'solve' || operation === 'erase') {
    if (!permit) permitRequired(erase);
    if (permit.state === 'ad_required' && !lifetimeMember) {
      if (erase) fail('HANDWRITING_ERASE_AD_REQUIRED', '请完成本次激励视频后继续擦除。');
      fail('PHOTO_SOLVING_AD_REQUIRED', '请完成本次激励视频后继续解题。');
    }
    return;
  }
  if (operation === 'reward' && !permit) permitRequired(erase);

  const usage = await records.read(openid) ?? { freeUsed: 0, rewardUses: 0 };
  function remainingFree() { return Math.max(0, freeUses - usage.freeUsed); }
  function result(state, snapshot) {
    const adExempt = exempt || state === 'exempt';
    return {
      state: state === 'ad_required' ? state : 'ready',
      rewardUses: snapshot,
      remaining: remainingFree() + usage.rewardUses,
      ...(adExempt && { exempt: true }),
    };
  }
  async function save(state) {
    const snapshot = permit?.rewardUses ?? rewardUses;
    await records.writeSubmission(openid, submissionId, {
      categoryId, state, rewardUses: snapshot, expiresAt: time + permitLifetime,
    }, time);
    return result(state, snapshot);
  }

  if (lifetimeMember) return save('exempt');
  if (permit && permit.state !== 'ad_required') return result(permit.state, permit.rewardUses);
  if (operation === 'reward') {
    usage.rewardUses += permit.rewardUses - 1;
    await records.write(openid, usage);
    return save('ready');
  }
  if (exempt) return save('exempt');
  // 擦除页重试时应先使用其他页刚解锁的额度。
  if (permit && (!erase || (remainingFree() === 0 && usage.rewardUses === 0))) {
    return result(permit.state, permit.rewardUses);
  }
  if (remainingFree() > 0) {
    usage.freeUsed += 1;
    await records.write(openid, usage);
    return save('ready');
  }
  if (usage.rewardUses > 0) {
    usage.rewardUses -= 1;
    await records.write(openid, usage);
    return save('ready');
  }
  return save(crypto.randomInt(100) < tool.adProbability ? 'ad_required' : 'ready');
}

module.exports = { checkPhotoSolvingSubmission, photoSolvingAllowance };
