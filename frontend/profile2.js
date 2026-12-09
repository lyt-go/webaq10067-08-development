const segments = [['南麓', 205, 420], ['风口', 420, 388]];
export function renderProfile(container) {
  const list = document.createElement('ol');
  for (const [name, start, finish] of segments) {
    const row = document.createElement('li');
    row.textContent = `${name}：${start} 至 ${finish} 米`;
    list.append(row);
  }
  container.replaceChildren(list);
}
