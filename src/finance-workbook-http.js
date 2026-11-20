'use strict';

const excelMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function sendOverviewWorkbook(res, organizationName, data) {
  const { createFinanceOverviewWorkbook } = await import('./finance-workbook.mjs');
  const bytes = await createFinanceOverviewWorkbook({ organizationName, ...data });
  return res.attachment('财务总览.xlsx').type(excelMime).send(bytes);
}

async function sendStageWorkbook(res, organizationName, data) {
  const { createFinanceStageWorkbook } = await import('./finance-workbook.mjs');
  const bytes = await createFinanceStageWorkbook({ organizationName, ...data });
  return res.attachment('收费台账.xlsx').type(excelMime).send(bytes);
}

module.exports = { sendOverviewWorkbook, sendStageWorkbook };
