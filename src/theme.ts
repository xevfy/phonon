/**
 * Material Design 3 theming.
 *
 * A single seed colour is run through the Material colour utilities to produce
 * the full set of `--md-sys-color-*` roles for both light and dark schemes, so
 * every component — ours and `@material/web`'s — stays in sync.
 */

import { Hct, SchemeTonalSpot, argbFromHex, hexFromArgb } from '@material/material-color-utilities';

export type ThemeMode = 'system' | 'light' | 'dark';

const ROLES = [
  'primary',
  'onPrimary',
  'primaryContainer',
  'onPrimaryContainer',
  'secondary',
  'onSecondary',
  'secondaryContainer',
  'onSecondaryContainer',
  'tertiary',
  'onTertiary',
  'tertiaryContainer',
  'onTertiaryContainer',
  'error',
  'onError',
  'errorContainer',
  'onErrorContainer',
  'surface',
  'onSurface',
  'surfaceDim',
  'surfaceBright',
  'surfaceContainerLowest',
  'surfaceContainerLow',
  'surfaceContainer',
  'surfaceContainerHigh',
  'surfaceContainerHighest',
  'onSurfaceVariant',
  'outline',
  'outlineVariant',
  'inverseSurface',
  'inverseOnSurface',
  'inversePrimary',
  'shadow',
  'scrim',
  'surfaceTint',
] as const;

const kebab = (value: string) => value.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

export function prefersDark(): boolean {
  return darkQuery.matches;
}

export function isDarkNow(mode: ThemeMode): boolean {
  return mode === 'dark' || (mode === 'system' && prefersDark());
}

/** Rewrites every colour role on `:root` and returns whether the scheme is dark. */
export function applyTheme(seed: string, mode: ThemeMode): boolean {
  const dark = isDarkNow(mode);
  const scheme = new SchemeTonalSpot(Hct.fromInt(argbFromHex(seed)), dark, 0);
  const root = document.documentElement;

  for (const role of ROLES) {
    const argb = (scheme as unknown as Record<string, number>)[role];
    if (typeof argb === 'number') {
      root.style.setProperty(`--md-sys-color-${kebab(role)}`, hexFromArgb(argb));
    }
  }

  root.dataset.theme = dark ? 'dark' : 'light';
  root.style.colorScheme = dark ? 'dark' : 'light';

  // Keep the native window chrome in step with the theme.
  const meta = document.querySelector('meta[name="color-scheme"]');
  meta?.setAttribute('content', dark ? 'dark' : 'light');

  return dark;
}

/** Watch the OS appearance so `mode: system` reacts live. */
export function onSystemSchemeChange(cb: () => void): void {
  darkQuery.addEventListener('change', cb);
}

/** Seed colours offered in settings. */
export const SEEDS: { name: string; value: string }[] = [
  { name: 'Aurora', value: '#6D5EF8' },
  { name: 'Ember', value: '#C2452D' },
  { name: 'Ocean', value: '#0F6E8C' },
  { name: 'Moss', value: '#3F6B4A' },
  { name: 'Grape', value: '#8E4585' },
  { name: 'Sunset', value: '#B4591F' },
  { name: 'Blush', value: '#B4506E' },
  { name: 'Slate', value: '#4A5A6A' },
];
