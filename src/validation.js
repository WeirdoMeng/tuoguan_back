'use strict';

const grades = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '初一', '初二', '初三'];
const gradeNumerals = '一二三四五六七八九';

class BusinessError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new BusinessError(code, message);
}

function text(value, field, maximum, required = false) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    fail('INVALID_INPUT', field + '格式不正确');
  }
  const result = (value || '').trim();
  if (required && !result) fail('INVALID_INPUT', '请填写' + field);
  if (result.length > maximum) fail('INVALID_INPUT', field + '内容过长');
  return result;
}

function phone(value, field, required) {
  const result = text(value, field, 32, required);
  if (result && !/^1[3-9]\d{9}$/.test(result)) {
    fail('INVALID_INPUT', field + '须为有效的 11 位手机号');
  }
  return result;
}

function parentFields(value, partial = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT', '请填写家长资料');
  const fields = {};
  if (!partial || Object.hasOwn(value, 'contact1')) fields.contact1 = phone(value.contact1, '家长联系电话 1', true);
  if (!partial || Object.hasOwn(value, 'contact2')) fields.contact2 = phone(value.contact2, '家长联系电话 2', false);
  if (Object.hasOwn(value, 'guardianName') || Object.hasOwn(value, 'relationship')) {
    fields.guardianName = text(value.guardianName, '家长姓名', 30, true);
    fields.relationship = text(value.relationship, '与孩子关系', 20, true);
  } else if (Object.hasOwn(value, 'guardian')) {
    fields.guardian = text(value.guardian, '家长称呼', 30, true);
  } else if (!partial) {
    fail('INVALID_INPUT', '请填写家长姓名');
  }
  return fields;
}

function normalizedGrade(value) {
  const grade = String(value ?? '').normalize('NFKC').replace(/\s+/g, '');
  const number = /^([1-9一二三四五六七八九])(?:年级)?$/.exec(grade);
  const middle = /^(?:初中|初)([123一二三])(?:年级)?$/.exec(grade);
  const position = number?.[1] || middle?.[1];
  if (!position) return grade;
  const digit = Number(position);
  const index = Number.isNaN(digit) ? gradeNumerals.indexOf(position) : digit - 1;
  return grades[index + (middle ? 6 : 0)];
}

function schoolGrade(value) {
  const grade = normalizedGrade(text(value, '年级', 20, true));
  if (!grades.includes(grade)) fail('INVALID_INPUT', '请选择一年级至初三之间的年级');
  return grade;
}

function childFields(value, preserveGrade = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', '请填写孩子资料');
  }
  if ((typeof value.age !== 'number' && typeof value.age !== 'string') ||
      !/^\d{1,3}$/.test(String(value.age)) || Number(value.age) > 120) {
    fail('INVALID_INPUT', '请填写正确的年龄');
  }
  return {
    name: text(value.name, '孩子姓名', 30, true),
    age: Number(value.age),
    school: text(value.school, '学校', 60, true),
    grade: preserveGrade ? value.grade : schoolGrade(value.grade),
  };
}

function studentFields(value, previous) {
  const preserveGrade = Boolean(previous) && !Object.hasOwn(value, 'grade');
  return { ...childFields(previous ? { ...previous, ...value } : value, preserveGrade), ...parentFields(value, Boolean(previous)) };
}

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    fail('INVALID_DATE', '请选择有效日期');
  }
  const parsed = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
    fail('INVALID_DATE', '请选择有效日期');
  }
  return value;
}

function documentId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) {
    fail('INVALID_INPUT', '记录标识不正确');
  }
  return value;
}

function assetIds(value, label = '照片') {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    fail('INVALID_INPUT', label === '照片' ? '每条记录最多添加 20 张照片' : '每条记录最多添加 20 项附件');
  }
  const ids = value.map(documentId);
  if (new Set(ids).size !== ids.length) fail('INVALID_INPUT', label + '重复');
  return ids;
}

function requestId(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) {
    fail('INVALID_INPUT', '请求标识不正确');
  }
  return value;
}

function postType(value) {
  if (value !== 'meal' && value !== 'daily') fail('INVALID_INPUT', '请选择餐食或日常');
  return value;
}

function inviteType(value) {
  if (value !== 'teacher' && value !== 'parent') fail('INVALID_INPUT', '邀请类型不正确');
  return value;
}

function invalidInvite() {
  fail('INVITE_INVALID', '此二维码已失效，请联系邀请人重新发送');
}

function inviteToken(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{22}$/.test(value)) invalidInvite();
  return value;
}

module.exports = {
  BusinessError, fail, text, phone, childFields, studentFields, parentFields, day, documentId, assetIds, requestId,
  postType, inviteType, invalidInvite, inviteToken, normalizedGrade,
};
