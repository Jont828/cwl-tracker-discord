/** Site chrome: skip link, header with navigation and theme switch, footer with sources and credit. */
import { useEffect, useState, type ReactNode } from 'react';
import { useNow, useOptionalSnapshot } from '../lib/context';
import { dateTime, relTime } from '../lib/format';
import type { PageName } from '../lib/route';
import { Monogram } from './ui';

const NAV: { page: PageName; href: string; label: string; also?: PageName[] }[] = [
  { page: 'dashboard', href: '#/', label: 'Dashboard' },
  { page: 'leaderboard', href: '#/leaderboard', label: 'Leaderboard', also: ['player'] },
  { page: 'wars', href: '#/wars', label: 'Wars' },
  { page: 'flags', href: '#/flags', label: 'Flags' },
  { page: 'strategy', href: '#/strategy', label: 'Strategy' },
  { page: 'bonus', href: '#/bonus', label: 'Bonus' },
  { page: 'about', href: '#/about', label: 'About' },
];

type Theme = 'auto' | 'light' | 'dark';
const THEME_KEY = 'cwl-theme';
const NEXT: Record<Theme, Theme> = { auto: 'light', light: 'dark', dark: 'auto' };
const THEME_LABEL: Record<Theme, string> = { auto: 'Auto', light: 'Light', dark: 'Dark' };

function readTheme(): Theme {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>('auto');
  useEffect(() => setTheme(readTheme()), []);
  const choose = (t: Theme) => {
    setTheme(t);
    const root = document.documentElement;
    if (t === 'auto') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', t);
    try {
      if (t === 'auto') window.localStorage.removeItem(THEME_KEY);
      else window.localStorage.setItem(THEME_KEY, t);
    } catch {
      /* storage unavailable: the choice lasts for this page view */
    }
  };
  return (
    <button
      type="button"
      className="btn btn-quiet btn-sm theme-toggle"
      onClick={() => choose(NEXT[theme])}
      aria-label={`Color theme: ${THEME_LABEL[theme]}. Switch to ${THEME_LABEL[NEXT[theme]]}.`}
      title="Switch color theme"
    >
      <span aria-hidden="true">{theme === 'dark' ? '☾' : theme === 'light' ? '☀' : '◐'}</span> {THEME_LABEL[theme]}
    </button>
  );
}

export function Layout({ page, children }: { page: PageName; children: ReactNode }) {
  const snap = useOptionalSnapshot();
  const now = useNow();
  const clanName = snap?.clan.name ?? 'CWL tracker';

  const skip = () => {
    const main = document.getElementById('main');
    main?.focus();
    main?.scrollIntoView();
  };

  return (
    <>
      <button type="button" className="skip-link" onClick={skip}>
        Skip to content
      </button>
      <header className="site-header">
        <div className="container header-inner">
          <a className="brand" href="#/">
            <Monogram name={clanName} size={34} />
            <span className="brand-text">
              <strong>{clanName}</strong>
              <span className="brand-sub">CWL tracker</span>
            </span>
          </a>
          <ThemeToggle />
          <nav aria-label="Main" className="main-nav">
            <ul>
              {NAV.map((n) => (
                <li key={n.page}>
                  <a href={n.href} aria-current={n.page === page || n.also?.includes(page) ? 'page' : undefined}>
                    {n.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>
      <main id="main" tabIndex={-1} className="container main">
        {children}
      </main>
      <footer className="site-footer">
        <div className="container footer-inner">
          <p>
            Data: ClashKing API (api.clashk.ing) and the official Clash of Clans API.
            {snap ? (
              <>
                {' '}
                Updated <time dateTime={snap.generatedAt} title={dateTime(snap.generatedAt)}>{relTime(snap.generatedAt, now)}</time>.
              </>
            ) : null}
          </p>
          <p className="muted">Unofficial fan-made tool, not affiliated with or endorsed by Supercell.</p>
        </div>
      </footer>
    </>
  );
}
