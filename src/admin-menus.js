'use strict';

const personnelMenuKey = 'personnel';
const financeMenuKey = 'finance';
const mealsMenuKey = 'meals';
const toolsMenuKey = 'tools';
const defaultAdminMenuKeys = Object.freeze([personnelMenuKey]);
const institutionAdminMenuKeys = Object.freeze([personnelMenuKey, financeMenuKey, mealsMenuKey]);
const allAdminMenuKeys = Object.freeze([...institutionAdminMenuKeys, toolsMenuKey]);

function filterInstitutionMenuKeys(keys) {
  return keys.filter((key) => institutionAdminMenuKeys.includes(key));
}

module.exports = {
  personnelMenuKey, financeMenuKey, mealsMenuKey, toolsMenuKey, defaultAdminMenuKeys, allAdminMenuKeys,
  institutionAdminMenuKeys, filterInstitutionMenuKeys,
};
