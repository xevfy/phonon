/** Small DOM/format helpers shared by every view. */

import { api } from './api';

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

export function icon(name: string, extra = ''): string {
  return `<md-icon aria-hidden="true"${extra ? ` class="${extra}"` : ''}>${name}</md-icon>`;
}

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--:--';
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function fmtLong(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} ч ${rest} мин` : `${hours} ч`;
}

export function plural(count: number, forms: [string, string, string]): string {
  const abs = Math.abs(count) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last === 1) return forms[0];
  if (last >= 2 && last <= 4) return forms[1];
  return forms[2];
}

export function pluralize(count: number, one: string, few: string, many: string): string {
  return `${count} ${plural(count, [one, few, many])}`;
}

/** Cover image or a tonal placeholder. */
export function coverArt(
  cover: string | null,
  iconName = 'music_note',
  iconSize?: number,
): string {
  if (cover) {
    return `<img src="${esc(api.fileUrl(cover))}" alt="" loading="lazy" decoding="async" draggable="false" />`;
  }
  const size = iconSize ? ` style="font-size:${iconSize}px"` : '';
  return `<md-icon aria-hidden="true"${size}>${iconName}</md-icon>`;
}

// ---------------------------------------------------------------------------
// Snackbar
// ---------------------------------------------------------------------------

export function snackbar(message: string, actionLabel?: string, action?: () => void): void {
  const host = document.getElementById('snackbars');
  if (!host) return;

  // Keep at most 2 visible toasts so rapid clicks never stack off-screen.
  while (host.children.length >= 2) {
    host.firstElementChild?.remove();
  }

  const node = document.createElement('div');
  node.className = 'snackbar';
  node.innerHTML = `<span class="ts-body-medium">${esc(message)}</span>${
    actionLabel ? `<button type="button">${esc(actionLabel)}</button>` : ''
  }`;
  host.appendChild(node);

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    window.clearTimeout(timer);
    node.classList.add('out');
    window.setTimeout(() => node.remove(), 240);
  };

  if (actionLabel && action) {
    node.querySelector('button')?.addEventListener('click', (event) => {
      event.stopPropagation();
      action();
      dismiss();
    });
  }
  node.addEventListener('click', dismiss);

  const timer = window.setTimeout(dismiss, 3600);
}

// ---------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------

let openMenuEl: HTMLElement | null = null;

export function closeMenu(): void {
  openMenuEl?.remove();
  openMenuEl = null;
}

export function menuOpen(): boolean {
  return openMenuEl !== null;
}

/**
 * Opens a Material 3 menu anchored at viewport coordinates. `html` is trusted
 * markup built by the caller; each actionable child carries `data-act`.
 */
export function openMenuAt(x: number, y: number, html: string): HTMLElement {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = html;
  document.body.appendChild(menu);
  openMenuEl = menu;

  const rect = menu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 12);
  const top = Math.min(y, window.innerHeight - rect.height - 12);
  menu.style.left = `${Math.max(12, left)}px`;
  menu.style.top = `${Math.max(12, top)}px`;
  return menu;
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

export interface DialogOptions {
  headline: string;
  body?: string;
  confirm: string;
  cancel?: string;
  danger?: boolean;
}

export interface DialogResult {
  confirmed: boolean;
  value: string;
}

export function dialog(options: DialogOptions): Promise<DialogResult> {
  return new Promise((resolve) => {
    const node = document.createElement('md-dialog') as unknown as HTMLElement & {
      show: () => Promise<void>;
      close: (value?: string) => Promise<void>;
      returnValue: string;
    };
    node.innerHTML = `
      <div slot="headline" class="ts-headline-small">${esc(options.headline)}</div>
      <div slot="content" class="dialog-body">${options.body ?? ''}</div>
      <div slot="actions">
        <md-text-button data-dialog-value="cancel">${esc(options.cancel ?? 'Отмена')}</md-text-button>
        <md-filled-button data-dialog-value="ok"${options.danger ? ' class="danger"' : ''}>${esc(options.confirm)}</md-filled-button>
      </div>`;
    document.body.appendChild(node);

    node.querySelectorAll<HTMLElement>('[data-dialog-value]').forEach((button) => {
      button.addEventListener('click', () => {
        void node.close(button.dataset.dialogValue);
      });
    });

    node.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void node.close('ok');
      }
    });

    node.addEventListener('closed', () => {
      const field = node.querySelector<HTMLElement & { value?: string }>(
        'md-outlined-text-field, input',
      );
      const result = { confirmed: node.returnValue === 'ok', value: field?.value?.trim() ?? '' };
      node.remove();
      resolve(result);
    });

    void node.show();
  });
}

export function textField(options: {
  label: string;
  value?: string;
  placeholder?: string;
  autofocus?: boolean;
}): string {
  return `<md-outlined-text-field
      label="${esc(options.label)}"
      value="${esc(options.value ?? '')}"
      ${options.placeholder ? `placeholder="${esc(options.placeholder)}"` : ''}
      ${options.autofocus ? 'autofocus' : ''}
    ></md-outlined-text-field>`;
}
