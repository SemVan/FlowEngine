import { api } from './api.js';
const navigationLinks = [...document.querySelectorAll('.topbar nav a')];
const navToggle = document.getElementById('nav-toggle');
const navSections = document.querySelector('.service-nav');
const navItems = [...document.querySelectorAll('#main-navigation > a'), navSections.querySelector('summary')];
const iconPaths = [
  'M3 6h14M3 14h14M7 3v6m6 2v6',
  'M3 3h5v5H3zM12 12h5v5h-5zM5.5 8v6.5H12',
  'm7 5-5 5 5 5m6-10 5 5-5 5',
  'm3 5 5 5-5 5m7 0h7',
  'M3 5h14M3 10h14M3 15h14m-9-12v4m5 1v4m-7 1v4'
];
navItems.forEach((item, index) => {
  item.title = item.textContent.trim();
  const label = document.createElement('span');
  label.className = 'nav-label';
  label.textContent = item.title;
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 20 20');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(icon.namespaceURI, 'path');
  path.setAttribute('d', iconPaths[index]);
  icon.append(path);
  item.replaceChildren(icon, label);
});
function setNav(compact) {
  document.body.classList.toggle('nav-compact', compact);
  navToggle.setAttribute('aria-expanded', String(!compact));
  navToggle.title = navToggle.ariaLabel = compact ? 'Развернуть навигацию' : 'Свернуть навигацию';
}
let compact = Boolean(document.querySelector('#procedure-builder')) || innerWidth <= 760;
try { const value = localStorage.getItem('flowengine.navCompact'); if (value !== null) compact = value === '1'; } catch {}
setNav(compact);
function toggleNav() {
  setNav(!document.body.classList.contains('nav-compact'));
  try { localStorage.setItem('flowengine.navCompact', document.body.classList.contains('nav-compact') ? '1' : '0'); } catch {}
}
navToggle.addEventListener('click', toggleNav);
navSections.querySelector('summary').addEventListener('click', event => {
  if (document.body.classList.contains('nav-compact')) { event.preventDefault(); toggleNav(); navSections.open = true; }
});
function updateCurrentLink() {
  const pageLinks = navigationLinks.filter(link => link.pathname === location.pathname);
  const current = pageLinks.find(link => link.hash === location.hash)
    || pageLinks.find(link => !link.hash);
  for (const link of navigationLinks) {
    link.classList.toggle('current', link === current);
    if (link === current) link.setAttribute('aria-current', link.hash ? 'location' : 'page');
    else link.removeAttribute('aria-current');
  }
  const section = current?.closest('.service-nav');
  if (section) section.open = true;
}
updateCurrentLink();
window.addEventListener('hashchange', updateCurrentLink);
api.state().then(s => {
  document.getElementById('active-profile').textContent = s.profile === 'default' ? 'Заводской' : s.profile;
  document.getElementById('session-mode').textContent = s.transport === 'mock' ? '● СИМУЛЯТОР · без оборудования' : `● ОБОРУДОВАНИЕ · ${s.port || s.transport}`;
}).catch(() => { document.getElementById('session-mode').textContent = 'Нет связи с движком'; });

const reconnect = document.getElementById('reconnect-btn');
const recoveryStatus = document.getElementById('reconnect-status');
let desktopSession;
reconnect.hidden = false;
fetch('/api/desktop/session').then(async response => {
  if (!response.ok) return;
  desktopSession = await response.json();
}).catch(() => {});
reconnect.addEventListener('click', async () => {
  if (document.body.dataset.profileDirty === 'true') {
    recoveryStatus.textContent = 'Сначала сохраните изменения профиля.';
    return;
  }
  reconnect.disabled = true;
  recoveryStatus.textContent = 'Восстанавливаем подключение…';
  try {
    const desktop = !!desktopSession;
    const response = await fetch(desktop ? '/api/desktop/reconnect' : '/api/reconnect', desktop ? {
      method:'POST', headers:{'X-Desktop-Token':desktopSession.token},
    } : {method:'POST'});
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || 'Не удалось переподключиться');
    recoveryStatus.textContent = 'Переподключено. Привязки координат сброшены; команды движения не повторяются.';
    if (!desktop) setTimeout(() => location.reload(), 250);
  } catch(error) {
    recoveryStatus.textContent = error.message;
    reconnect.disabled = false;
  }
});
