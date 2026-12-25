import { SpeedInsights } from '@vercel/speed-insights/react';

function isVercelHostedPortal(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return (
    host === 'presences.dev' ||
    host === 'www.presences.dev' ||
    host.endsWith('.vercel.app')
  );
}

/**
 * Speed Insights only works on the Vercel-hosted school portal.
 * Local preview servers rewrite the missing script to index.html, which would
 * otherwise throw a SyntaxError when the browser tries to execute HTML as JS.
 */
export function AppSpeedInsights() {
  if (!isVercelHostedPortal()) return null;
  return <SpeedInsights />;
}

export default AppSpeedInsights;
