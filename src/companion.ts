import { type CompanionStatus, api } from './api';
import { esc, icon, snackbar } from './ui';

const CLIP_WATCH_KEY = 'phonon.clipboardWatch';
const AIRDROP_COMPAT_KEY = 'phonon.airdrop.compatM4a';

export interface ClipMatch {
  url: string;
  label: string;
}

const CLIP_MATCHERS: { re: RegExp; label: string }[] = [
  { re: /^https?:\/\/music\.youtube\.com\/(watch|playlist|browse)\b/i, label: 'YouTube Music' },
  { re: /^https?:\/\/(www\.|m\.)?youtube\.com\/(watch|shorts|playlist)\b/i, label: 'YouTube' },
  { re: /^https?:\/\/youtu\.be\/[A-Za-z0-9_-]+/i, label: 'YouTube' },
  { re: /^https?:\/\/music\.yandex\.[a-z.]+\/(album|track|users|playlists)\b/i, label: 'Яндекс Музыка' },
  { re: /^https?:\/\/open\.spotify\.com\/(track|album|playlist|intl-[a-z-]+\/(track|album|playlist))\b/i, label: 'Spotify' },
  { re: /^https?:\/\/(www\.|m\.)?soundcloud\.com\/[^/\s]+\/[^/\s]+/i, label: 'SoundCloud' },
];

export function matchMusicUrl(raw: string): ClipMatch | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || /\s/.test(trimmed)) return null;
  for (const m of CLIP_MATCHERS) {
    if (m.re.test(trimmed)) {
      return { url: trimmed, label: m.label };
    }
  }
  return null;
}

export function isClipboardWatchEnabled(): boolean {
  const saved = localStorage.getItem(CLIP_WATCH_KEY);
  return saved === null ? true : saved === '1';
}

export function setClipboardWatchEnabled(enabled: boolean): void {
  localStorage.setItem(CLIP_WATCH_KEY, enabled ? '1' : '0');
}

export function isAirdropCompatEnabled(): boolean {
  const saved = localStorage.getItem(AIRDROP_COMPAT_KEY);
  return saved === null ? true : saved === '1';
}

export function setAirdropCompatEnabled(enabled: boolean): void {
  localStorage.setItem(AIRDROP_COMPAT_KEY, enabled ? '1' : '0');
}

async function copyText(text: string, okMsg: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    snackbar(okMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      snackbar(okMsg);
    } catch {
      snackbar('Не удалось скопировать');
    }
    ta.remove();
  }
}

export interface CompanionModalDeps {
  getStatus: () => CompanionStatus | null;
  onStatusChange: (status: CompanionStatus) => void;
  isMac: boolean;
}

let activeDialog: (HTMLElement & { show: () => Promise<void>; close: () => Promise<void> }) | null = null;

export function closeCompanionModal(): void {
  if (!activeDialog) return;
  const d = activeDialog;
  activeDialog = null;
  void d.close();
}

export async function openCompanionModal(deps: CompanionModalDeps): Promise<void> {
  if (activeDialog) return;
  let status = await api.companionStatus().catch(() => deps.getStatus());
  if (status) deps.onStatusChange(status);

  const node = document.createElement('md-dialog') as HTMLElement & {
    show: () => Promise<void>;
    close: () => Promise<void>;
  };
  node.className = 'companion-dialog';
  activeDialog = node;

  const render = (st: CompanionStatus | null) => {
    const running = Boolean(st?.running);
    const clipOn = isClipboardWatchEnabled();
    const airdropCompat = isAirdropCompatEnabled();
    const ips = st?.ips ?? [];
    const shortcutBody = JSON.stringify({ url: 'Ссылка из меню Поделиться', playNow: true }, null, 2);

    node.innerHTML = `
      <div slot="headline" class="comp-head">
        <div class="comp-head-title">
          ${icon('devices')}
          <span>iPhone и Companion</span>
        </div>
        <span class="comp-pill ${running ? 'is-on' : ''}">
          <i></i>${running ? (st?.clients ? `Подключено: ${st.clients}` : `Порт ${st?.port ?? ''}`) : 'Выключен'}
        </span>
      </div>
      <div slot="content" class="comp-body">
        <div class="comp-top-card">
          <div class="comp-qr-wrap">
            ${
              running && st?.qrSvg
                ? `<div class="comp-qr">${st.qrSvg}</div>`
                : `<div class="comp-qr-off">${icon('qr_code_2')}<span>Включи сервер,<br/>чтобы получить QR</span></div>`
            }
          </div>
          <div class="comp-info">
            <div class="comp-desc">
              Отсканируй камерой iPhone в той же Wi-Fi сети — откроется PWA-пульт, стрим треков и горизонтальный экран караоке без App Store.
            </div>
            <div class="comp-btn-row">
              <button class="comp-primary-btn ${running ? 'is-stop' : ''}" id="comp-toggle-srv">
                ${icon(running ? 'power_settings_new' : 'wifi')}
                <span>${running ? 'Остановить сервер' : 'Запустить для iPhone'}</span>
              </button>
              ${
                running
                  ? `<button class="comp-tonal-btn" id="comp-copy-url" title="Скопировать ссылку">${icon('content_copy')}<span>Ссылка</span></button>
                     <button class="comp-icon-btn" id="comp-rotate" title="Сменить токен (сбросит старые сессии)">${icon('refresh')}</button>`
                  : ''
              }
            </div>
            ${
              running && st
                ? `<div class="comp-url-line" title="${esc(st.url)}"><code>${esc(st.url)}</code></div>`
                : ''
            }
            ${
              running && st?.mdnsUrl
                ? `<div class="comp-url-line" title="Постоянный Bonjour-адрес (не ломается при смене IP): ${esc(st.mdnsUrl)}"><code>${esc(st.mdnsUrl)}</code></div>`
                : ''
            }
            ${
              ips.length > 1
                ? `<div class="comp-ip-row">
                    <span class="ts-label-small muted">Адрес Mac:</span>
                    <select class="imp-select comp-ip-sel" id="comp-ip-sel">
                      ${ips.map((ip) => `<option value="${esc(ip)}" ${ip === st?.ip ? 'selected' : ''}>${esc(ip)}</option>`).join('')}
                    </select>
                  </div>`
                : ''
            }
            <div class="comp-checks">
              <label class="comp-check">
                <input type="checkbox" id="comp-autostart" ${st?.autoStart ? 'checked' : ''} />
                <span>Автозапуск сервера вместе с Phonon</span>
              </label>
              <label class="comp-check">
                <input type="checkbox" id="comp-clipwatch" ${clipOn ? 'checked' : ''} />
                <span>Ловить музыкальные ссылки из Universal Clipboard</span>
              </label>
              ${
                deps.isMac
                  ? `<label class="comp-check">
                      <input type="checkbox" id="comp-airdrop-compat" ${airdropCompat ? 'checked' : ''} />
                      <span>AirDrop: авто-конвертация FLAC/OPUS в M4A для iOS</span>
                    </label>`
                  : ''
              }
            </div>
          </div>
        </div>

        <div class="comp-shortcut-card">
          <div class="comp-shortcut-head">
            <div class="comp-sc-title">${icon('ios_share')}<span>Share Sheet → Mac (Быстрые команды)</span></div>
            ${
              st
                ? `<button class="comp-tonal-btn comp-sm" id="comp-copy-endpoint">${icon('content_copy')}<span>Копировать URL</span></button>`
                : ''
            }
          </div>
          <div class="comp-shortcut-steps">
            <div>1. В iOS «Команды» создай команду с опцией «Показывать в меню Поделиться» (URL).</div>
            <div>2. Добавь «Получить содержимое URL» → метод <b>POST</b> → адрес ниже → тело JSON.</div>
            <div>3. Тело запроса: <code>${esc(shortcutBody.replace(/\s+/g, ' '))}</code></div>
          </div>
          ${
            st
              ? `<div class="comp-url-line"><code>${esc(st.shortcutUrl)}</code></div>`
              : ''
          }
          ${
            st?.lastImport
              ? `<div class="comp-last-imp ${st.lastImport.status === 'error' ? 'is-err' : ''}">${icon(st.lastImport.status === 'done' ? 'check' : st.lastImport.status === 'error' ? 'wifi_off' : 'sync')}<span>${esc(st.lastImport.message)}</span></div>`
              : ''
          }
        </div>

        <div class="comp-note">
          ${icon('wifi')}
          <span>Работает только внутри локальной сети и защищено токеном. При первом включении macOS может спросить разрешение в брандмауэре. В Safari на iPhone нажми «Поделиться → На экран “Домой”».</span>
        </div>
      </div>
      <div slot="actions">
        <md-text-button id="comp-close">Закрыть</md-text-button>
      </div>
    `;

    node.querySelector('#comp-close')?.addEventListener('click', () => closeCompanionModal());
    node.querySelector('#comp-toggle-srv')?.addEventListener('click', async () => {
      try {
        const next = st?.running ? await api.companionStop() : await api.companionStart();
        status = next;
        deps.onStatusChange(next);
        render(next);
        snackbar(next.running ? `Сервер запущен: ${next.ip}:${next.port}` : 'Сервер остановлен');
      } catch (err) {
        snackbar(`Ошибка сервера: ${String(err)}`);
      }
    });
    node.querySelector('#comp-copy-url')?.addEventListener('click', () => {
      if (st?.url) void copyText(st.url, 'Ссылка для iPhone скопирована');
    });
    node.querySelector('#comp-copy-endpoint')?.addEventListener('click', () => {
      if (st?.shortcutUrl) void copyText(st.shortcutUrl, 'Endpoint для Shortcuts скопирован');
    });
    node.querySelector('#comp-rotate')?.addEventListener('click', async () => {
      const next = await api.companionRotateToken().catch(() => null);
      if (next) {
        status = next;
        deps.onStatusChange(next);
        render(next);
        snackbar('Токен обновлён — старые QR сброшены');
      }
    });
    node.querySelector('#comp-ip-sel')?.addEventListener('change', async (e) => {
      const ip = (e.target as HTMLSelectElement).value;
      const next = await api.companionStatus(ip).catch(() => null);
      if (next) {
        status = next;
        deps.onStatusChange(next);
        render(next);
      }
    });
    node.querySelector('#comp-autostart')?.addEventListener('change', async (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      const next = await api.companionSetAutoStart(checked).catch(() => null);
      if (next) {
        status = next;
        deps.onStatusChange(next);
      }
    });
    node.querySelector('#comp-clipwatch')?.addEventListener('change', (e) => {
      setClipboardWatchEnabled((e.target as HTMLInputElement).checked);
    });
    node.querySelector('#comp-airdrop-compat')?.addEventListener('change', (e) => {
      setAirdropCompatEnabled((e.target as HTMLInputElement).checked);
    });
  };

  node.addEventListener('closed', () => {
    if (activeDialog === node) activeDialog = null;
    node.remove();
  });
  node.addEventListener('cancel', () => {
    if (activeDialog === node) activeDialog = null;
  });

  document.body.appendChild(node);
  render(status);
  void node.show();
}

export function refreshCompanionModalIfOpen(status: CompanionStatus): void {
  if (!activeDialog) return;
  const pill = activeDialog.querySelector('.comp-pill');
  if (pill) {
    pill.classList.toggle('is-on', status.running);
    pill.innerHTML = `<i></i>${status.running ? (status.clients ? `Подключено: ${status.clients}` : `Порт ${status.port}`) : 'Выключен'}`;
  }
}
