'use strict';

const { accountReference, auditSubject } = require('./security-log');
const { fail, text } = require('./validation');

function createSecurityLogSubjects({ store, key, platformUsername }) {
  const platformReference = accountReference(key, 'admin', platformUsername);

  async function adminBindings(references) {
    const bindings = new Map();
    if (references.has(platformReference)) bindings.set(platformReference, [{ role: 'platform', name: platformUsername }]);
    if (references.size === bindings.size) return bindings;

    const matched = (await store.listAdminAccounts()).map(account => ({
      account, reference: accountReference(key, 'admin', account.username),
    })).filter(({ reference }) => references.has(reference) && reference !== platformReference);
    const ids = [...new Set(matched.flatMap(({ account }) => account.organizationIds))];
    const names = new Map((ids.length ? await store.readAuditOrganizationNames(ids) : []).map(({ id, name }) => [id, name]));
    for (const { account, reference } of matched) {
      const organizations = account.organizationIds.filter(id => names.has(id)).map(id =>
        ({ organizationId: id, organizationName: names.get(id) }));
      bindings.set(reference, [{ role: 'institution', name: account.username, active: account.active, organizations }]);
    }
    return bindings;
  }

  async function bindingIndex(accounts) {
    const admin = new Set(), wechat = new Set();
    for (const account of accounts) {
      if (account?.scope === 'admin') admin.add(account.reference);
      if (account?.scope === 'wechat') wechat.add(account.reference);
    }
    const [adminMatches, wechatMatches] = await Promise.all([
      adminBindings(admin),
      wechat.size ? store.findAuditWechatBindings(wechat, id => accountReference(key, 'wechat', id)) : new Map(),
    ]);
    return account => account ? (account.scope === 'admin' ? adminMatches : wechatMatches).get(account.reference) || [] : [];
  }

  async function summarize(items) {
    const bindingsFor = await bindingIndex(items.map(({ account }) => account));
    return items.map(item => {
      const bindings = bindingsFor(item.account);
      let sample = bindings;
      if (bindings.length > 2 && item.subject) {
        const relevance = binding => binding.studentId && binding.studentId === item.subject.studentId ? 2
          : binding.organizationId === item.subject.organizationId ? 1 : 0;
        sample = [...bindings].sort((left, right) => relevance(right) - relevance(left));
      }
      return { ...item, bindings: sample.slice(0, 2), bindingCount: bindings.length };
    });
  }

  async function lookup(query) {
    const scope = text(query.scope, '账号类型', 10);
    const reference = text(query.reference, '账号代号', 64);
    if ((scope || reference) && (!['admin', 'wechat'].includes(scope) || !/^[a-f0-9]{64}$/.test(reference))) {
      fail('INVALID_INPUT', '账号代号无效。');
    }
    const organizationId = text(query.organizationId, '机构标识', 64);
    const studentId = text(query.studentId, '学生标识', 32);
    const subject = auditSubject(organizationId, studentId);
    if ((organizationId && !subject) || (studentId && subject?.studentId !== studentId)) {
      fail('INVALID_INPUT', '操作对象标识无效。');
    }
    const account = reference ? { scope, reference } : null;
    const bindingsFor = await bindingIndex([account]);
    return {
      bindings: bindingsFor(account),
      subject: subject ? await store.readAuditSubject(subject.organizationId, subject.studentId) : null,
    };
  }

  return { summarize, lookup };
}

module.exports = { createSecurityLogSubjects };
