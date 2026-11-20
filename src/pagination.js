'use strict';

const { fail } = require('./validation');

function requestsPage(input = {}) {
  return input.page !== undefined || input.pageSize !== undefined;
}

function pageItems(items, input = {}) {
  const page = Number(input.page ?? 1);
  const requestedSize = Number(input.pageSize ?? 20);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(requestedSize) || requestedSize < 1) {
    fail('INVALID_INPUT', '分页参数无效');
  }
  const pageSize = Math.min(requestedSize, 50);
  const start = (page - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    total: items.length,
    page,
    pageSize,
    hasMore: start + pageSize < items.length,
  };
}

module.exports = { requestsPage, pageItems };
