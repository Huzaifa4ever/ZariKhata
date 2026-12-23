import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './auth/AuthContext';
import { ThemeProvider } from './theme/ThemeContext';
import { AdminModeProvider } from './admin/AdminMode';
import App from './App';
import './styles/global.css';

/**
 * Cloudflare Web Analytics, if a beacon token was supplied at build time.
 *
 * Loaded from code rather than written into index.html so that an installation
 * without a token simply has no script tag, instead of an unreplaced
 * placeholder sitting in the markup. The beacon counts page views only - no
 * cookies, no identifiers, nothing that follows a person between sites - which
 * is the reason it is acceptable in an app the shop runs on its own counter.
 *
 * The figures it produces are read back on Settings > System.
 */
function loadAnalyticsBeacon() {
  const token = import.meta.env.VITE_CF_BEACON_TOKEN;
  if (!token) return;
  const script = document.createElement('script');
  script.defer = true;
  script.src = 'https://static.cloudflareinsights.com/beacon.min.js';
  script.setAttribute('data-cf-beacon', JSON.stringify({ token }));
  document.head.appendChild(script);
}

loadAnalyticsBeacon();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 15_000 },
  },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <AuthProvider>
            <AdminModeProvider>
              <App />
            </AdminModeProvider>
          </AuthProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </ThemeProvider>
  </React.StrictMode>,
);
