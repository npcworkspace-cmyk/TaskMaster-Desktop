// Open the built-in Sales Reports demo in the approved browser window.
// This audit reads report availability and saves its place after each row.
export async function run({ observe, checkpoint, progress, recovered }) {
  const months = ['10', '11', '12'];
  const snapshot = await observe({ scope: 'all', limit: 120 });
  const url = new URL(snapshot.url);
  if (snapshot.title !== '销售报表演示' || url.hostname !== '127.0.0.1' || url.pathname !== '/') {
    throw new Error('请先在当前窗口打开 TaskMaster Desktop 的销售报表演示。');
  }
  const rows = recovered?.rows ?? [];
  for (let index = recovered?.next ?? 0; index < months.length; index += 1) {
    const month = months[index];
    const label = month + ' 月销售报表';
    const controls = snapshot.elements.filter((element) =>
      element.role === 'button' && element.name === '下载'
        && String(element.context).includes(label));
    rows.push({
      report: label,
      downloadAvailable: controls.length === 1 && controls[0].state?.disabled !== true,
    });
    await checkpoint({ next: index + 1, rows });
    await progress({ done: index + 1, total: months.length });
  }
  return { reports: rows };
}
