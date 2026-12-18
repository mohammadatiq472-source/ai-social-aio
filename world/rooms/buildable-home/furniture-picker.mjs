import { catalogue } from './home-state.mjs';

export function createFurniturePicker(dialog, previews, itemStatus, onSelect) {
  const ids = Object.keys(catalogue);
  const image = dialog.querySelector('#item-image');
  const title = dialog.querySelector('#item-label');
  const status = dialog.querySelector('#item-status');
  const thumbnails = dialog.querySelector('#items');
  const categories = [...dialog.querySelectorAll('[data-category]')];
  const matches = {
    all: () => true,
    table: ({ type }) => type === 'table',
    chairs: ({ slot }) => slot === 'chairs',
    lights: ({ type, slot }) => type === 'lamp' || slot === 'pendant',
  };
  let category = 'all';
  let index = 0;
  let fromBackdrop = false;

  function showItem(nextIndex) {
    index = (nextIndex + ids.length) % ids.length;
    const id = ids[index];
    const { asset, label } = catalogue[id];
    image.src = previews[asset];
    image.alt = label;
    title.textContent = label;
    status.textContent = itemStatus(id);
    for (const button of thumbnails.children) {
      button.setAttribute('aria-pressed', String(button.dataset.item === id));
    }
  }

  function setCategory(value) {
    category = value;
    for (const button of categories) button.setAttribute('aria-pressed', String(button.dataset.category === category));
    for (const button of thumbnails.children) button.hidden = !matches[category](catalogue[button.dataset.item]);
    if (!matches[category](catalogue[ids[index]])) showItem(ids.findIndex((id) => matches[category](catalogue[id])));
  }
  function step(direction) {
    const visible = ids.filter((id) => matches[category](catalogue[id]));
    const next = (visible.indexOf(ids[index]) + direction + visible.length) % visible.length;
    showItem(ids.indexOf(visible[next]));
  }

  for (const [i, id] of ids.entries()) {
    const { asset, label } = catalogue[id];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'thumbnail';
    button.dataset.item = id;
    button.setAttribute('aria-label', label);
    const thumbnail = document.createElement('img');
    thumbnail.src = previews[asset];
    thumbnail.alt = '';
    button.append(thumbnail);
    button.onclick = () => showItem(i);
    thumbnails.append(button);
  }

  for (const button of categories) button.onclick = () => setCategory(button.dataset.category);
  dialog.querySelector('#shop-prev').onclick = () => step(-1);
  dialog.querySelector('#shop-next').onclick = () => step(1);
  dialog.querySelector('#shop-close').onclick = () => dialog.close();
  dialog.querySelector('#shop-select').onclick = () => {
    dialog.close();
    onSelect(ids[index]);
  };
  function backdropHit(event) {
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom);
  }
  dialog.onpointerdown = (event) => { fromBackdrop = backdropHit(event); };
  dialog.onclick = (event) => {
    if (fromBackdrop && backdropHit(event)) dialog.close();
    fromBackdrop = false;
  };
  dialog.onkeydown = (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    step(event.key === 'ArrowLeft' ? -1 : 1);
  };

  return (preferred) => {
    setCategory('all');
    showItem(preferred ? ids.indexOf(preferred) : index);
    dialog.showModal();
  };
}
