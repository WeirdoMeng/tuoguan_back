'use strict';

function studentTeacherIds(student) {
  if (Array.isArray(student.teacherOpenids)) return student.teacherOpenids;
  return typeof student.teacherOpenid === 'string' && student.teacherOpenid ? [student.teacherOpenid] : [];
}

function studentTeacherAssignment(teacherOpenids) {
  return { teacherOpenids, teacherOpenid: teacherOpenids[0] ?? null };
}

module.exports = { studentTeacherIds, studentTeacherAssignment };
