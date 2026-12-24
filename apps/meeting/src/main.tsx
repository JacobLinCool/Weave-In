import '@fontsource-variable/jost/index.css';
import '@fontsource-variable/azeret-mono/index.css';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import './style.css';

const root = document.querySelector('#root');
if (!root) throw new Error('The application root element is missing.');

const page = /^\/about\/?$/u.test(window.location.pathname)
  ? import('./about').then((module) => createElement(module.AboutPage))
  : import('./App').then((module) => createElement(module.App, { early: readEarlyInput() }));

const earlyField = (name: string) => root.querySelector<HTMLInputElement>(`input[name="${name}"]`);
function readEarlyInput() {
  return { displayName: earlyField('displayName')?.value, roomCode: earlyField('roomCode')?.value };
}
// Until the app loads, submitting the prerendered form would reload the page and drop what was typed.
const holdSubmit = (event: Event): void => event.preventDefault();
root.addEventListener('submit', holdSubmit);

// The built HTML carries prerendered public markup; keep it until the page can replace it.
void page.then((element) => {
  const active = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
  const [start, end] = [active?.selectionStart ?? null, active?.selectionEnd ?? null];
  flushSync(() => createRoot(root).render(element));
  root.removeEventListener('submit', holdSubmit);
  const field = active?.name ? earlyField(active.name) : null;
  if (field) { field.focus({ preventScroll: true }); field.setSelectionRange(start, end); }
}, () => {
  for (const control of root.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) {
    control.disabled = true;
  }
  const alert = document.createElement('p');
  alert.className = 'error-notice error-notice--page';
  alert.setAttribute('role', 'alert');
  alert.textContent = 'This page could not finish loading. Reload the page to try again.';
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload page';
  reload.addEventListener('click', () => window.location.reload());
  alert.appendChild(reload);
  root.insertBefore(alert, root.firstChild);
});
