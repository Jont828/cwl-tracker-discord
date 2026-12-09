import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, preloadRoute } from './App';
import { parseRoute } from './lib/route';
import './styles.css';

// Deep links (the Discord bot links straight to players and wars): fetch the snapshot, the page's chunk and its
// data file in parallel, before the first render.
void preloadRoute(parseRoute(window.location.hash));

const el = document.getElementById('root');
if (el) {
  createRoot(el).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
