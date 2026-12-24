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
// Remember the request and carry it out once the app can. An invitation shows a different form, so ask again there.
let early: 'create' | 'join' | null = null;
const holdSubmit = (event: Event): void => {
  event.preventDefault();
  if (new URLSearchParams(window.location.search).has('room')) return;
  early = ((event as SubmitEvent).submitter as HTMLButtonElement | null)?.value === 'create' ? 'create' : 'join';
};
root.addEventListener('submit', holdSubmit);
// Enter would submit through the form's first button, Create; in the code field it means Join.
const holdEnter = (event: KeyboardEvent): void => {
  if (event.key !== 'Enter' || event.isComposing || event.target !== earlyField('roomCode')) return;
  event.preventDefault();
  if (!new URLSearchParams(window.location.search).has('room')) early = 'join';
};
root.addEventListener('keydown', holdEnter as EventListener);

// The built HTML carries prerendered public markup; keep it until the page can replace it.
void page.then((element) => {
  const active = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
  const [start, end] = [active?.selectionStart ?? null, active?.selectionEnd ?? null];
  flushSync(() => createRoot(root).render(element));
  root.removeEventListener('submit', holdSubmit);
  root.removeEventListener('keydown', holdEnter as EventListener);
  const field = active?.name ? earlyField(active.name) : null;
  if (early) root.querySelector<HTMLButtonElement>(`.room-panel button[type="submit"]${early === 'create' ? '[value="create"]' : ':not([value="create"])'}`)?.click();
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
