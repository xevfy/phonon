<p align="center"><img src="docs/logo.png" width="128" alt="Phonon logo" /></p>

# Phonon

[![Build](https://github.com/xevfy/phonon/actions/workflows/build.yml/badge.svg)](https://github.com/xevfy/phonon/actions/workflows/build.yml)

Локальный десктопный плеер для macOS, Windows и Linux на **Rust + Tauri 2** с интерфейсом Material Design 3.

Сканирует папки на диске, читает и редактирует теги, строит палитру под текущую обложку, крутит Web Audio DSP и при необходимости качает треки и плейлисты через `yt-dlp` — без обязательного Homebrew, системного Python или платных подписок.

<p align="center">
  <img src="docs/screenshots/home-dark.png" width="49%" alt="Главная и плеер (тёмная тема)" />
  <img src="docs/screenshots/now-playing-vibe.png" width="49%" alt="Now Playing с WebGL-фоном Vibe и LRC-текстами" />
</p>
<p align="center">
  <img src="docs/screenshots/albums-light.png" width="49%" alt="Альбомы (светлая тема, Material You)" />
  <img src="docs/screenshots/importer-dark.png" width="49%" alt="Загрузчик YouTube / Яндекс Музыка / Spotify" />
</p>

## Возможности

- **Библиотека и теги**: многопоточный обход папок (`walkdir` + `lofty`), контент-адресный кэш обложек, группировка альбомов, фильтр синглов, недавно добавленные по `mtime`, редактирование тегов (одиночное и батчем по альбому/артисту), импорт и экспорт `.m3u` / `.m3u8`.
- **Статистика прослушивания**: суммарное время, прослушивания, топ треков, исполнителей, альбомов и жанров, динамика по дням, распределение по часам и недавняя история. Время считается только во время воспроизведения, паузы не учитываются; всё хранится локально.
- **Звуковой тракт (Web Audio API)**: две деки для плавного кроссфейда (`0–12 с`), 10-полосный эквалайзер с пресетами и лимитером, нормализация громкости, очередь воспроизведения с перетаскиванием и продолжением очереди по текущему списку.
- **Оформление Material Design 3**: 34 цветовые роли из одного seed-цвета (`@material/material-color-utilities`), светлая/тёмная/системная темы, режим «Хамелеон» с извлечением доминантного и акцентного цветов из обложки, WebGL-шейдер **Vibe** в полноэкранном Now Playing.
- **Тексты песен**: чтение встроенных и `.lrc` файлов, караоке с кликом по строке для перемотки, поиск и сохранение через LRCLIB с запоминанием уточнённого запроса.
- **Встроенный загрузчик**: YouTube / YouTube Music (`LM`), Яндекс Музыка (публичные и закрытые плейлисты через cookies браузера или `cookies.txt`), Spotify (разбор embed-метаданных + поиск на YouTube), SoundCloud и прямой поиск. Поддерживает параллельные очереди, режим перекачки только при расхождении обложки или длительности, а при первом запуске сам скачивает `yt-dlp`, `FFmpeg`/`FFprobe` и `Deno` в `app_data_dir/bin`.
- **Автообновления**: проверка подписанного `latest.json` из GitHub Releases через `tauri-plugin-updater` с Ed25519-верификацией перед установкой.

<p align="center">
  <img src="docs/screenshots/settings-dark.png" width="76%" alt="Настройки: компоненты загрузки, горячие клавиши и автообновления" />
</p>

## Горячие клавиши

| Клавиша | Действие |
|---|---|
| `⌘ K` / `Ctrl K` | Палитра команд |
| `Space` | Плей / пауза |
| `←` / `→` | Перемотка −5 / +5 с |
| `⌘ F` / `Ctrl F` | Поиск по библиотеке |
| `Esc` | Назад / закрыть диалог |

## Установка (macOS)

Скачайте `.dmg` из [Releases](https://github.com/xevfy/phonon/releases) и перетащите `Phonon.app` в папку **Программы (`/Applications`)**.

Сборка подписана локальной ad-hoc подписью без платного сертификата Apple Developer ID, поэтому при первом запуске macOS Gatekeeper может заблокировать приложение. Открыть его нужно один раз через **ПКМ → Открыть** (или снять карантин командой):

```bash
xattr -cr /Applications/Phonon.app
```

> Чтобы работало автообновление на macOS, `Phonon.app` должен лежать в `/Applications`, а не запускаться напрямую из смонтированного `.dmg`.

## Диагностика

Если плеер всё же упадёт, причина (сообщение, место и полный бэктрэйс) пишется в `~/Library/Application Support/com.phonon.player/panic.log` (на Windows — в `%APPDATA%\com.phonon.player\panic.log`, на Linux — в `~/.local/share/com.phonon.player/panic.log`). Паника в фоновой задаче не завершает приложение: она попадает в лог и отклоняет соответствующий вызов из интерфейса.

## Безопасность

Локальная медиатека, обложки, тексты и настройки хранятся на диске. Файлы отдаются в webview только через `asset:`-протокол Tauri из папок, которые пользователь явно добавил в библиотеку (`asset_protocol_scope().allow_directory()`).

## Сборка из исходников

Требования: Node.js 22+, Rust stable, на Linux — пакеты Tauri (`libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libssl-dev`, `libxdo-dev`, `patchelf`).

```bash
npm ci
npm run tauri dev      # разработка
npm run tauri build    # .app / .dmg / .exe / .AppImage
```

Проверка без сборки бандла:

```bash
npx tsc --noEmit
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

## Выпуск релиза

Workflow [.github/workflows/release.yml](.github/workflows/release.yml) собирает артефакты под Windows и Linux при пуше тега вида `v*` и загружает их как workflow artifacts. GitHub Actions в этом аккаунте выдаёт `GITHUB_TOKEN` только с read-доступом, поэтому релиз и загрузку файлов делаем локально:

1. Повысить версию в `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` и `src-tauri/Cargo.lock`.
2. Поставить и запушить тег: `git tag v0.4.2 && git push origin v0.4.2`.
3. Скачать artifacts: `gh run download <run-id> -D dist` и собрать `SHA256SUMS`.
4. Собрать macOS локально (см. ниже) и добавить `.dmg` + `.app.tar.gz` + `.sig`.
5. Сгенерировать `latest.json` из `.sig`-файлов и опубликовать: `gh release create v0.4.2 dist/* --title "Phonon 0.4.2" --notes-file notes.md`.

macOS в CI по умолчанию пропускается: GitHub-hosted macOS runners в этом аккаунте висят в очереди. DMG и `.app.tar.gz` для ARM64 и Intel собираются локально:

```bash
npm run tauri build -- --target aarch64-apple-darwin
npm run tauri build -- --target x86_64-apple-darwin
```

Ключ обновлений для локальной сборки берётся из `~/.tauri/`: переменные `TAURI_SIGNING_PRIVATE_KEY` и `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Если macOS-runner снова станет доступен, job `macos` можно включить repository variable `BUILD_MACOS=true`.

Релиз содержит:

- обычные установщики (`.dmg`, `.exe`, `.msi`, `.AppImage`, `.deb`, `.rpm`) и подписанный `latest.json` для standalone-апдейтера;
- portable-архивы для магазина **Lattice**: macOS `.app.tar.gz`, Linux `.tar.gz` с `Phonon.AppImage`, Windows `.zip` с `phonon.exe` и `phonon-mcp.exe`.

Сборки подписаны ad-hoc (без Apple Developer ID), поэтому macOS Gatekeeper может попросить открыть приложение через **ПКМ → Открыть**. Подпись обновлений задаётся секретами `TAURI_SIGNING_PRIVATE_KEY` и `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

## Установка через Lattice

Если установить Phonon из [Lattice](https://github.com/xevfy/lattice), обновления и откат выполняет магазин:

```bash
lattice install phonon
lattice update phonon
```

В этом режиме встроенный апдейтер отключается, чтобы две системы не перезаписывали приложение. При установке из GitHub Releases (`.dmg`/установщик) продолжает работать встроенный апдейтер, который проверяет подписанный `latest.json`.

Данные из старой версии Resonance переносятся автоматически при первом запуске: `resonance.json` и каталог `com.resonance.player` читаются как legacy-источники. MCP-серверу по-прежнему можно передать старые переменные `RESONANCE_*`.

## Структура проекта

```text
src/                 TypeScript-фронтенд, Web Audio DSP, WebGL Vibe, темы MD3, UI апдейтера
src-tauri/src/
  lib.rs             IPC-команды, состояние, scope asset-протокола и плагины Tauri
  library.rs         Сканер Walkdir + Lofty, кэш обложек по хэшу, запись тегов
  downloader.rs      Импорт (yt-dlp/Яндекс/Spotify), детектор дублей, автоустановщик утилит
  telemetry.rs       SHA-256 HWID и неблокирующий стартовый пинг
  store.rs           Атомарное хранение настроек, плейлистов и счётчиков в JSON
  model.rs           Общие структуры и санитайзер настроек
  bin/phonon-mcp.rs  stdio MCP-сервер для AI-агентов (см. docs/mcp.md)
worker/              Cloudflare Worker + D1 схема для обезличенного учёта установок
.agents/             Кастомизации для Antigravity: скилл phonon-mcp + mcp-шаблон
```

## MCP-сервер для AI-агентов

`phonon-mcp` — локальный stdio MCP-сервер поверх той же библиотеки и store:
поиск треков, чтение/правка тегов, тексты песен, избранное, плейлисты, экспорт
`.m3u8`. Сборка, регистрация в **Antigravity** (`agy mcp add phonon …`) и
полный список инструментов — в [docs/mcp.md](docs/mcp.md). Готовый скилл для
агента: `.agents/skills/phonon-mcp/SKILL.md`.
