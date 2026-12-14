import { EVENTS, filterEvents } from './events.js';

const grid = document.querySelector('#event-grid');
const search = document.querySelector('#search');
const filters = [...document.querySelectorAll('[data-category]')];
const dialog = document.querySelector('#details');
const message = document.querySelector('#link-message');
let category = 'All';
let opener = null;
const dateText = date => new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(date));
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function render() {
  const matches = filterEvents(EVENTS, search.value, category);
  filters.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.category === category)));
  grid.replaceChildren(...matches.map(event => {
    const article = element('article', 'event-card');
    const illustration = element('div', `event-illustration illustration-${event.category.toLowerCase()}`);
    illustration.setAttribute('aria-hidden', 'true');
    illustration.append(element('span', 'motif motif-one'), element('span', 'motif motif-two'), element('span', 'motif motif-three'));
    const body = element('div', 'event-body');
    const meta = element('div', 'event-meta');
    meta.append(element('span', 'category-label', event.category), element('span', '', event.duration));
    const title = element('h3', '', event.title);
    const date = element('p', 'event-date');
    const time = element('time', '', dateText(event.date)); time.dateTime = event.date;
    date.append(time, document.createTextNode(` · ${event.time}`));
    const button = element('button', 'details-button', 'See workshop');
    button.type = 'button'; button.setAttribute('aria-label', `See workshop: ${event.title}`);
    button.addEventListener('click', () => { opener = button; showDetails(event.id, true); });
    body.append(meta, title, element('p', 'event-summary', event.summary), date, element('p', 'event-venue', event.venue), button);
    article.append(illustration, body); return article;
  }));
  document.querySelector('#empty-state').hidden = matches.length !== 0;
  document.querySelector('#results-count').textContent = `${matches.length} ${matches.length === 1 ? 'workshop' : 'workshops'}${category === 'All' ? '' : ` in ${category}`}${search.value.trim() ? ` matching “${search.value.trim()}”` : ''}`;
}
function resetFilters() { category = 'All'; search.value = ''; render(); search.focus(); }
filters.forEach(button => button.addEventListener('click', () => { category = button.dataset.category; render(); }));
search.addEventListener('input', render);
document.querySelector('#reset').addEventListener('click', resetFilters);
document.querySelector('#empty-reset').addEventListener('click', resetFilters);

function showDetails(id, updateUrl = false) {
  const event = EVENTS.find(item => item.id === id);
  if (!event) {
    message.hidden = false; message.textContent = 'That workshop is not available. Explore the six sample workshops below.';
    if (dialog.open) dialog.close(); return;
  }
  message.hidden = true;
  for (const key of ['title', 'category', 'summary', 'description', 'bring', 'access']) document.querySelector(`#detail-${key}`).textContent = event[key];
  const facts = document.querySelector('#detail-facts');
  facts.replaceChildren();
  for (const [label, value] of [['When', `${dateText(event.date)}, ${event.time}`], ['Where', event.venue], ['Cost', event.price]]) facts.append(element('dt', '', label), element('dd', '', value));
  document.querySelector('#detail-link').href = `#event=${event.id}`;
  if (updateUrl) history.pushState(null, '', `#event=${event.id}`);
  if (!dialog.open) dialog.showModal();
}
function closeDetails() {
  dialog.close();
  if (location.hash.startsWith('#event=')) history.replaceState(null, '', `${location.pathname}${location.search}`);
  (opener?.isConnected ? opener : search).focus(); opener = null;
}
document.querySelector('#close-details').addEventListener('click', closeDetails);
dialog.addEventListener('cancel', event => { event.preventDefault(); closeDetails(); });
function followHash() {
  if (location.hash.startsWith('#event=')) {
    let id; try { id = decodeURIComponent(location.hash.slice(7)); } catch { id = ''; }
    showDetails(id);
  } else if (dialog.open) closeDetails();
}
window.addEventListener('hashchange', followHash);
window.addEventListener('popstate', followHash);
render(); followHash();
