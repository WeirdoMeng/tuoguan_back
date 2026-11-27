import writeExcelFile from 'write-excel-file/node';

const categoryLabels = { ingredients: '食材采购', catering: '外购餐食', supplies: '餐具耗材', other: '其他支出' };
const receiptLabels = { with: '有凭证', without: '无凭证' };
const headerStyle = { backgroundColor: '#174536', textColor: '#FFFFFF', fontWeight: 'bold', alignVertical: 'center', height: 27 };
const metadataStyle = { backgroundColor: '#EEF4E9', textColor: '#18372D', alignVertical: 'center' };
const totalStyle = { ...metadataStyle, backgroundColor: '#DDEDD7', fontWeight: 'bold', height: 26 };

function textCell(value, style) {
  return { ...style, value: value ?? '', type: String, format: '@', wrap: true };
}

function countCell(value, style) {
  return { ...style, value, type: Number, align: 'right', format: '#,##0' };
}

function moneyCell(cents, style) {
  return { ...style, value: cents / 100, type: Number, align: 'right', format: '"¥"#,##0.00' };
}

function titleRow(title, width) {
  return [textCell(title, { ...headerStyle, columnSpan: width, fontSize: 18, height: 34 }), ...Array(width - 1).fill(null)];
}

function metadataRow(label, value, width) {
  const style = { ...metadataStyle, height: value.length > 35 ? 44 : 23 };
  return [textCell(label, { ...style, fontWeight: 'bold' }), textCell(value, { ...style, columnSpan: width - 1 }), ...Array(width - 2).fill(null)];
}

function sheet(sheetName, widths, headings, metadata, entries, total) {
  return {
    sheet: sheetName,
    columns: widths.map(width => ({ width })),
    showGridLines: false,
    stickyRowsCount: 2 + metadata.length,
    orientation: 'landscape',
    data: [
      titleRow('餐食费用 · ' + sheetName, widths.length),
      ...metadata.map(([label, value]) => metadataRow(label, value, widths.length)),
      headings.map(value => textCell(value, headerStyle)),
      ...entries,
      total,
    ],
  };
}

function rowStyle(index, height = 22) {
  return { alignVertical: 'center', textColor: '#18372D', backgroundColor: index % 2 ? '#F4F7F1' : '#FFFFFF', height };
}

export async function createMealExpenseWorkbook({ organizationName, filters, records, summary }) {
  const metadata = [
    ['所属机构', organizationName],
    ['费用月份', filters.month],
    ['费用类别', categoryLabels[filters.category] || '全部类别'],
    ['凭证状态', receiptLabels[filters.receiptStatus] || '全部'],
    ['搜索关键词', filters.search || '全部记录'],
  ];
  const categoryRows = summary.categories
    .filter(item => !filters.category || filters.category === item.category)
    .map(({ category, amount, count }, index) => {
      const style = rowStyle(index);
      return [textCell(categoryLabels[category], style), countCell(count, style), moneyCell(amount, style)];
    });
  const details = records.map((record, index) => {
    const noteLines = record.note.split('\n').reduce((lines, part) => lines + Math.max(1, Math.ceil(part.length / 30)), 0);
    const style = rowStyle(index, Math.min(300, Math.max(24, noteLines * 16 + 6)));
    return [
      textCell(record.date, style), textCell(categoryLabels[record.category], style), moneyCell(record.amount, style),
      textCell(record.merchant, style), textCell(record.handler, style), textCell(record.note, style),
      countCell(record.assetIds.length, style),
    ];
  });
  return writeExcelFile([
    sheet('汇总', [25, 24, 26], ['费用类别', '支出笔数', '支出金额（元）'], metadata, categoryRows,
      [textCell('合计', totalStyle), countCell(summary.count, totalStyle), moneyCell(summary.total, totalStyle)]),
    sheet('支出明细', [16, 17, 20, 30, 20, 66, 14], ['支出日期', '费用类别', '支出金额（元）', '收款方', '经手人', '备注', '凭证张数'],
      metadata, details, [textCell('合计', totalStyle), textCell('', totalStyle), moneyCell(summary.total, totalStyle),
        ...Array.from({ length: 4 }, () => textCell('', totalStyle))]),
  ]).toBuffer();
}
