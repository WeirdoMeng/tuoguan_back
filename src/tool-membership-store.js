'use strict';

const { newId } = require('./business-database');
const { day, documentId, fail, text } = require('./validation');

const amountColumns = ['paid_at', 'paid_fen', 'refunded_fen'];
const orderStates = new Set(['pending', 'awaiting_ack', 'delivered', 'refunded', 'closed']);
const entitledStates = "'awaiting_ack', 'delivered'";
const confirmedPaid = `COALESCE(paid_fen, CASE WHEN state IN (${entitledStates}) THEN price_fen END)`;
const dayMillis = 24 * 60 * 60 * 1000;
const activeGrant = 'SELECT 1 FROM tool_membership_grants WHERE openid = ? AND revoked_at IS NULL';

const membershipOrderSchema = `
  CREATE TABLE IF NOT EXISTS tool_membership_orders (
    id TEXT PRIMARY KEY NOT NULL,
    openid TEXT NOT NULL,
    product_id TEXT NOT NULL,
    price_fen INTEGER NOT NULL CHECK (price_fen > 0),
    attach TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'awaiting_ack', 'delivered', 'refunded', 'closed')),
    wx_order_id TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    checked_at INTEGER NOT NULL DEFAULT 0,
    ${amountColumns.map(name => `${name} INTEGER`).join(',\n    ')}
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tool_membership_orders_by_user ON tool_membership_orders (openid, state, created_at DESC);
  CREATE INDEX IF NOT EXISTS tool_membership_orders_by_check ON tool_membership_orders (state, checked_at);
  CREATE INDEX IF NOT EXISTS tool_membership_orders_by_date ON tool_membership_orders (created_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS tool_membership_reward_popups (
    openid TEXT NOT NULL,
    day TEXT NOT NULL,
    shown_count INTEGER NOT NULL CHECK (shown_count > 0),
    PRIMARY KEY (openid, day)
  ) WITHOUT ROWID, STRICT;

  CREATE TABLE IF NOT EXISTS tool_membership_grants (
    id TEXT PRIMARY KEY NOT NULL,
    openid TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    organization_name TEXT NOT NULL,
    guardian_name TEXT NOT NULL,
    contact_1 TEXT NOT NULL,
    contact_2 TEXT NOT NULL,
    student_names TEXT NOT NULL CHECK (json_valid(student_names) AND json_type(student_names) = 'array'),
    granted_at INTEGER NOT NULL,
    revoked_at INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS active_tool_membership_grant_by_user
    ON tool_membership_grants (openid) WHERE revoked_at IS NULL;
  CREATE INDEX IF NOT EXISTS active_tool_membership_grants_by_date
    ON tool_membership_grants (granted_at DESC, id DESC) WHERE revoked_at IS NULL;
`;

function migrateMembershipOrderAmounts(db) {
  function missingColumns() {
    const existing = new Set(db.prepare('PRAGMA table_info(tool_membership_orders)').all().map(({ name }) => name));
    return amountColumns.filter(name => !existing.has(name));
  }
  if (!missingColumns().length) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const name of missingColumns()) db.exec(`ALTER TABLE tool_membership_orders ADD COLUMN ${name} INTEGER`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function pageNumber(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 1) fail('INVALID_INPUT', '分页参数无效');
  return value;
}

function orderReport(db, input, { readStudents, readTeachers }) {
  const page = pageNumber(input.page, 1);
  const pageSize = Math.min(pageNumber(input.pageSize, 20), 100);
  const start = input.startDate === undefined || input.startDate === '' ? null : day(input.startDate);
  const end = input.endDate === undefined || input.endDate === '' ? null : day(input.endDate);
  if (start && end && start > end) fail('INVALID_DATE', '结束日期不能早于开始日期');
  if (input.state !== undefined && input.state !== '' && !orderStates.has(input.state)) {
    fail('INVALID_INPUT', '会员订单状态无效');
  }
  if (input.keyword !== undefined && (typeof input.keyword !== 'string' || input.keyword.length > 128)) {
    fail('INVALID_INPUT', '会员订单搜索词不正确');
  }

  const filters = [];
  const params = [];
  if (input.state) {
    filters.push('state = ?');
    params.push(input.state);
  }
  if (start) {
    filters.push('created_at >= ?');
    params.push(Date.parse(start + 'T00:00:00+08:00'));
  }
  if (end) {
    filters.push('created_at < ?');
    params.push(Date.parse(end + 'T00:00:00+08:00') + dayMillis);
  }
  const where = () => filters.length ? 'WHERE ' + filters.join(' AND ') : '';
  const keyword = input.keyword?.trim().toLowerCase();
  if (keyword) {
    const openids = db.prepare(`SELECT DISTINCT openid FROM tool_membership_orders ${where()}`).all(...params).map(row => row.openid);
    const matchedBuyers = new Set();
    for (const { openid, name, parent } of readStudents(openids)) {
      const namesAndPhones = [name, parent.guardianName || parent.guardian, parent.contact1, parent.contact2];
      if (namesAndPhones.some(value => value.toLowerCase().includes(keyword))) matchedBuyers.add(openid);
    }
    for (const { openid, name } of readTeachers(openids)) {
      if (name.toLowerCase().includes(keyword)) matchedBuyers.add(openid);
    }
    const identifierMatches = ['id', 'wx_order_id', 'openid', 'product_id'].map(column => `instr(lower(${column}), ?) > 0`);
    filters.push(`(${identifierMatches.join(' OR ')} OR openid IN (SELECT value FROM json_each(?)))`);
    params.push(keyword, keyword, keyword, keyword, JSON.stringify([...matchedBuyers]));
  }

  const rows = db.prepare(`
    WITH filtered AS (
      SELECT id, openid, product_id AS productId, price_fen AS priceFen, state,
        wx_order_id AS wxOrderId, created_at AS createdAt, paid_at AS paidAt,
        ${confirmedPaid} AS paidFen,
        CASE WHEN state = 'refunded' THEN refunded_fen ELSE 0 END AS refundedFen
      FROM tool_membership_orders ${where()}
    ), totals AS (
      SELECT COUNT(*) AS orderCount, COUNT(CASE WHEN state IN (${entitledStates}, 'refunded') THEN 1 END) AS paidOrderCount,
        COUNT(CASE WHEN state = 'refunded' THEN 1 END) AS refundedOrderCount,
        COUNT(CASE WHEN state = 'pending' THEN 1 END) AS pendingOrderCount,
        COUNT(DISTINCT CASE WHEN state IN (${entitledStates}) THEN openid END) AS activeMemberCount,
        COALESCE(SUM(paidFen), 0) AS grossFen, COALESCE(SUM(refundedFen), 0) AS refundFen,
        COUNT(CASE WHEN refundedFen IS NULL THEN 1 END) AS unknownRefundCount
      FROM filtered
    ), listed AS (
      SELECT * FROM filtered ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?
    )
    SELECT listed.*, totals.* FROM totals LEFT JOIN listed ON TRUE ORDER BY createdAt DESC, id DESC
  `).all(...params, pageSize, Math.min((page - 1) * pageSize, Number.MAX_SAFE_INTEGER));
  const items = [];
  let summary;
  for (const { orderCount, paidOrderCount, refundedOrderCount, pendingOrderCount, activeMemberCount,
    grossFen, refundFen, unknownRefundCount, ...order } of rows) {
    summary ??= { orderCount, paidOrderCount, refundedOrderCount, pendingOrderCount, activeMemberCount,
      grossFen, refundFen, netFen: unknownRefundCount ? null : grossFen - refundFen, unknownRefundCount };
    if (order.id !== null) items.push(order);
  }
  if (items.length) {
    const peopleByBuyer = new Map(items.map(({ openid }) => [openid, { students: [], teachers: [] }]));
    const openids = [...peopleByBuyer.keys()];
    for (const { openid, ...student } of readStudents(openids)) {
      peopleByBuyer.get(openid).students.push(student);
    }
    for (const { openid, ...teacher } of readTeachers(openids)) {
      peopleByBuyer.get(openid).teachers.push(teacher);
    }
    for (const order of items) Object.assign(order, peopleByBuyer.get(order.openid));
  }
  return { items, total: summary.orderCount, page, pageSize, summary };
}

function grantOrganizationId(value, required) {
  const id = text(value, '机构', 64, required);
  if (id && !/^[a-zA-Z0-9_-]+$/.test(id)) fail('INVALID_INPUT', '机构标识不正确');
  return id;
}

function grantFilters(input, requiredOrganization) {
  const page = pageNumber(input.page, 1);
  const pageSize = Math.min(pageNumber(input.pageSize, 50), 100);
  return {
    organizationId: grantOrganizationId(input.organizationId, requiredOrganization),
    keyword: text(input.keyword, '搜索词', 128).toLowerCase(),
    page, pageSize, offset: Math.min((page - 1) * pageSize, Number.MAX_SAFE_INTEGER),
  };
}

function grantPage(items, total, { page, pageSize, offset }) {
  return { items, total, page, pageSize, hasMore: offset + items.length < total };
}

function membershipGrants(db, schedule, transaction, readParents) {
  const fields = `id, organization_id AS organizationId, organization_name AS organizationName,
    guardian_name AS guardianName, contact_1 AS contact1, contact_2 AS contact2, student_names AS studentNames,
    granted_at AS grantedAt`;
  const read = db.prepare(`SELECT ${fields} FROM tool_membership_grants WHERE openid = ? AND revoked_at IS NULL`);
  const activeParents = db.prepare(`SELECT openid FROM tool_membership_grants WHERE revoked_at IS NULL
    AND openid IN (SELECT value FROM json_each(?))`);
  const insert = db.prepare(`INSERT INTO tool_membership_grants
    (id, openid, organization_id, organization_name, guardian_name, contact_1, contact_2, student_names, granted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${fields}`);
  const revoke = db.prepare(`UPDATE tool_membership_grants SET revoked_at = COALESCE(revoked_at, ?)
    WHERE id = ? RETURNING id`);
  const list = db.prepare(`
    WITH filtered AS (
      SELECT ${fields} FROM tool_membership_grants
      WHERE revoked_at IS NULL AND ($organizationId = '' OR organization_id = $organizationId)
        AND ($keyword = '' OR instr(lower(guardian_name), $keyword) > 0 OR instr(contact_1, $keyword) > 0
          OR instr(contact_2, $keyword) > 0 OR EXISTS (
            SELECT 1 FROM json_each(student_names) WHERE instr(lower(value), $keyword) > 0
          ))
    ), totals AS (
      SELECT COUNT(*) AS total FROM filtered
    ), listed AS (
      SELECT * FROM filtered ORDER BY grantedAt DESC, id DESC LIMIT $pageSize OFFSET $offset
    )
    SELECT listed.*, totals.total FROM totals LEFT JOIN listed ON TRUE ORDER BY grantedAt DESC, id DESC
  `);

  function grantRecord({ studentNames, ...record }) {
    return { ...record, studentNames: JSON.parse(studentNames) };
  }

  return {
    parents: (input) => schedule(() => {
      const filters = grantFilters(input, true);
      const parents = readParents(filters.organizationId, null, filters.keyword);
      const pageItems = parents.slice(filters.offset, filters.offset + filters.pageSize);
      const active = new Set(activeParents.all(JSON.stringify(pageItems.map(({ id }) => id))).map(({ openid }) => openid));
      return grantPage(pageItems.map(({ organizationName, ...parent }) => ({
        ...parent, grantActive: active.has(parent.id),
      })), parents.length, filters);
    }),
    list: (input) => schedule(() => {
      const filters = grantFilters(input, false);
      const { organizationId, keyword, pageSize, offset } = filters;
      const rows = list.all({ $organizationId: organizationId, $keyword: keyword, $pageSize: pageSize, $offset: offset });
      const items = rows.filter(({ id }) => id !== null).map(({ total, ...row }) => grantRecord(row));
      return grantPage(items, rows[0].total, filters);
    }),
    create: (input, now) => schedule(() => transaction(() => {
      const organizationId = grantOrganizationId(input?.organizationId, true);
      const parentId = text(input?.parentId, '家长', 128, true);
      if (parentId.includes('\0')) fail('INVALID_INPUT', '家长标识不正确');
      const [parent] = readParents(organizationId, parentId, '');
      if (!parent) fail('NOT_FOUND', '该机构没有这位已绑定的家长');
      const current = read.get(parentId);
      if (current) return grantRecord(current);
      return grantRecord(insert.get(newId(), parentId, organizationId, parent.organizationName,
        parent.guardianName, parent.contact1, parent.contact2, JSON.stringify(parent.studentNames), now));
    })),
    revoke: (id, now) => schedule(() => {
      const result = revoke.get(now, documentId(id));
      if (!result) fail('NOT_FOUND', '发放记录不存在');
      return { id: result.id };
    }),
  };
}

function membershipOrders(db, schedule, transaction, people) {
  const fields = `id, openid, product_id AS productId, price_fen AS priceFen, attach, state, wx_order_id AS wxOrderId,
    created_at AS createdAt, paid_at AS paidAt, ${confirmedPaid} AS paidFen, refunded_fen AS refundedFen`;
  const activeEntitlement = `SELECT 1 FROM tool_membership_orders WHERE openid = ? AND state IN (${entitledStates})
    UNION ALL ${activeGrant} LIMIT 1`;
  const active = db.prepare(activeEntitlement);
  const read = db.prepare(`SELECT ${fields} FROM tool_membership_orders WHERE id = ?`);
  const userPending = db.prepare(`SELECT ${fields} FROM tool_membership_orders WHERE openid = ? AND state = 'pending'
    ORDER BY created_at DESC, id DESC LIMIT 10`);
  const due = db.prepare(`SELECT ${fields} FROM tool_membership_orders
    WHERE checked_at <= ? AND (state = 'awaiting_ack' OR (state = 'pending' AND created_at >= ?))
    ORDER BY checked_at, created_at LIMIT 10`);
  const refundsDue = db.prepare(`SELECT ${fields} FROM tool_membership_orders
    WHERE checked_at <= ? AND (state = 'delivered' OR (state = 'refunded'
      AND (refunded_fen IS NULL OR refunded_fen < COALESCE(paid_fen, price_fen))))
    ORDER BY checked_at, created_at, id LIMIT 10`);
  const insert = db.prepare(`INSERT INTO tool_membership_orders (id, openid, product_id, price_fen, attach, state, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?)`);
  const platform = db.prepare('SELECT id FROM tool_membership_orders WHERE wx_order_id = ?');
  const update = db.prepare(`UPDATE tool_membership_orders SET state = ?, wx_order_id = ?, checked_at = MAX(checked_at, ?),
    paid_at = ?, paid_fen = ?, refunded_fen = ? WHERE id = ?`);
  const checked = db.prepare('UPDATE tool_membership_orders SET checked_at = MAX(checked_at, ?) WHERE id = ?');
  const recordRewardPopup = db.prepare(`
    INSERT INTO tool_membership_reward_popups (openid, day, shown_count) SELECT ?, ?, 1
    WHERE NOT EXISTS (${activeEntitlement})
    ON CONFLICT(openid, day) DO UPDATE SET shown_count = shown_count + 1 WHERE shown_count < ?
  `);

  const hasActive = (openid) => Boolean(active.get(openid, openid));
  return {
    hasActive,
    claimRewardPopup: (openid, day, limit) =>
      schedule(() => Boolean(recordRewardPopup.run(openid, day, openid, openid, limit).changes)),
    read: (id) => schedule(() => read.get(id) ?? null),
    report: (input) => schedule(() => orderReport(db, input, people)),
    pendingFor: (openid) => schedule(() => userPending.all(openid)),
    due: (checkedBefore, createdAfter) => schedule(() => due.all(checkedBefore, createdAfter)),
    refundsDue: (checkedBefore) => schedule(() => refundsDue.all(checkedBefore)),
    markChecked: (id, now) => schedule(() => checked.run(now, id)),
    create: ({ id, openid, productId, priceFen, attach, createdAt }) => schedule(() => transaction(() => {
      if (hasActive(openid)) return false;
      insert.run(id, openid, productId, priceFen, attach, createdAt);
      return true;
    })),
    settle: ({ id, openid }, { state, wxOrderId, paidAt = null, paidFen = null, refundedFen = null }, now) => schedule(() => transaction(() => {
      const current = read.get(id);
      const platformOrder = platform.get(wxOrderId);
      if (!current || current.openid !== openid || (current.wxOrderId && current.wxOrderId !== wxOrderId) ||
          (platformOrder && platformOrder.id !== id)) {
        fail('PAYMENT_ORDER_MISMATCH', '支付单与开通订单不一致，请联系管理员。');
      }
      // 退款结果进入终态，迟到的付款或发货确认不能恢复权益。
      if ((current.state === 'refunded' && state !== 'refunded') ||
          (['awaiting_ack', 'delivered'].includes(current.state) && state === 'closed')) return current;
      const previousPaid = current.paidFen;
      if (previousPaid !== null && paidFen !== null && previousPaid !== paidFen) {
        fail('PAYMENT_ORDER_MISMATCH', '微信实付金额与已确认金额不一致。');
      }
      const previousRefund = current.refundedFen;
      if (state === 'refunded' && previousRefund !== null) refundedFen = Math.max(previousRefund, refundedFen ?? 0);
      if (current.state === 'delivered' && state === 'awaiting_ack') state = 'delivered';
      paidAt = current.paidAt ?? paidAt;
      paidFen = previousPaid ?? paidFen;
      update.run(state, wxOrderId, now, paidAt, paidFen, refundedFen, id);
      return { ...current, state, wxOrderId, paidAt, paidFen, refundedFen };
    })),
  };
}

module.exports = { membershipOrderSchema, migrateMembershipOrderAmounts, membershipOrders, membershipGrants };
