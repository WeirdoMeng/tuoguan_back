'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash, randomBytes } = require('node:crypto');
const { closeSync, mkdirSync, openSync } = require('node:fs');
const { dirname } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { defaultAdminMenuKeys } = require('./admin-menus');
const { recordId, collections: businessCollections } = require('./business-database');
const { contacts } = require('./enrollment');
const { storyToolKey, idiomStoryToolKey } = require('./story-library');
const { fail } = require('./validation');
const { membershipOrderSchema, migrateMembershipOrderAmounts, membershipOrders, membershipGrants } = require('./tool-membership-store');
const { organizationToolSettingsKey, newOrganizationToolSettings } = require('./tools');

const sessionLifetime = 7 * 24 * 60 * 60 * 1000;
const organizationsFields = 'organization.id, organization.name, organization.owner_openid AS ownerOpenid';
const organizationCodeField = 'COALESCE(organization.code, organization.id) AS code';
const sessionFields = 'id, openid, organization_id AS organizationId, expires_at AS expiresAt';
const adminMenuColumn = `menu_keys TEXT NOT NULL DEFAULT '${JSON.stringify(defaultAdminMenuKeys)}'
  CHECK (json_valid(menu_keys) AND json_type(menu_keys) = 'array')`;
const storyAdEnabledColumn = 'ad_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ad_enabled IN (0, 1))';
const storyAdProbabilityColumn = 'ad_probability INTEGER NOT NULL DEFAULT 0 CHECK (ad_probability BETWEEN 0 AND 100)';
const storyToolColumn = `tool_key TEXT NOT NULL DEFAULT '${storyToolKey}' CHECK (tool_key IN ('${storyToolKey}', '${idiomStoryToolKey}'))`;
const storyTranscriptColumn = "transcript TEXT NOT NULL DEFAULT ''";
const storyTableDefinition = `(
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    sort_order INTEGER NOT NULL CHECK (sort_order BETWEEN 0 AND 999999),
    published INTEGER NOT NULL CHECK (published IN (0, 1)),
    cover_id TEXT NOT NULL UNIQUE,
    cover_mime TEXT NOT NULL CHECK (cover_mime IN ('image/png', 'image/jpeg', 'image/webp')),
    audio_id TEXT NOT NULL UNIQUE,
    ${storyAdEnabledColumn},
    ${storyAdProbabilityColumn},
    ${storyToolColumn},
    ${storyTranscriptColumn},
    revision INTEGER NOT NULL,
    PRIMARY KEY (tool_key, id)
  ) STRICT`;
const photoToolUsageSchema = (name) => `
  CREATE TABLE IF NOT EXISTS ${name}_usage (
    openid TEXT PRIMARY KEY NOT NULL,
    free_used INTEGER NOT NULL CHECK (free_used >= 0),
    reward_uses INTEGER NOT NULL CHECK (reward_uses >= 0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ${name}_submissions (
    openid TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    organization_id TEXT REFERENCES organizations(id),
    category_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('ready', 'ad_required', 'exempt')),
    reward_uses INTEGER NOT NULL CHECK (reward_uses BETWEEN 1 AND 50),
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (openid, submission_id)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX IF NOT EXISTS ${name}_submissions_expiry ON ${name}_submissions (expires_at);
`;
const collections = new Map([
  ['mmw_config', {}],
  ['mmw_accounts', {
    role: "json_extract(body, '$.role')",
  }],
  ['mmw_parent_links', {
    parentOpenid: "json_extract(body, '$.parentOpenid')",
    studentId: "json_extract(body, '$.studentId')",
    active: "json_extract(body, '$.active')",
  }],
  ['mmw_enrollment_requests', {
    openid: "json_extract(body, '$.openid')",
    createdAt: "json_extract(body, '$.createdAt')",
  }],
  ['mmw_students', {
    active: "json_extract(body, '$.active')",
    teacherOpenid: "json_extract(body, '$.teacherOpenid')",
    teacherOpenids: `CASE WHEN json_type(body, '$.teacherOpenids') = 'array' THEN json_extract(body, '$.teacherOpenids')
      ELSE json_array(json_extract(body, '$.teacherOpenid')) END`,
  }],
  ['mmw_days', {
    studentId: "json_extract(body, '$.studentId')",
    date: "json_extract(body, '$.date')",
  }],
  ['mmw_assignments', {
    studentId: "json_extract(body, '$.studentId')",
    date: "json_extract(body, '$.date')",
    createdAt: "json_extract(body, '$.createdAt')",
    archivedAt: "json_extract(body, '$.archivedAt')",
  }],
  ['mmw_posts', {
    type: "json_extract(body, '$.type')",
    date: "json_extract(body, '$.date')",
    createdAt: "json_extract(body, '$.createdAt')",
    archivedAt: "json_extract(body, '$.archivedAt')",
  }],
  ['mmw_invites', {}],
  ['mmw_uploads', {}],
  ['mmw_weekly_menus', {}],
  ['mmw_finance_stages', {}],
  ['mmw_finance_bills', {
    stageId: "json_extract(body, '$.stageId')",
    studentId: "json_extract(body, '$.studentId')",
    createdAt: "json_extract(body, '$.createdAt')",
  }],
  ['mmw_finance_events', {
    billId: "json_extract(body, '$.billId')",
    createdAt: "json_extract(body, '$.createdAt')",
  }],
  ['mmw_meal_expenses', {
    date: "json_extract(body, '$.date')",
    createdAt: "json_extract(body, '$.createdAt')",
    archivedAt: "json_extract(body, '$.archivedAt')",
    category: "json_extract(body, '$.category')",
  }],
  ['mmw_meal_expense_receipts', {
    expenseId: "json_extract(body, '$.expenseId')",
    expiresAt: "json_extract(body, '$.expiresAt')",
    discardedAt: "json_extract(body, '$.discardedAt')",
  }],
]);

const schema = `
  ${membershipOrderSchema}
  CREATE TABLE IF NOT EXISTS admin_accounts (
    username TEXT PRIMARY KEY NOT NULL,
    password_hash TEXT NOT NULL,
    organization_ids TEXT NOT NULL CHECK (json_valid(organization_ids) AND json_type(organization_ids) = 'array'),
    ${adminMenuColumn},
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    auth_version INTEGER NOT NULL,
    revision INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS admin_platform_credentials (
    username TEXT PRIMARY KEY NOT NULL,
    password_hash TEXT NOT NULL,
    auth_version INTEGER NOT NULL CHECK (auth_version > 0)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    owner_openid TEXT NOT NULL,
    archived_at INTEGER,
    code TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS organizations_owner ON organizations (owner_openid);

  CREATE TABLE IF NOT EXISTS platform_tool_catalog (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    categories TEXT NOT NULL CHECK (json_valid(categories) AND json_type(categories) = 'array')
  ) STRICT;

  ${photoToolUsageSchema('photo_solving')}
  ${photoToolUsageSchema('handwriting_erase')}

  CREATE TABLE IF NOT EXISTS platform_tool_icons (
    id TEXT PRIMARY KEY NOT NULL,
    storage_organization_id TEXT NOT NULL,
    storage_id TEXT NOT NULL,
    mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp'))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS platform_stories ${storyTableDefinition};

  CREATE TABLE IF NOT EXISTS documents (
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    body TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
    PRIMARY KEY (organization_id, collection, id)
  ) WITHOUT ROWID, STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS global_invite_token ON documents (id)
    WHERE collection = 'mmw_invites';
  CREATE UNIQUE INDEX IF NOT EXISTS global_enrollment_request ON documents (id)
    WHERE collection = 'mmw_enrollment_requests';
  CREATE INDEX IF NOT EXISTS enrollment_requests_by_account
    ON documents (json_extract(body, '$.openid'), organization_id)
    WHERE collection = 'mmw_enrollment_requests';
  CREATE INDEX IF NOT EXISTS parent_links_by_parent
    ON documents (organization_id, json_extract(body, '$.parentOpenid'), json_extract(body, '$.active'))
    WHERE collection = 'mmw_parent_links';
  CREATE INDEX IF NOT EXISTS parent_links_by_child
    ON documents (organization_id, json_extract(body, '$.studentId'), json_extract(body, '$.active'))
    WHERE collection = 'mmw_parent_links';
  CREATE INDEX IF NOT EXISTS students_active ON documents
    (organization_id, json_extract(body, '$.active'), id)
    WHERE collection = 'mmw_students';
  CREATE INDEX IF NOT EXISTS students_teacher_active ON documents
    (organization_id, json_extract(body, '$.active'), json_extract(body, '$.teacherOpenid'), id)
    WHERE collection = 'mmw_students';
  CREATE INDEX IF NOT EXISTS assignments_by_day ON documents
    (organization_id, json_extract(body, '$.studentId'), json_extract(body, '$.date'),
     json_extract(body, '$.createdAt'), id)
    WHERE collection = 'mmw_assignments';
  CREATE INDEX IF NOT EXISTS feedback_by_day ON documents
    (organization_id, json_extract(body, '$.studentId'), json_extract(body, '$.date'), id)
    WHERE collection = 'mmw_days';
  CREATE INDEX IF NOT EXISTS posts_by_type_date ON documents
    (organization_id, json_extract(body, '$.type'), json_extract(body, '$.date') DESC,
     json_extract(body, '$.createdAt') DESC, id DESC)
    WHERE collection = 'mmw_posts';
  CREATE UNIQUE INDEX IF NOT EXISTS finance_bills_by_stage_student ON documents
    (organization_id, json_extract(body, '$.stageId'), json_extract(body, '$.studentId'))
    WHERE collection = 'mmw_finance_bills';
  CREATE INDEX IF NOT EXISTS finance_bills_by_student ON documents
    (organization_id, json_extract(body, '$.studentId'), json_extract(body, '$.createdAt') DESC)
    WHERE collection = 'mmw_finance_bills';
  CREATE INDEX IF NOT EXISTS finance_events_by_bill ON documents
    (organization_id, json_extract(body, '$.billId'), json_extract(body, '$.createdAt') DESC)
    WHERE collection = 'mmw_finance_events';
  CREATE INDEX IF NOT EXISTS meal_expenses_by_date ON documents
    (organization_id, json_extract(body, '$.date') DESC, json_extract(body, '$.createdAt') DESC, id DESC)
    WHERE collection = 'mmw_meal_expenses' AND json_extract(body, '$.archivedAt') IS NULL;
  CREATE INDEX IF NOT EXISTS meal_expense_receipts_by_expiry ON documents
    (organization_id, json_extract(body, '$.expiresAt'))
    WHERE collection = 'mmw_meal_expense_receipts' AND json_extract(body, '$.expenseId') IS NULL
    AND json_extract(body, '$.discardedAt') IS NULL;

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    openid TEXT NOT NULL,
    organization_id TEXT REFERENCES organizations(id),
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);

  CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY NOT NULL) STRICT;
`;

const enabledMembershipAccount = "json_type(account.body, '$.active') IS NOT 'false'";
const parentMembershipAccount = "json_extract(account.body, '$.role') = 'parent'";
const teacherMembershipAccount = `
  json_extract(account.body, '$.role') = 'teacher'
  AND COALESCE(json_extract(account.body, '$.status'), 'active') = 'active'
  AND json_extract(account.body, '$.archivedAt') IS NULL
`;
const activeParentLinkForAccount = `
  link.organization_id = account.organization_id AND link.collection = 'mmw_parent_links'
  AND json_extract(link.body, '$.parentOpenid') = account.id AND json_type(link.body, '$.active') = 'true'
`;
const activeStudentForLink = `
  JOIN documents AS student ON student.organization_id = link.organization_id AND student.collection = 'mmw_students'
    AND student.id = json_extract(link.body, '$.studentId') AND json_type(student.body, '$.active') = 'true'
`;

const membership = `
  FROM organizations AS organization
  JOIN documents AS account
    ON account.organization_id = organization.id AND account.collection = 'mmw_accounts' AND account.id = ?
  WHERE organization.archived_at IS NULL AND ${enabledMembershipAccount}
    AND (
      (${teacherMembershipAccount})
      OR (
        ${parentMembershipAccount}
        AND EXISTS (
          SELECT 1 FROM documents AS link ${activeStudentForLink}
          WHERE ${activeParentLinkForAccount}
        )
      )
    )
`;

function membershipOrderStudent({ parentLink, parentProfile, ...student }) {
  const link = JSON.parse(parentLink);
  const profile = parentProfile ? JSON.parse(parentProfile) : {};
  const parent = { guardianName: '', relationship: '', ...contacts({
    ...link,
    guardianName: link.guardianName ?? profile.guardianName,
    contact1: link.contact1 ?? profile.contact1,
    contact2: link.contact2 ?? profile.contact2,
  }) };
  return { ...student, parent: Object.fromEntries(Object.entries(parent)
    .map(([key, value]) => [key, typeof value === 'string' ? value : ''])) };
}

function migrateOrganizations(connection) {
  connection.exec('BEGIN IMMEDIATE');
  try {
    const columns = connection.prepare('PRAGMA table_info(organizations)').all().map(({ name }) => name);
    if (!columns.includes('archived_at')) connection.exec('ALTER TABLE organizations ADD COLUMN archived_at INTEGER');
    if (!columns.includes('code')) connection.exec('ALTER TABLE organizations ADD COLUMN code TEXT');
    connection.exec(`CREATE UNIQUE INDEX IF NOT EXISTS active_organization_code
      ON organizations (COALESCE(code, id)) WHERE archived_at IS NULL`);
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

function migrateAdminMenuKeys(connection) {
  const hasMenuKeys = () => connection.prepare('PRAGMA table_info(admin_accounts)').all()
    .some(({ name }) => name === 'menu_keys');
  if (hasMenuKeys()) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    if (!hasMenuKeys()) connection.exec(`ALTER TABLE admin_accounts ADD COLUMN ${adminMenuColumn}`);
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

function migrateStories(connection) {
  const columnDefinitions = {
    ad_enabled: storyAdEnabledColumn, ad_probability: storyAdProbabilityColumn,
    tool_key: storyToolColumn, transcript: storyTranscriptColumn,
  };
  const columns = () => connection.prepare('PRAGMA table_info(platform_stories)').all();
  const hasScopedIds = schema => schema.some(({ name, pk }) => name === 'tool_key' && pk > 0);
  if (hasScopedIds(columns())) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    const current = columns();
    if (!hasScopedIds(current)) {
      const existing = new Set(current.map(({ name }) => name));
      for (const [name, definition] of Object.entries(columnDefinitions)) {
        if (!existing.has(name)) connection.exec(`ALTER TABLE platform_stories ADD COLUMN ${definition}`);
      }
      const fields = 'id, title, description, sort_order, published, cover_id, cover_mime, audio_id, ad_enabled, ad_probability, tool_key, transcript, revision';
      connection.exec(`
        CREATE TABLE platform_stories_by_tool ${storyTableDefinition};
        INSERT INTO platform_stories_by_tool (${fields}) SELECT ${fields} FROM platform_stories;
        DROP TABLE platform_stories;
        ALTER TABLE platform_stories_by_tool RENAME TO platform_stories;
      `);
    }
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

function migratePublicToolSubmissions(connection) {
  const tools = ['photo_solving', 'handwriting_erase'];
  const requiresOrganization = (tool) => connection.prepare(`PRAGMA table_info(${tool}_submissions)`).all()
    .some(column => column.name === 'organization_id' && column.notnull);
  if (!tools.some(requiresOrganization)) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    for (const tool of tools.filter(requiresOrganization)) {
      const table = `${tool}_submissions`;
      connection.exec(`
        DROP INDEX IF EXISTS ${table}_expiry;
        ALTER TABLE ${table} RENAME TO ${table}_previous;
        ${photoToolUsageSchema(tool)}
        INSERT INTO ${table} (openid, submission_id, organization_id, category_id, state, reward_uses, expires_at)
        SELECT openid, submission_id, organization_id, category_id, state, reward_uses, expires_at FROM ${table}_previous;
        DROP TABLE ${table}_previous;
      `);
    }
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

function migratePlatformToolCatalog(connection) {
  const initialized = connection.prepare('SELECT 1 FROM platform_tool_catalog WHERE id = 1');
  if (initialized.get()) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    if (!initialized.get()) {
      const legacy = connection.prepare(`
        SELECT config.organization_id AS organizationId, json_extract(config.body, '$.categories') AS categories
        FROM documents AS config JOIN organizations AS organization ON organization.id = config.organization_id
        WHERE config.collection = 'mmw_config' AND config.id = 'utility-tools'
          AND organization.archived_at IS NULL AND json_type(config.body, '$.categories') = 'array'
        ORDER BY config.organization_id
      `).all();
      const oldIcon = connection.prepare(`
        SELECT json_extract(body, '$.mime') AS mime FROM documents
        WHERE organization_id = ? AND collection = 'mmw_uploads' AND id = ?
          AND json_extract(body, '$.linkType') = 'toolIcon' AND json_extract(body, '$.linkId') = 'utility-tools'
          AND json_extract(body, '$.state') = 'ready'
          AND json_extract(body, '$.mime') IN ('image/png', 'image/jpeg', 'image/webp')
      `);
      const insertIcon = connection.prepare(`
        INSERT OR IGNORE INTO platform_tool_icons (id, storage_organization_id, storage_id, mime)
        VALUES (?, ?, ?, ?)
      `);
      const usedIds = new Set();
      const signatures = new Set();
      const categories = [];
      // Keep distinct legacy categories and their icon sources. Original local records remain valid migration history.
      for (const record of legacy) {
        for (const category of JSON.parse(record.categories)) {
          if (!category || typeof category.id !== 'string' || !Array.isArray(category.tools)) continue;
          const tools = category.tools.filter((tool) => tool && typeof tool.key === 'string').map((tool) => {
            if (!tool.iconId) return tool;
            const icon = oldIcon.get(record.organizationId, tool.iconId);
            if (!icon) return { ...tool, iconId: '' };
            const iconId = recordId('platform-tool-icon', record.organizationId, tool.iconId);
            insertIcon.run(iconId, record.organizationId, tool.iconId, icon.mime);
            return { ...tool, iconId };
          });
          const signature = JSON.stringify([category.name, category.parentVisible, category.teacherVisible, tools]);
          if (signatures.has(signature)) continue;
          signatures.add(signature);
          const id = usedIds.has(category.id)
            ? recordId('platform-tool-category', record.organizationId, category.id) : category.id;
          usedIds.add(id);
          categories.push({ ...category, id, tools });
        }
      }
      connection.prepare('INSERT INTO platform_tool_catalog (id, revision, categories) VALUES (1, 0, ?)')
        .run(JSON.stringify(categories));
    }
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

function addPhotoSolvingToHomeworkCatalog(connection) {
  const migration = 'photo-solving-homework-tool-v1';
  const recorded = connection.prepare('SELECT 1 FROM schema_migrations WHERE name = ?');
  if (recorded.get(migration)) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    if (!recorded.get(migration)) {
      const { categories: json } = connection.prepare('SELECT categories FROM platform_tool_catalog WHERE id = 1').get();
      const categories = JSON.parse(json);
      const existing = categories.some(category => Array.isArray(category.tools)
        && category.tools.some(tool => tool.key === 'photo-solving'));
      const homework = categories.find(category => category.name === '作业工具' && Array.isArray(category.tools));
      const canInsert = !existing && homework && homework.tools.length < 30;
      if (canInsert) {
        homework.tools.push({
          key: 'photo-solving',
          name: '拍照解题',
          icon: 'homework',
          iconId: '',
          parentVisible: true,
          teacherVisible: true,
          adEnabled: false,
        });
        connection.prepare('UPDATE platform_tool_catalog SET categories = ?, revision = revision + 1 WHERE id = 1')
          .run(JSON.stringify(categories));
      }
      if (existing || canInsert) {
        connection.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(migration);
      }
    }
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

function addHandwritingEraseToPhotoSolvingCategory(connection) {
  const migration = 'handwriting-erase-tool-v1';
  const recorded = connection.prepare('SELECT 1 FROM schema_migrations WHERE name = ?');
  if (recorded.get(migration)) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    if (!recorded.get(migration)) {
      const { categories: json } = connection.prepare('SELECT categories FROM platform_tool_catalog WHERE id = 1').get();
      const categories = JSON.parse(json);
      const hasTool = (category, key) => Array.isArray(category.tools) && category.tools.some(tool => tool.key === key);
      const existing = categories.some(category => hasTool(category, 'handwriting-erase'));
      const target = categories.find(category => hasTool(category, 'photo-solving'));
      if (!existing && target && target.tools.length < 30) {
        const index = target.tools.findIndex(tool => tool.key === 'photo-solving');
        const solve = target.tools[index];
        target.tools.splice(index + 1, 0, {
          key: 'handwriting-erase', name: '试卷手写擦除', icon: 'homework', iconId: '',
          parentVisible: solve.parentVisible, teacherVisible: solve.teacherVisible,
          adEnabled: solve.adEnabled, adProbability: solve.adProbability, teacherAdExempt: solve.teacherAdExempt,
          handwritingEraseAd: solve.photoSolvingAd,
        });
        connection.prepare('UPDATE platform_tool_catalog SET categories = ?, revision = revision + 1 WHERE id = 1')
          .run(JSON.stringify(categories));
      }
      connection.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(migration);
    }
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

function migrateMembership(connection, now) {
  const migration = 'parent-links-and-teachers-v1';
  const recorded = connection.prepare('SELECT 1 FROM schema_migrations WHERE name = ?');
  if (recorded.get(migration)) return;
  connection.exec('BEGIN IMMEDIATE');
  try {
    if (!recorded.get(migration)) {
      const insert = connection.prepare(`
        INSERT INTO documents (organization_id, collection, id, body) VALUES (?, ?, ?, ?)
        ON CONFLICT (organization_id, collection, id) DO NOTHING
      `);
      const owners = connection.prepare(`
        SELECT organization.id, organization.owner_openid AS openid, config.body AS profile
        FROM organizations AS organization
        LEFT JOIN documents AS config ON config.organization_id = organization.id
          AND config.collection = 'mmw_config' AND config.id = 'owner'
        WHERE organization.owner_openid <> ''
      `).all();
      const createdAt = now();
      for (const owner of owners) {
        const profile = JSON.parse(owner.profile || '{}');
        insert.run(owner.id, 'mmw_accounts', owner.openid, JSON.stringify({
          role: 'teacher', active: true, name: profile.name || '', phone: profile.phone || '', createdAt,
        }));
      }
      const legacyLinks = connection.prepare(`
        SELECT account.organization_id AS organizationId, account.id AS openid, account.body AS profile,
          student.id AS studentId, student.body AS student
        FROM documents AS account JOIN documents AS student
          ON student.organization_id = account.organization_id AND student.collection = 'mmw_students'
          AND student.id = json_extract(account.body, '$.studentId')
        WHERE account.collection = 'mmw_accounts' AND json_extract(account.body, '$.role') = 'parent'
          AND (json_extract(student.body, '$.parentOpenid') = account.id OR (
            json_type(student.body, '$.parentOpenids') = 'array' AND EXISTS (
              SELECT 1 FROM json_each(student.body, '$.parentOpenids') AS parent
              WHERE parent.type = 'text' AND parent.value = account.id
            )
          ))
      `).all();
      for (const link of legacyLinks) {
        const profile = JSON.parse(link.profile);
        const student = JSON.parse(link.student);
        const contact = student.parentOpenid === link.openid ? student : profile.parentProfile || {};
        insert.run(link.organizationId, 'mmw_parent_links', recordId('parent-link', link.openid, link.studentId), JSON.stringify({
          parentOpenid: link.openid, studentId: link.studentId, active: true,
          guardian: contact.guardian || '', contact1: contact.contact1 || '', contact2: contact.contact2 || '',
          createdAt: profile.createdAt || createdAt, updatedAt: profile.updatedAt || createdAt,
          guardianConsentAt: profile.guardianConsentAt || student.guardianConsentAt || null,
        }));
      }
      connection.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(migration);
    }
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
}

const and = Symbol('and');
const or = Symbol('or');
const lt = Symbol('lt');
const gte = Symbol('gte');
const lte = Symbol('lte');
const includes = Symbol('includes');
const rangeComparisons = [[lt, '<'], [gte, '>='], [lte, '<=']];
const command = Object.freeze({
  and: (criteria) => ({ [and]: criteria }),
  or: (criteria) => ({ [or]: criteria }),
  lt: (value) => ({ [lt]: value }),
  gte: (value) => ({ [gte]: value }),
  lte: (value) => ({ [lte]: value }),
  includes: (value) => ({ [includes]: value }),
});

function textKey(value, label, maximum = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) {
    throw new TypeError(label + '无效');
  }
  return value;
}

function organizationId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new TypeError('机构标识无效');
  }
  return value;
}

function fieldExpression(name, field) {
  if (field === '_id') return 'id';
  const fields = collections.get(name);
  if (!Object.hasOwn(fields, field)) throw new TypeError('未支持的查询字段');
  return fields[field];
}

function parameter(value) {
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'string' || Number.isFinite(value)) return value;
  throw new TypeError('查询参数必须是字符串、数字、布尔值或空值');
}

function whereSql(name, criterion, bindings) {
  if (!criterion || typeof criterion !== 'object' || Array.isArray(criterion)) {
    throw new TypeError('查询条件无效');
  }
  const connector = Object.hasOwn(criterion, and) ? and : Object.hasOwn(criterion, or) ? or : null;
  if (connector) {
    const parts = criterion[connector];
    if (!Array.isArray(parts)) throw new TypeError('组合查询条件必须为数组');
    if (parts.length === 0) return connector === and ? '1' : '0';
    return '(' + parts.map((part) => whereSql(name, part, bindings))
      .join(connector === and ? ' AND ' : ' OR ') + ')';
  }
  const comparisons = Object.entries(criterion).map(([field, value]) => {
    const column = fieldExpression(name, field);
    if (value === null) return column + ' IS NULL';
    if (value && typeof value === 'object') {
      if (Object.hasOwn(value, includes)) {
        bindings.push(parameter(value[includes]));
        return 'EXISTS (SELECT 1 FROM json_each(' + column + ') WHERE value = ?)';
      }
      const comparison = rangeComparisons.find(([operator]) => Object.hasOwn(value, operator));
      if (comparison) {
        const [operator, sql] = comparison;
        bindings.push(parameter(value[operator]));
        return column + ' ' + sql + ' ?';
      }
    }
    bindings.push(parameter(value));
    return column + ' = ?';
  });
  return comparisons.length ? '(' + comparisons.join(' AND ') + ')' : '1';
}

function queryCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('分页参数无效');
  return value;
}

function documentBody(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('文档内容无效');
  const { _id, ...body } = data;
  return body;
}

function unpackDocument(row) {
  return row ? { ...JSON.parse(row.body), _id: row.id } : null;
}

function plain(row) {
  return row ? { ...row } : null;
}

function adminAccount(row) {
  return row ? {
    username: row.username,
    passwordHash: row.password_hash,
    organizationIds: JSON.parse(row.organization_ids),
    menuKeys: JSON.parse(row.menu_keys),
    active: row.active === 1,
    authVersion: row.auth_version,
    revision: row.revision,
  } : null;
}

function storyRecord(row) {
  return row ? { ...row, published: row.published === 1, adEnabled: row.adEnabled === 1 } : null;
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function openStore({ filename, now = Date.now }) {
  if (typeof filename !== 'string' || !filename) throw new TypeError('数据库文件路径无效');
  if (typeof now !== 'function') throw new TypeError('时钟无效');
  if (filename !== ':memory:') {
    mkdirSync(dirname(filename), { mode: 0o700, recursive: true });
    closeSync(openSync(filename, 'a', 0o600));
  }
  const connection = new DatabaseSync(filename);
  try {
    connection.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
    if (filename !== ':memory:' && connection.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
      throw new Error('未能启用 SQLite WAL 日志');
    }
    connection.exec(schema);
    migratePublicToolSubmissions(connection);
    migrateOrganizations(connection);
    migrateAdminMenuKeys(connection);
    migrateStories(connection);
    migrateMembershipOrderAmounts(connection);
    connection.exec('CREATE INDEX IF NOT EXISTS stories_by_tool ON platform_stories (tool_key, sort_order, id)');
    migrateMembership(connection, now);
    migratePlatformToolCatalog(connection);
    addPhotoSolvingToHomeworkCatalog(connection);
    addHandwritingEraseToPhotoSolvingCategory(connection);
  } catch (error) {
    connection.close();
    throw error;
  }

  const readDocument = connection.prepare(
    'SELECT id, body FROM documents WHERE organization_id = ? AND collection = ? AND id = ?'
  );
  const writeDocument = connection.prepare(`
    INSERT INTO documents (organization_id, collection, id, body) VALUES (?, ?, ?, ?)
    ON CONFLICT (organization_id, collection, id) DO UPDATE SET body = excluded.body
  `);
  const addOrganization = connection.prepare(`
    INSERT INTO organizations (id, name, owner_openid, code) VALUES (?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `);
  const organizationIdExists = connection.prepare('SELECT 1 FROM organizations WHERE id = ?');
  const readOrganization = connection.prepare(
    `SELECT ${organizationsFields}, ${organizationCodeField}
     FROM organizations AS organization WHERE organization.id = ? AND organization.archived_at IS NULL`
  );
  const readOrganizations = connection.prepare(`
    SELECT ${organizationsFields}, ${organizationCodeField},
      (SELECT count(*) FROM documents AS teacher
       WHERE teacher.organization_id = organization.id AND teacher.collection = 'mmw_accounts'
         AND json_extract(teacher.body, '$.role') = 'teacher'
         AND COALESCE(json_extract(teacher.body, '$.status'), 'active') = 'active'
         AND json_extract(teacher.body, '$.archivedAt') IS NULL
         AND json_type(teacher.body, '$.active') IS NOT 'false') AS teacherCount,
      (SELECT count(*) FROM documents AS student
       WHERE student.organization_id = organization.id AND student.collection = 'mmw_students'
         AND json_extract(student.body, '$.active') = 1) AS studentCount
    FROM organizations AS organization
    WHERE organization.archived_at IS NULL
    ORDER BY organization.name, organization.id
  `);
  const updateOrganizationName = connection.prepare(`
    UPDATE organizations SET name = ? WHERE id = ? AND archived_at IS NULL
    RETURNING id, COALESCE(code, id) AS code, name, owner_openid AS ownerOpenid
  `);
  const archiveOrganization = connection.prepare(`
    UPDATE organizations SET archived_at = COALESCE(archived_at, ?) WHERE id = ? RETURNING id
  `);
  const clearOrganizationSessions = connection.prepare('UPDATE sessions SET organization_id = NULL WHERE organization_id = ?');
  const revokeOrganizationAdminGrants = connection.prepare(`
    UPDATE admin_accounts
    SET organization_ids = (
      SELECT json_group_array(entry.value) FROM json_each(admin_accounts.organization_ids) AS entry WHERE entry.value <> ?
    ), revision = revision + 1
    WHERE EXISTS (SELECT 1 FROM json_each(admin_accounts.organization_ids) AS entry WHERE entry.value = ?)
  `);
  const organizationsFor = connection.prepare(
    `SELECT ${organizationsFields} ${membership} ORDER BY organization.name, organization.id`
  );
  const organizationFor = connection.prepare(
    `SELECT 1 ${membership} AND organization.id = ?`
  );
  const parentLinkUpdatedAt = "CAST(COALESCE(json_extract(link.body, '$.updatedAt'), json_extract(link.body, '$.createdAt'), 0) AS INTEGER)";
  const parentLinkCreatedAt = "CAST(json_extract(link.body, '$.createdAt') AS INTEGER)";
  const prepareParentStudents = (source, filters, order) => connection.prepare(`
    WITH bindings AS (
      SELECT account.id AS openid, student.id,
        CAST(COALESCE(json_extract(student.body, '$.name'), '') AS TEXT) AS name,
        organization.id AS organizationId, organization.name AS organizationName, link.body AS parentLink,
        CASE WHEN json_type(account.body, '$.parentProfile') = 'object'
          THEN json_extract(account.body, '$.parentProfile') END AS parentProfile,
        ${parentLinkUpdatedAt} AS linkUpdatedAt, ${parentLinkCreatedAt} AS linkCreatedAt, link.id AS linkId,
        ROW_NUMBER() OVER (
          PARTITION BY account.id, organization.id, student.id
          ORDER BY ${parentLinkUpdatedAt} DESC, ${parentLinkCreatedAt} DESC, link.id DESC
        ) AS rank
      FROM ${source}
      JOIN documents AS link ON ${activeParentLinkForAccount}
      ${activeStudentForLink}
      WHERE organization.archived_at IS NULL AND ${enabledMembershipAccount} AND ${parentMembershipAccount}
        AND json_extract(account.body, '$.archivedAt') IS NULL AND json_extract(student.body, '$.archivedAt') IS NULL
        ${filters}
    )
    SELECT openid, id, name, organizationId, organizationName, parentLink, parentProfile
    FROM bindings WHERE rank = 1 ORDER BY ${order}
  `);
  const membershipAccounts = `JOIN documents AS account ON account.organization_id = organization.id
    AND account.collection = 'mmw_accounts'`;
  const readOrderStudents = prepareParentStudents(`
    json_each(?) AS buyer CROSS JOIN organizations AS organization
    ${membershipAccounts} AND account.id = buyer.value
  `, '', 'organizationName, organizationId, name, id');
  const readOrderTeachers = connection.prepare(`
    SELECT account.id AS openid, CAST(COALESCE(json_extract(account.body, '$.name'), '') AS TEXT) AS name,
      organization.id AS organizationId, organization.name AS organizationName
    FROM json_each(?) AS buyer CROSS JOIN organizations AS organization
    ${membershipAccounts} AND account.id = buyer.value
    WHERE organization.archived_at IS NULL AND ${enabledMembershipAccount} AND ${teacherMembershipAccount}
    ORDER BY organizationName, organizationId
  `);
  const auditAccountCandidates = connection.prepare(`
    SELECT DISTINCT account.id AS openid
    FROM organizations AS organization ${membershipAccounts}
    WHERE organization.archived_at IS NULL AND ${enabledMembershipAccount}
      AND (${parentMembershipAccount} OR (${teacherMembershipAccount}))
  `);
  const auditOrganizationName = connection.prepare('SELECT name FROM organizations WHERE id = ?');
  const auditOrganizationNames = connection.prepare(`
    SELECT organization.id, organization.name FROM json_each(?) AS requested
    JOIN organizations AS organization ON organization.id = requested.value
    WHERE organization.archived_at IS NULL
  `);
  const readGrantParentStudents = prepareParentStudents(`
    organizations AS organization ${membershipAccounts}
  `, 'AND organization.id = ? AND (? IS NULL OR account.id = ?)',
  'linkUpdatedAt DESC, linkCreatedAt DESC, linkId DESC, name, id');
  const inviteOrganization = connection.prepare(`
    SELECT ${organizationsFields}
    FROM documents AS invite JOIN organizations AS organization ON organization.id = invite.organization_id
    WHERE organization.archived_at IS NULL AND invite.collection = 'mmw_invites'
      AND invite.id = ? AND json_extract(invite.body, '$.kind') = 'enrollment'
  `);
  const enrollmentOrganizations = connection.prepare(`
    SELECT DISTINCT ${organizationsFields}
    FROM documents AS request JOIN organizations AS organization ON organization.id = request.organization_id
    WHERE organization.archived_at IS NULL AND request.collection = 'mmw_enrollment_requests'
      AND json_extract(request.body, '$.openid') = ?
  `);
  const enrollmentOrganization = connection.prepare(`
    SELECT ${organizationsFields}
    FROM documents AS request JOIN organizations AS organization ON organization.id = request.organization_id
    WHERE organization.archived_at IS NULL AND request.collection = 'mmw_enrollment_requests'
      AND request.id = ? AND json_extract(request.body, '$.openid') = ?
  `);
  const insertSession = connection.prepare('INSERT INTO sessions (id, openid, expires_at) VALUES (?, ?, ?)');
  const readSession = connection.prepare(`SELECT ${sessionFields} FROM sessions WHERE id = ? AND expires_at > ?`);
  const updateSession = connection.prepare(`
    UPDATE sessions SET organization_id = ? WHERE id = ? AND expires_at > ? RETURNING ${sessionFields}
  `);
  const deleteExpiredSessions = connection.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const readAdminAccount = connection.prepare('SELECT * FROM admin_accounts WHERE username = ?');
  const readAdminAccounts = connection.prepare('SELECT * FROM admin_accounts ORDER BY username');
  const insertAdminAccount = connection.prepare(`
    INSERT INTO admin_accounts (username, password_hash, organization_ids, menu_keys, active, auth_version, revision)
    VALUES (?, ?, ?, ?, ?, 0, 0) ON CONFLICT (username) DO NOTHING RETURNING *
  `);
  const writeAdminAccount = connection.prepare(`
    UPDATE admin_accounts
    SET password_hash = ?, organization_ids = ?, menu_keys = ?, active = ?, auth_version = ?, revision = revision + 1
    WHERE username = ? AND revision = ? RETURNING *
  `);
  const readPlatformAdminCredential = connection.prepare(`
    SELECT password_hash AS passwordHash, auth_version AS authVersion FROM admin_platform_credentials WHERE username = ?
  `);
  const writePlatformAdminCredential = connection.prepare(`
    INSERT INTO admin_platform_credentials (username, password_hash, auth_version) VALUES (?, ?, ?)
    ON CONFLICT (username) DO UPDATE SET password_hash = excluded.password_hash, auth_version = excluded.auth_version
  `);
  const readPlatformToolCatalog = connection.prepare('SELECT revision, categories FROM platform_tool_catalog WHERE id = 1');
  const writePlatformToolCatalog = connection.prepare(`
    UPDATE platform_tool_catalog SET revision = revision + 1, categories = ? WHERE id = 1 AND revision = ?
    RETURNING revision
  `);
  function photoToolUsage(name, permitCode, permitMessage) {
    const readUsage = connection.prepare(`
      SELECT free_used AS freeUsed, reward_uses AS rewardUses FROM ${name}_usage WHERE openid = ?
    `);
    const writeUsage = connection.prepare(`
      INSERT INTO ${name}_usage (openid, free_used, reward_uses) VALUES (?, ?, ?)
      ON CONFLICT (openid) DO UPDATE SET free_used = excluded.free_used, reward_uses = excluded.reward_uses
    `);
    const readSubmission = connection.prepare(`
      SELECT organization_id AS organizationId, category_id AS categoryId, state, reward_uses AS rewardUses
      FROM ${name}_submissions WHERE openid = ? AND submission_id = ? AND expires_at > ?
    `);
    const expire = connection.prepare(`DELETE FROM ${name}_submissions WHERE expires_at <= ?`);
    const writeSubmission = connection.prepare(`
      INSERT INTO ${name}_submissions (openid, submission_id, organization_id, category_id, state, reward_uses, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (openid, submission_id) DO UPDATE SET state = excluded.state, expires_at = excluded.expires_at
      WHERE organization_id IS excluded.organization_id AND category_id = excluded.category_id
    `);
    return (id, run) => ({
      read: (openid) => run(() => plain(readUsage.get(openid))),
      write: (openid, { freeUsed, rewardUses }) => run(() => writeUsage.run(openid, freeUsed, rewardUses)),
      readSubmission: (openid, submissionId, time) => run(() => plain(readSubmission.get(openid, submissionId, time))),
      writeSubmission: (openid, submissionId, { categoryId, state, rewardUses, expiresAt }, time) => run(() => {
        expire.run(time);
        if (!writeSubmission.run(openid, submissionId, id, categoryId, state, rewardUses, expiresAt).changes) {
          fail(permitCode, permitMessage);
        }
      }),
    });
  }
  const photoSolvingUsage = photoToolUsage('photo_solving', 'PHOTO_SOLVING_PERMIT_REQUIRED', '请重新提交本次解题。');
  const handwritingEraseUsage = photoToolUsage('handwriting_erase', 'HANDWRITING_ERASE_PERMIT_REQUIRED', '请重新提交本次擦除。');
  const readPlatformToolIcon = connection.prepare(`
    SELECT storage_organization_id AS organizationId, storage_id AS id, mime FROM platform_tool_icons WHERE id = ?
  `);
  const insertPlatformToolIcon = connection.prepare(`
    INSERT INTO platform_tool_icons (id, storage_organization_id, storage_id, mime) VALUES (?, ?, ?, ?)
  `);
  const storyFields = `id, tool_key AS toolKey, title, description, transcript, sort_order AS "order", published, cover_id AS coverId,
    cover_mime AS coverMime, audio_id AS audioId, ad_enabled AS adEnabled, ad_probability AS adProbability, revision`;
  const storyFilter = `
    WHERE tool_key = ? AND (published = ? OR ? IS NULL) AND (instr(lower(title), lower(?)) > 0 OR instr(lower(description), lower(?)) > 0)
  `;
  const countStories = connection.prepare(`SELECT count(*) AS total FROM platform_stories ${storyFilter}`);
  const readStories = connection.prepare(`
    SELECT ${storyFields} FROM platform_stories ${storyFilter} ORDER BY sort_order, id LIMIT ? OFFSET ?
  `);
  const readStory = connection.prepare(`SELECT ${storyFields} FROM platform_stories WHERE id = ? AND tool_key = ?`);
  const readStoryAsset = connection.prepare(`
    SELECT ${storyFields} FROM platform_stories WHERE (? = 0 OR published = 1) AND (cover_id = ? OR audio_id = ?)
  `);
  const insertStory = connection.prepare(`
    INSERT INTO platform_stories (id, tool_key, title, description, transcript, sort_order, published, cover_id, cover_mime, audio_id,
      ad_enabled, ad_probability, revision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT (tool_key, id) DO NOTHING RETURNING ${storyFields}
  `);
  const updateStory = connection.prepare(`
    UPDATE platform_stories SET title = ?, description = ?, transcript = ?, sort_order = ?, published = ?, cover_id = ?, cover_mime = ?,
      audio_id = ?, ad_enabled = ?, ad_probability = ?, revision = revision + 1
    WHERE id = ? AND tool_key = ? AND revision = ? RETURNING ${storyFields}
  `);
  const deleteStory = connection.prepare(`DELETE FROM platform_stories WHERE id = ? AND tool_key = ? RETURNING ${storyFields}`);

  const transactionContext = new AsyncLocalStorage();
  let queue = Promise.resolve();
  let closing = null;

  function schedule(operation) {
    if (transactionContext.getStore()?.active) {
      return Promise.reject(new Error('请通过当前 SQLite 事务对象进行操作'));
    }
    if (closing) return Promise.reject(new Error('SQLite 存储已关闭'));
    // Ordinary reads also queue so they cannot observe uncommitted changes on this connection.
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  async function inTransaction(operation) {
    connection.exec('BEGIN IMMEDIATE');
    try {
      const result = await operation();
      connection.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        connection.exec('ROLLBACK');
      } catch (rollbackError) {
        if (!rollbackError.message.includes('no transaction is active')) {
          throw new AggregateError([error, rollbackError], 'SQLite 事务回滚失败');
        }
      }
      throw error;
    }
  }

  function save(id, name, key, body) {
    writeDocument.run(id, name, key, JSON.stringify(body));
  }

  const toolMembershipOrders = membershipOrders(connection, schedule, inTransaction, {
    readStudents: openids => readOrderStudents.all(JSON.stringify(openids)).map(membershipOrderStudent),
    readTeachers: openids => readOrderTeachers.all(JSON.stringify(openids)),
  });
  const toolMembershipGrants = membershipGrants(connection, schedule, inTransaction, (id, parentId, keyword) => {
    if (!readOrganization.get(id)) fail('NOT_FOUND', '机构不存在');
    const parents = new Map();
    const matched = new Set();
    for (const row of readGrantParentStudents.all(id, parentId, parentId)) {
      const { openid, organizationName, name, parent } = membershipOrderStudent(row);
      const guardianName = parent.guardianName || parent.guardian;
      const { contact1, contact2 } = parent;
      if (!parents.has(openid)) parents.set(openid, {
        id: openid, organizationName, guardianName, contact1, contact2, studentNames: [],
      });
      parents.get(openid).studentNames.push(name);
      if ([guardianName, contact1, contact2, name].some(value => value.toLowerCase().includes(keyword))) matched.add(openid);
    }
    return [...parents.values()].filter(({ id }) => matched.has(id)).sort((a, b) =>
      a.guardianName.localeCompare(b.guardianName, 'zh-CN') || a.id.localeCompare(b.id));
  });

  function platformToolCatalog() {
    const { revision, categories } = readPlatformToolCatalog.get();
    return { revision, categories: JSON.parse(categories) };
  }

  function document(run, id, name, key) {
    textKey(key, '文档标识');
    return {
      get: () => run(() => ({ data: unpackDocument(readDocument.get(id, name, key)) })),
      set: ({ data }) => run(() => {
        save(id, name, key, documentBody(data));
        return { _id: key };
      }),
      update: ({ data }) => run(() => {
        const existing = unpackDocument(readDocument.get(id, name, key));
        if (!existing) return { stats: { updated: 0 } };
        save(id, name, key, { ...documentBody(existing), ...documentBody(data) });
        return { stats: { updated: 1 } };
      }),
    };
  }

  function query(run, id, name, { where = '1', bindings = [], order = [], skip = 0, limit = -1 } = {}) {
    return {
      where(criterion) {
        const parameters = [];
        const clause = whereSql(name, criterion, parameters);
        return query(run, id, name, { where: clause, bindings: parameters, order, skip, limit });
      },
      orderBy(field, direction = 'asc') {
        if (direction !== 'asc' && direction !== 'desc') throw new TypeError('排序方向无效');
        const clause = fieldExpression(name, field) + ' ' + direction;
        return query(run, id, name, { where, bindings, order: [...order, clause], skip, limit });
      },
      skip(value) {
        return query(run, id, name, { where, bindings, order, skip: queryCount(value), limit });
      },
      limit(value) {
        return query(run, id, name, { where, bindings, order, skip, limit: queryCount(value) });
      },
      get: () => run(() => {
        const sort = order.length ? order.join(', ') : 'id ASC';
        // The collection appears as a literal so SQLite can choose the partial indexes above.
        const statement = connection.prepare(`
          SELECT id, body FROM documents WHERE organization_id = ? AND collection = '${name}'
          AND ${where} ORDER BY ${sort} LIMIT ? OFFSET ?
        `);
        return { data: statement.all(id, ...bindings, limit, skip).map(unpackDocument) };
      }),
    };
  }

  function reader(id, run) {
    return {
      command,
      getPlatformToolCatalog: () => run(platformToolCatalog),
      getPlatformToolIcon: (id) => run(() => plain(readPlatformToolIcon.get(id))),
      hasToolMembership: (openid) => run(() => toolMembershipOrders.hasActive(openid)),
      photoSolvingUsage: photoSolvingUsage(id, run),
      handwritingEraseUsage: handwritingEraseUsage(id, run),
      collection(name) {
        if (!collections.has(name)) throw new TypeError('未支持的数据集合');
        return {
          ...query(run, id, name),
          doc: (key) => document(run, id, name, key),
        };
      },
    };
  }

  function runReaderTransaction(resolveId, operation) {
    return schedule(() => inTransaction(async () => {
      const id = resolveId();
      const state = { active: true };
      const run = async (statement) => {
        if (!state.active || transactionContext.getStore() !== state) {
          throw new Error('SQLite 事务对象已失效');
        }
        return statement();
      };
      try {
        return await transactionContext.run(state, () => operation(reader(id, run), id));
      } finally {
        state.active = false;
      }
    }));
  }

  function scope(id) {
    organizationId(id);
    function requireActiveOrganization() {
      if (!readOrganization.get(id)) fail('NOT_FOUND', '机构不存在');
    }
    return {
      ...reader(id, (operation) => schedule(() => {
        requireActiveOrganization();
        return operation();
      })),
      runTransaction(operation, { activeOrganization = false } = {}) {
        return runReaderTransaction(() => {
          if (activeOrganization && !readOrganization.get(id)) fail('NOT_FOUND', '机构不存在');
          requireActiveOrganization();
          return id;
        }, tx => operation(tx));
      },
    };
  }

  return {
    scope,
    runToolTransaction(openid, requestedId, operation, useDefaultOrganization = true) {
      return runReaderTransaction(() => {
        if (requestedId && organizationFor.get(openid, requestedId)) return requestedId;
        return useDefaultOrganization ? organizationsFor.get(openid)?.id ?? null : null;
      }, operation);
    },
    toolMembershipOrders,
    toolMembershipGrants,
    hasToolMembership: (openid) => schedule(() => toolMembershipOrders.hasActive(openid)),
    getPlatformToolCatalog: () => schedule(platformToolCatalog),
    updatePlatformToolCatalog: ({ revision, categories }) => schedule(() => inTransaction(() => {
      if (platformToolCatalog().revision !== revision) fail('CONFLICT', '平台工具目录已更新，请刷新后重试');
      const iconIds = new Set(categories.flatMap(({ tools }) => tools.map(({ iconId }) => iconId).filter(Boolean)));
      for (const id of iconIds) {
        if (!readPlatformToolIcon.get(id)) fail('INVALID_UPLOAD', '工具图标不存在，请重新上传');
      }
      const updated = writePlatformToolCatalog.get(JSON.stringify(categories), revision);
      return { revision: updated.revision, categories };
    })),
    getPlatformToolIcon: (id) => schedule(() => plain(readPlatformToolIcon.get(id))),
    createPlatformToolIcon: (iconId, { organizationId, id, mime }) => schedule(() =>
      insertPlatformToolIcon.run(iconId, organizationId, id, mime)),
    listStories: ({ keyword, published, page, pageSize, toolKey = storyToolKey }) => schedule(() => {
      const publishedValue = published == null ? null : Number(published);
      const filter = [toolKey, publishedValue, publishedValue, keyword, keyword];
      const { total } = countStories.get(...filter);
      const start = (page - 1) * pageSize;
      const items = start < total ? readStories.all(...filter, pageSize, start).map(storyRecord) : [];
      return { items, total, page, pageSize, hasMore: start + pageSize < total };
    }),
    findStory: (id, toolKey = storyToolKey) => schedule(() => storyRecord(readStory.get(id, toolKey))),
    findStoryAsset: (id, publishedOnly) => schedule(() => storyRecord(readStoryAsset.get(Number(publishedOnly), id, id))),
    createStory: ({ id, toolKey = storyToolKey, title, description, transcript = '', order, published,
      coverId, coverMime, audioId, adEnabled = false, adProbability = 0 }) => schedule(() =>
      storyRecord(insertStory.get(id, toolKey, title, description, transcript, order, Number(published), coverId, coverMime, audioId,
        Number(adEnabled), adProbability))),
    updateStory: ({ id, toolKey, revision, title, description, transcript, order, published,
      coverId, coverMime, audioId, adEnabled, adProbability }) => schedule(() =>
      storyRecord(updateStory.get(title, description, transcript, order, Number(published), coverId, coverMime, audioId,
        Number(adEnabled), adProbability, id, toolKey, revision))),
    deleteStory: (id, toolKey = storyToolKey) => schedule(() => storyRecord(deleteStory.get(id, toolKey))),
    createOrganization: ({ id: code, name, ownerOpenid = '', reuseArchivedCode = true }) => schedule(() => inTransaction(() => {
      organizationId(code);
      const title = textKey(name, '机构名称', 80).trim();
      if (ownerOpenid) textKey(ownerOpenid, '老师标识');
      // Preserve the original ID for existing references and give a recreated organization a fresh scope.
      const idInUse = organizationIdExists.get(code);
      const id = idInUse ? `org-${randomBytes(16).toString('hex')}` : code;
      if ((!reuseArchivedCode && idInUse) || !addOrganization.run(id, title, ownerOpenid, code).changes) {
        const error = new Error('机构编号已存在');
        error.code = 'ORGANIZATION_EXISTS';
        throw error;
      }
      save(id, 'mmw_config', organizationToolSettingsKey, newOrganizationToolSettings);
      if (ownerOpenid) save(id, 'mmw_accounts', ownerOpenid, { role: 'teacher', active: true, createdAt: now() });
      return { id, code, name: title, ownerOpenid };
    })),
    findOrganization: (id) => schedule(() => plain(readOrganization.get(organizationId(id)))),
    listOrganizations: () => schedule(() => readOrganizations.all().map(plain)),
    renameOrganization: (id, name) => schedule(() =>
      plain(updateOrganizationName.get(textKey(name, '机构名称', 80).trim(), organizationId(id)))
    ),
    archiveOrganization: (id) => schedule(() => inTransaction(() => {
      organizationId(id);
      if (!archiveOrganization.get(now(), id)) return false;
      clearOrganizationSessions.run(id);
      revokeOrganizationAdminGrants.run(id, id);
      return true;
    })),
    listOrganizationsFor: (openid) => schedule(() => {
      textKey(openid, '微信账号标识');
      return organizationsFor.all(openid).map(plain);
    }),
    findAuditWechatBindings: (references, referenceFor) => schedule(() => {
      const matches = new Map();
      for (const candidate of auditAccountCandidates.iterate()) {
        const reference = referenceFor(candidate.openid);
        if (references.has(reference)) matches.set(candidate.openid, reference);
        if (matches.size === references.size) break;
      }
      const bindings = new Map();
      if (!matches.size) return bindings;
      const openids = JSON.stringify([...matches.keys()]);
      for (const { openid, id, name, organizationId, organizationName } of readOrderStudents.all(openids)) {
        const reference = matches.get(openid);
        if (!bindings.has(reference)) bindings.set(reference, []);
        bindings.get(reference).push({ role: 'parent', studentId: id, studentName: name, organizationId, organizationName });
      }
      for (const { openid, name, organizationId, organizationName } of readOrderTeachers.all(openids)) {
        const reference = matches.get(openid);
        if (!bindings.has(reference)) bindings.set(reference, []);
        bindings.get(reference).push({ role: 'teacher', name, organizationId, organizationName });
      }
      return bindings;
    }),
    readAuditOrganizationNames: (ids) => schedule(() => auditOrganizationNames.all(JSON.stringify(ids)).map(plain)),
    readAuditSubject: (organization, studentId) => schedule(() => {
      const organizationName = auditOrganizationName.get(organization)?.name ?? null;
      const student = studentId && readDocument.get(organization, businessCollections.students, studentId);
      const studentName = student ? JSON.parse(student.body).name : null;
      return { organizationId: organization, organizationName, studentId, studentName };
    }),
    findInviteOrganization: (token) => schedule(() =>
      typeof token === 'string' && token.length > 0 && token.length <= 128
        ? plain(inviteOrganization.get(token)) : null
    ),
    listEnrollmentOrganizations: (openid) => schedule(() => enrollmentOrganizations.all(openid).map(plain)),
    findEnrollmentOrganization: (id, openid) => schedule(() => plain(enrollmentOrganization.get(id, openid))),
    createSession: (openid) => schedule(() => {
      textKey(openid, '微信账号标识');
      const currentTime = now();
      const token = randomBytes(32).toString('base64url');
      const id = tokenHash(token);
      const expiresAt = currentTime + sessionLifetime;
      deleteExpiredSessions.run(currentTime);
      insertSession.run(id, openid, expiresAt);
      return { token, session: { id, openid, organizationId: null, expiresAt } };
    }),
    getSession: (token) => schedule(() =>
      typeof token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(token)
        ? plain(readSession.get(tokenHash(token), now())) : null
    ),
    setSessionOrganization: (sessionId, id) => schedule(() => inTransaction(() => {
      if (typeof sessionId !== 'string' || !/^[a-f0-9]{64}$/.test(sessionId)) return null;
      if (id !== null) organizationId(id);
      const time = now();
      const session = readSession.get(sessionId, time);
      if (!session || (id !== null && !organizationFor.get(session.openid, id))) return null;
      return plain(updateSession.get(id, sessionId, time));
    })),
    findAdminAccount: (username) => schedule(() => adminAccount(readAdminAccount.get(username))),
    listAdminAccounts: () => schedule(() => readAdminAccounts.all().map(adminAccount)),
    createAdminAccount: ({ username, passwordHash, organizationIds, menuKeys = defaultAdminMenuKeys, active }) => schedule(() => inTransaction(() => {
      if (organizationIds.some((id) => !readOrganization.get(id))) fail('INVALID_INPUT', '所选机构不存在，请刷新列表后重试');
      return adminAccount(insertAdminAccount.get(
        username, passwordHash, JSON.stringify(organizationIds), JSON.stringify(menuKeys), Number(active)
      ));
    })),
    updateAdminAccount: (username, revision, { passwordHash, organizationIds, menuKeys, active, authVersion }) => schedule(() => inTransaction(() => {
      if (organizationIds.some((id) => !readOrganization.get(id))) fail('INVALID_INPUT', '所选机构不存在，请刷新列表后重试');
      return adminAccount(writeAdminAccount.get(
        passwordHash, JSON.stringify(organizationIds), JSON.stringify(menuKeys), Number(active), authVersion, username, revision
      ));
    })),
    findPlatformAdminCredential: (username) => schedule(() => plain(readPlatformAdminCredential.get(username))),
    updatePlatformAdminPassword: (username, authVersion, passwordHash) => schedule(() => inTransaction(() => {
      if ((readPlatformAdminCredential.get(username)?.authVersion ?? 0) !== authVersion) return false;
      writePlatformAdminCredential.run(username, passwordHash, authVersion + 1);
      return true;
    })),
    close() {
      if (transactionContext.getStore()?.active) {
        return Promise.reject(new Error('SQLite 事务结束前无法关闭存储'));
      }
      if (!closing) closing = queue.then(() => connection.close());
      return closing;
    },
  };
}

module.exports = { openStore };
