// Light or dark: follows the system unless the user picks one. The choice is kept in a cookie,
// not localStorage: firerow serves the editor on a new port each run, and localStorage is kept
// per port, while cookies for 127.0.0.1 are shared by every port.
import { useSyncExternalStore } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';

const COOKIE = 'firerow-theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

export function themeChoice(): ThemeChoice {
  const m = new RegExp(`(?:^|; )${COOKIE}=(light|dark)`).exec(document.cookie);
  return m ? (m[1] as ThemeChoice) : 'system';
}

const isDark = () => {
  const c = themeChoice();
  return c === 'dark' || (c === 'system' && media.matches);
};

/** Put the .dark class on <html> to match the choice (and the system, when following it). */
export function applyTheme(): void {
  document.documentElement.classList.toggle('dark', isDark());
  for (const l of listeners) l();
}

export function setTheme(choice: ThemeChoice): void {
  document.cookie = choice === 'system'
    ? `${COOKIE}=; path=/; max-age=0; samesite=strict`
    : `${COOKIE}=${choice}; path=/; max-age=31536000; samesite=strict`;
  applyTheme();
}

media.addEventListener('change', applyTheme);

/** The choice, and whether the page is dark now; re-renders when either changes. */
export function useTheme(): { choice: ThemeChoice; dark: boolean } {
  const key = useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => `${themeChoice()}|${isDark()}`,
  );
  const [choice, dark] = key.split('|');
  return { choice: choice as ThemeChoice, dark: dark === 'true' };
}
