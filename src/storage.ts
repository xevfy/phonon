/**
 * One-time migration of browser storage keys from the pre-rename build.
 *
 * The app was called Resonance until 0.3.0; its settings lived under
 * `resonance.*`. Keep them instead of resetting the UI on the first Phonon
 * launch. Import this module before any other module reads localStorage.
 */
export function migrateLegacyStorage(): void {
  try {
    const legacyKeys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith('resonance.')) legacyKeys.push(key);
    }

    for (const key of legacyKeys) {
      const nextKey = `phonon.${key.slice('resonance.'.length)}`;
      const value = localStorage.getItem(key);
      if (value !== null && localStorage.getItem(nextKey) === null) {
        localStorage.setItem(nextKey, value);
      }
      localStorage.removeItem(key);
    }
  } catch {
    // Storage can be disabled; the app still works with defaults.
  }
}

migrateLegacyStorage();
