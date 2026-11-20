'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createBusiness } = require('../src/business');
const { createEnrollment } = require('../src/enrollment');
const { openStore } = require('../src/store');

test('启动迁移旧负责人和多家长档案，重启后不会复活已撤销的绑定', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tuoguan-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'legacy.sqlite');
  const alpha = 'legacy-center';
  const studentId = 'a'.repeat(32);
  const otherId = 'b'.repeat(32);
  const teacher = 'legacy-owner';
  const primary = 'legacy-primary';
  const secondary = 'legacy-secondary';
  const connection = new DatabaseSync(filename);
  try {
    connection.exec(`
      CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, owner_openid TEXT NOT NULL) STRICT;
      CREATE TABLE documents (organization_id TEXT NOT NULL REFERENCES organizations(id), collection TEXT NOT NULL,
        id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (organization_id,collection,id)) WITHOUT ROWID, STRICT;
    `);
    connection.prepare('INSERT INTO organizations VALUES (?, ?, ?)').run(alpha, '旧版托管', teacher);
    const save = (collection, id, data) =>
      connection.prepare('INSERT INTO documents VALUES (?, ?, ?, ?)').run(alpha, collection, id, JSON.stringify(data));
    const student = { name: '旧版学生', age: 8, school: '测试小学', grade: '二年级', active: true };
    save('mmw_students', studentId, {
      ...student, parentOpenid: primary, parentOpenids: [secondary], teacherOpenid: teacher,
      guardian: '原家长', contact1: '10000001',
    });
    save('mmw_students', otherId, { ...student, teacherOpenid: 'another-teacher' });
    save('mmw_accounts', primary, { role: 'parent', active: true, studentId });
    save('mmw_accounts', secondary, {
      role: 'parent', active: true, studentId, parentProfile: { guardian: '第二家长', contact1: '10000002' },
    });
    save('mmw_config', 'owner', { openid: teacher, name: '原负责人' });
  } finally {
    connection.close();
  }

  let store = openStore({ filename });
  try {
    const organization = await store.findOrganization(alpha);
    const db = store.scope(alpha);
    const business = createBusiness({ db, organization });
    const enrollment = createEnrollment({ db, organization });
    const { data: oldOwner } = await business.execute({ action: 'getSession' }, teacher);
    assert.equal(oldOwner.role, 'teacher');
    assert.equal(oldOwner.teacher.name, '原负责人');
    const { data: assigned } = await business.execute({ action: 'listStudents' }, teacher);
    assert.deepEqual(assigned.items.map(({ id }) => id), [studentId]);
    const denied = await business.execute({ action: 'getStudent', studentId: otherId }, teacher);
    assert.equal(denied.error.code, 'FORBIDDEN');
    assert.deepEqual((await enrollment.listStudentParents(studentId)).items.map(({ contact1 }) => contact1).sort(),
      ['10000001', '10000002']);
    await enrollment.unlinkParent(studentId, primary);
  } finally {
    await store.close();
  }

  store = openStore({ filename });
  try {
    assert.deepEqual(await store.listOrganizationsFor(primary), []);
    assert.deepEqual((await store.listOrganizationsFor(secondary)).map(({ id }) => id), [alpha]);
    const organization = await store.findOrganization(alpha);
    const { data } = await createBusiness({ db: store.scope(alpha), organization })
      .execute({ action: 'getSession' }, secondary);
    assert.equal(data.student.contact1, '10000002');
  } finally {
    await store.close();
  }
});
