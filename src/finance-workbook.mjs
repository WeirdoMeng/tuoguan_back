import writeExcelFile from 'write-excel-file/node';
const billStatuses = { unpaid: '待缴费', partial: '部分缴费', paid: '已结清' };

const OVERVIEW_COLUMNS = [
  ['收费阶段', 31], ['开始日期', 14], ['结束日期', 14], ['建账人数', 14],
  ['应收金额', 18], ['收款金额', 18], ['退款金额', 18], ['净实收', 18],
  ['未收金额', 18], ['收款率', 13],
];
const LEDGER_COLUMNS = [
  ['学生姓名', 23], ['学校', 29], ['年级', 14], ['应收金额', 18], ['收款金额', 18],
  ['退款金额', 18], ['净实收', 18], ['未收金额', 18], ['缴费状态', 14],
];

const SHEET_TITLE = '财务总览';
const HEADER_COLOR = '#174536';
const TEXT_COLOR = '#18372D';
const COLLECTED_COLOR = '#347653';
const OUTSTANDING_COLOR = '#8F3038';
const MONEY_FORMAT = '"¥"#,##0.00';
const RATE_FORMAT = '0.0%';
const HEADER_STYLE = { backgroundColor: HEADER_COLOR, textColor: '#FFFFFF', fontWeight: 'bold', alignVertical: 'center' };
const METADATA_STYLE = { alignVertical: 'center', textColor: TEXT_COLOR, backgroundColor: '#EEF4E9', height: 21 };
const TOTAL_STYLE = {
  alignVertical: 'center', textColor: TEXT_COLOR, backgroundColor: '#DDEDD7', fontWeight: 'bold',
  topBorderStyle: 'thin', topBorderColor: '#A0B9A2', height: 25,
};

function textCell(value, style) {
  return { ...style, value: value ?? '', type: String, format: '@' };
}

function dateCell(value, style) {
  if (!value) return { ...style, value: null };
  return {
    ...style,
    value: new Date(`${value}T00:00:00Z`),
    type: Date,
    format: 'yyyy-mm-dd',
    align: 'center',
  };
}

function numberCell(value, format, style) {
  return { ...style, value, type: Number, format, align: 'right' };
}

function moneyCell(cents, style) {
  return numberCell(cents / 100, MONEY_FORMAT, style);
}

function metadataRow(label, value, columns) {
  const style = { ...METADATA_STYLE, height: value?.length > 58 ? 34 : 21 };
  return [
    textCell(label, { ...style, fontWeight: 'bold' }),
    textCell(value, { ...style, columnSpan: columns.length - 1, wrap: true }),
    ...Array(columns.length - 2).fill(null),
  ];
}

function amounts({ due, paid, refunded, net, balance }, style) {
  return [
    moneyCell(due, style), moneyCell(paid, style), moneyCell(refunded, style),
    moneyCell(net, { ...style, textColor: COLLECTED_COLOR }),
    moneyCell(balance, balance > 0 ? { ...style, textColor: OUTSTANDING_COLOR } : style),
  ];
}

function overviewRow({ name, startDate, endDate }, totals, style) {
  return [
    textCell(name, { ...style, wrap: true }),
    dateCell(startDate, style),
    dateCell(endDate, style),
    numberCell(totals.count, '#,##0', style),
    ...amounts(totals, style),
    totals.due > 0 ? numberCell(totals.net / totals.due, RATE_FORMAT, style) : { ...style, value: null },
  ];
}

function titleRow(title, columns) {
  return columns.map((_, index) => index === 0
    ? textCell(title, { ...HEADER_STYLE, fontSize: 20, height: 34 })
    : { ...HEADER_STYLE, value: null });
}

function headingRow(columns) {
  return columns.map(([name], index) => textCell(name, {
    ...HEADER_STYLE, height: 26, align: index === 0 ? 'left' : 'center',
  }));
}

function detailStyle(index) {
  return { alignVertical: 'center', textColor: TEXT_COLOR, backgroundColor: index % 2 ? '#F4F7F1' : '#FFFFFF' };
}

function sheetOptions(sheet, columns, stickyRowsCount) {
  return {
    sheet,
    columns: columns.map(([, width]) => ({ width })),
    stickyRowsCount,
    stickyColumnsCount: 1,
    showGridLines: false,
    orientation: 'landscape',
  };
}

function truncate(text, length) {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
}

function stageSheetName(name, names) {
  const trim = (text) => text.replace(/^[\s']+|[\s']+$/g, '');
  const base = trim(name.replace(/[\[\]\\/:*?\u0000-\u001f]/g, '-')) || '收费阶段';
  let candidate = trim(truncate(base, 31));
  for (let number = 2; names.has(candidate.toLowerCase()); number += 1) {
    const suffix = ` (${number})`;
    candidate = trim(truncate(base, 31 - suffix.length)) + suffix;
  }
  names.add(candidate.toLowerCase());
  return candidate;
}

function ledgerSheet({ sheet, organizationName, stage, bills, totals, reportTotals = totals }) {
  const columns = LEDGER_COLUMNS;
  const removedPaid = reportTotals.paid - totals.paid;
  const removedRefunded = reportTotals.refunded - totals.refunded;
  const hasRemovedMoney = removedPaid !== 0 || removedRefunded !== 0;
  const data = [
    titleRow('学生账单', columns),
    metadataRow('机构', organizationName, columns),
    metadataRow('收费阶段', stage.name, columns),
    [
      textCell('开始日期', { ...METADATA_STYLE, fontWeight: 'bold' }), dateCell(stage.startDate, METADATA_STYLE),
      textCell('结束日期', { ...METADATA_STYLE, fontWeight: 'bold' }), dateCell(stage.endDate, METADATA_STYLE),
      ...Array.from({ length: columns.length - 4 }, () => ({ ...METADATA_STYLE, value: null })),
    ],
    metadataRow('统计口径', `有效账单 ${totals.count} 份，明细合计按本表账单统计。`, columns),
    headingRow(columns),
    ...bills.map((bill, index) => {
      const style = detailStyle(index);
      return [
        textCell(bill.studentName, { ...style, wrap: true }),
        textCell(bill.school, { ...style, wrap: true }),
        textCell(bill.grade, style),
        ...amounts(bill, style),
        textCell(billStatuses[bill.status], style),
      ];
    }),
    [
      textCell('明细合计', TOTAL_STYLE),
      { ...TOTAL_STYLE, value: null }, { ...TOTAL_STYLE, value: null },
      ...amounts(totals, TOTAL_STYLE),
      { ...TOTAL_STYLE, value: null },
    ],
  ];
  if (hasRemovedMoney) {
    data.push([
      textCell('仅计入财务总览', METADATA_STYLE),
      textCell('已移除账单的历史收款和退款', METADATA_STYLE),
      { ...METADATA_STYLE, value: null }, { ...METADATA_STYLE, value: null },
      moneyCell(removedPaid, METADATA_STYLE), moneyCell(removedRefunded, METADATA_STYLE),
      ...Array.from({ length: 3 }, () => ({ ...METADATA_STYLE, value: null })),
    ]);
  }
  return { ...sheetOptions(sheet, columns, 6), data };
}

export async function createFinanceOverviewWorkbook({ organizationName, totals, items }) {
  const columns = OVERVIEW_COLUMNS;
  const overview = {
    ...sheetOptions(SHEET_TITLE, columns, 4),
    data: [
      titleRow(SHEET_TITLE, columns),
      metadataRow('机构', organizationName, columns),
      metadataRow('统计口径', `已选 ${items.length} 个收费阶段 · 合计人数按建账人次相加 · 收款率为净实收除以应收`, columns),
      headingRow(columns),
      ...items.map(({ stage, totals: row }, index) => overviewRow(stage, row, detailStyle(index))),
      overviewRow({ name: '合计（建账人次）' }, totals, TOTAL_STYLE),
    ],
  };
  const names = new Set([SHEET_TITLE.toLowerCase(), 'history']);
  return writeExcelFile([overview, ...items.map(({ stage, bills, totals: reportTotals, ledgerTotals }) => ledgerSheet({
    sheet: stageSheetName(stage.name, names), organizationName, stage, bills, totals: ledgerTotals, reportTotals,
  }))]).toBuffer();
}

export async function createFinanceStageWorkbook({ organizationName, stage, items, totals }) {
  return writeExcelFile([ledgerSheet({ sheet: '学生账单', organizationName, stage, bills: items, totals })]).toBuffer();
}
