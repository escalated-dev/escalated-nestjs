import { createHash } from 'crypto';
import { cookies } from '../ui/flash';

/**
 * Ties a SAML sign-in to the browser that started it: `sso/login` leaves a
 * cookie named after the AuthnRequest, and the answer to that request signs in
 * only where the cookie is. Each sign-in has its own, so tabs do not
 * overwrite each other's.
 */
const PREFIX = 'escalated_sso_';

/** Sign-ins one browser may have open. */
const MAX_PENDING = 5;

const cookieName = (requestId: string) =>
  PREFIX + createHash('sha256').update(requestId).digest('hex').slice(0, 32);

function cookie(name: string, value: string, maxAge: number, https: boolean): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${https ? '; Secure' : ''}`;
}

/** The Set-Cookie values that note a started sign-in and drop the oldest beyond the limit. */
export function startedCookies(
  request: any,
  requestId: string,
  ttl: number,
  https: boolean,
): string[] {
  const pending = Object.entries(cookies(request))
    .filter(([name]) => name.startsWith(PREFIX))
    .sort(([, a], [, b]) => Number(b) - Number(a));
  return [
    ...pending.slice(MAX_PENDING - 1).map(([name]) => cookie(name, '', 0, https)),
    cookie(cookieName(requestId), String(Date.now()), ttl, https),
  ];
}

export function startedInBrowser(request: any, requestId: string): boolean {
  return !!cookies(request)[cookieName(requestId)];
}

export function forgetStarted(requestId: string, https: boolean): string {
  return cookie(cookieName(requestId), '', 0, https);
}

/**
 * The page that posts the response again from this site. The identity
 * provider's own POST is cross-site and carries no SameSite=Lax cookie; this one
 * does. The button is for browsers and policies that do not run the script.
 */
export function repostPage(action: string, samlResponse: string): string {
  const escape = (value: string) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Signing in</title></head><body>' +
    `<form method="post" action="${escape(action)}">` +
    `<input type="hidden" name="SAMLResponse" value="${escape(samlResponse)}">` +
    '<input type="hidden" name="same_site" value="1"><button type="submit">Continue</button></form>' +
    '<script>document.forms[0].submit()</script></body></html>'
  );
}
