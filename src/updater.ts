import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { relaunch } from '@tauri-apps/plugin-process';
import { type DownloadEvent, type Update, check } from '@tauri-apps/plugin-updater';
import { esc, snackbar } from './ui';

export interface UpdaterState {
  status: 'idle' | 'checking' | 'available' | 'latest' | 'error';
  currentVersion: string;
  latestVersion: string | null;
  notes: string | null;
  date: string | null;
  error: string | null;
  autoCheck: boolean;
  /** Installed by Lattice, which owns updates and rollback. */
  managed: boolean;
}

const AUTO_KEY = 'phonon.autoUpdate';
const SKIP_KEY = 'phonon.skippedUpdate';

const state: UpdaterState = {
  status: 'idle',
  currentVersion: '0.1.0',
  latestVersion: null,
  notes: null,
  date: null,
  error: null,
  autoCheck: localStorage.getItem(AUTO_KEY) !== '0',
  managed: false,
};

let cachedUpdate: Update | null = null;
let inFlightCheck: Promise<Update | null> | null = null;
let activeDialog: HTMLElement | null = null;
let installing = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

export function onUpdaterChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getUpdaterState(): UpdaterState {
  return { ...state };
}

export async function initUpdaterVersion(): Promise<string> {
  try {
    state.currentVersion = await getVersion();
  } catch {
    state.currentVersion = '0.1.0';
  }
  try {
    state.managed = await invoke<boolean>('lattice_managed');
  } catch {
    state.managed = false;
  }
  notify();
  return state.currentVersion;
}

export function setAutoUpdateCheck(enabled: boolean): void {
  state.autoCheck = enabled;
  localStorage.setItem(AUTO_KEY, enabled ? '1' : '0');
  notify();
}

function isSkippedVersion(version: string): boolean {
  return localStorage.getItem(SKIP_KEY) === version;
}

function fmtMb(bytes: number): string {
  if (bytes <= 0) return '0 КБ';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function formatDate(raw?: string): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

function explainCheckError(err: unknown): string {
  const msg = String(err ?? '');
  if (/404|not found|status.*404/i.test(msg)) {
    return 'Релизы на GitHub ещё не опубликованы';
  }
  if (/network|dns|timed? out|connect|error sending request/i.test(msg)) {
    return 'Нет ответа от GitHub Releases';
  }
  return msg || 'Не удалось проверить обновления';
}

function explainInstallError(err: unknown): string {
  const msg = String(err ?? '');
  if (/read-only|cross-device|permission denied|os error 13|os error 30/i.test(msg)) {
    return 'Нет прав на перезапись приложения. На macOS переместите Phonon.app в папку Программы (/Applications).';
  }
  return msg || 'Ошибка установки обновления';
}

async function setCachedUpdate(next: Update | null): Promise<void> {
  if (cachedUpdate && cachedUpdate !== next) {
    try {
      await cachedUpdate.close();
    } catch {
      // Closing stale update resource is best-effort.
    }
  }
  cachedUpdate = next;
}

export async function checkForUpdate(
  opts: { silent?: boolean; openDialogIfAvailable?: boolean } = {},
): Promise<boolean> {
  if (inFlightCheck) {
    await inFlightCheck;
    return state.status === 'available';
  }

  if (state.managed) {
    state.status = 'idle';
    state.error = null;
    notify();
    if (!opts.silent) snackbar('Обновления устанавливает Lattice');
    return false;
  }

  state.status = 'checking';
  state.error = null;
  notify();

  const run = (async () => {
    try {
      const update = await check({ timeout: 12000 });
      await setCachedUpdate(update);

      if (!update) {
        state.status = 'latest';
        state.latestVersion = null;
        state.notes = null;
        state.date = null;
        notify();
        if (!opts.silent) snackbar(`Установлена последняя версия (${state.currentVersion})`);
        return null;
      }

      state.status = 'available';
      state.latestVersion = update.version;
      state.notes = update.body ?? null;
      state.date = update.date ?? null;
      notify();

      if (opts.openDialogIfAvailable && (!opts.silent || !isSkippedVersion(update.version))) {
        openUpdateDialog();
      }
      return update;
    } catch (error) {
      if (opts.silent) {
        state.status = 'idle';
        state.error = null;
        notify();
        return null;
      }
      const readable = explainCheckError(error);
      state.status = 'error';
      state.error = readable;
      notify();
      snackbar(readable);
      return null;
    } finally {
      inFlightCheck = null;
    }
  })();

  inFlightCheck = run;
  const res = await run;
  return Boolean(res);
}

export function openUpdateDialog(): void {
  const update = cachedUpdate;
  if (!update || activeDialog) return;

  const dateStr = formatDate(update.date);
  const bodyText = (update.body ?? '').trim() || 'Улучшения стабильности, фиксы и новые возможности.';

  const node = document.createElement('md-dialog') as unknown as HTMLElement & {
    show: () => Promise<void>;
    close: (value?: string) => Promise<void>;
  };
  node.classList.add('dialog-wide');
  node.innerHTML = `
    <div slot="headline" class="ts-headline-small">Доступно обновление Phonon</div>
    <div slot="content" class="dialog-body">
      <div class="deps-modal">
        <div class="upd-ver-row">
          <span class="deps-os-pill">v${esc(update.currentVersion)} → v${esc(update.version)}</span>
          ${dateStr ? `<span class="ts-body-small muted">${esc(dateStr)}</span>` : ''}
        </div>
        <div class="upd-notes">${esc(bodyText)}</div>
        <div class="imp-prog" id="upd-prog" hidden>
          <div class="imp-prog-head">
            <div class="imp-prog-title">
              <span class="ts-label-medium" id="upd-step">Загрузка обновления…</span>
              <span class="ts-body-small muted truncate" id="upd-bytes"></span>
            </div>
            <span class="ts-label-medium" id="upd-pct">0%</span>
          </div>
          <div class="scanbar"><i id="upd-bar" style="width:4%"></i></div>
        </div>
        <div class="imp-warn" id="upd-err" hidden></div>
      </div>
    </div>
    <div slot="actions">
      <md-text-button type="button" id="upd-skip">Пропустить v${esc(update.version)}</md-text-button>
      <md-text-button type="button" id="upd-later">Позже</md-text-button>
      <md-filled-button type="button" id="upd-go">
        <md-icon slot="icon">system_update_alt</md-icon>
        Обновить и перезапустить
      </md-filled-button>
    </div>`;

  document.body.appendChild(node);
  activeDialog = node;

  const progEl = node.querySelector<HTMLElement>('#upd-prog')!;
  const stepEl = node.querySelector<HTMLElement>('#upd-step')!;
  const bytesEl = node.querySelector<HTMLElement>('#upd-bytes')!;
  const pctEl = node.querySelector<HTMLElement>('#upd-pct')!;
  const barEl = node.querySelector<HTMLElement>('#upd-bar')!;
  const errEl = node.querySelector<HTMLElement>('#upd-err')!;
  const skipBtn = node.querySelector<HTMLButtonElement>('#upd-skip')!;
  const laterBtn = node.querySelector<HTMLButtonElement>('#upd-later')!;
  const goBtn = node.querySelector<HTMLButtonElement>('#upd-go')!;

  node.addEventListener('cancel', (event) => {
    if (installing) event.preventDefault();
  });

  node.addEventListener('closed', () => {
    if (activeDialog === node) activeDialog = null;
    node.remove();
  });

  skipBtn.addEventListener('click', () => {
    if (installing) return;
    localStorage.setItem(SKIP_KEY, update.version);
    void node.close('skip');
  });

  laterBtn.addEventListener('click', () => {
    if (installing) return;
    void node.close('later');
  });

  goBtn.addEventListener('click', async () => {
    if (installing) return;
    installing = true;
    localStorage.removeItem(SKIP_KEY);
    goBtn.setAttribute('disabled', '');
    skipBtn.setAttribute('disabled', '');
    laterBtn.setAttribute('disabled', '');
    errEl.hidden = true;
    errEl.textContent = '';
    progEl.hidden = false;
    stepEl.textContent = 'Подготовка…';
    bytesEl.textContent = '';
    pctEl.textContent = '0%';
    barEl.style.width = '4%';

    let totalBytes = 0;
    let downloadedBytes = 0;

    try {
      await update.downloadAndInstall((event: DownloadEvent) => {
        if (event.event === 'Started') {
          totalBytes = event.data.contentLength ?? 0;
          stepEl.textContent = 'Загрузка…';
          bytesEl.textContent = totalBytes > 0 ? `0 МБ / ${fmtMb(totalBytes)}` : '';
        } else if (event.event === 'Progress') {
          downloadedBytes += event.data.chunkLength;
          bytesEl.textContent =
            totalBytes > 0
              ? `${fmtMb(downloadedBytes)} / ${fmtMb(totalBytes)}`
              : fmtMb(downloadedBytes);
          const pct =
            totalBytes > 0
              ? Math.max(4, Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)))
              : 45;
          pctEl.textContent = totalBytes > 0 ? `${pct}%` : '…';
          barEl.style.width = `${pct}%`;
        } else if (event.event === 'Finished') {
          stepEl.textContent = 'Установка и перезапуск…';
          pctEl.textContent = '100%';
          barEl.style.width = '100%';
        }
      });
      await setCachedUpdate(null);
      await relaunch();
    } catch (error) {
      installing = false;
      goBtn.removeAttribute('disabled');
      skipBtn.removeAttribute('disabled');
      laterBtn.removeAttribute('disabled');
      errEl.hidden = false;
      errEl.textContent = explainInstallError(error);
    }
  });

  void node.show();
}
