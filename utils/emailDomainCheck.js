const dns = require('dns').promises;

/**
 * Sign-up checks that an email address is one a real person can receive mail
 * at: not a throwaway (disposable) service, and on a domain that accepts mail.
 *
 * The mail check fails open: if DNS can't be reached or is slow, the address
 * is allowed — a network hiccup must never block a real person. The emailed
 * code is the real proof anyway; this only stops obvious junk early.
 */

// Common throwaway inbox services. Add more here as they turn up.
const DISPOSABLE_DOMAINS = new Set([
  '0-mail.com', '10minutemail.com', '10minutemail.net', '20minutemail.com', '33mail.com',
  'anonbox.net', 'burnermail.io', 'byom.de', 'deadaddress.com', 'discard.email',
  'discardmail.com', 'dispostable.com', 'dropmail.me', 'email-fake.com', 'emailfake.com',
  'emailondeck.com', 'emailtemporanea.com', 'fakeinbox.com', 'fakemail.net', 'fakemailgenerator.com',
  'getairmail.com', 'getnada.com', 'guerrillamail.biz', 'guerrillamail.com', 'guerrillamail.de',
  'guerrillamail.info', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamailblock.com', 'harakirimail.com',
  'inboxbear.com', 'inboxkitten.com', 'incognitomail.org', 'jetable.org', 'mail-temp.com',
  'mail.tm', 'mailcatch.com', 'maildrop.cc', 'mailinator.com', 'mailinator.net',
  'mailinator2.com', 'mailnesia.com', 'mailpoof.com', 'mailsac.com', 'mintemail.com',
  'moakt.com', 'mohmal.com', 'mytemp.email', 'nada.email', 'nowmymail.com',
  'one-time.email', 'sharklasers.com', 'spam4.me', 'spambog.com', 'spambox.us',
  'spamgourmet.com', 'tempail.com', 'tempinbox.com', 'tempmail.com', 'tempmail.dev',
  'tempmail.net', 'tempmail.plus', 'tempmailo.com', 'tempr.email', 'temp-mail.io',
  'temp-mail.org', 'throwawaymail.com', 'tmail.ws', 'tmailor.com', 'tmpmail.net',
  'tmpmail.org', 'trashmail.com', 'trashmail.de', 'trashmail.net', 'wegwerfmail.de',
  'yopmail.com', 'yopmail.fr', 'yopmail.net', 'zetmail.com', 'emailnax.com',
  'mailto.plus', 'fexpost.com', 'fexbox.org', 'rover.info', 'chitthi.in',
  'grr.la', 'pokemail.net', 'spamthisplease.com', 'tempmailaddress.com', 'mailforspam.com'
]);

const MX_TIMEOUT_MS = 3000;

const domainOf = (email) => String(email).trim().toLowerCase().split('@').pop() || '';

const isDisposableEmail = (email) => {
  const domain = domainOf(email);
  if (DISPOSABLE_DOMAINS.has(domain)) return true;
  // Subdomains of a throwaway service (e.g. x.mailinator.com).
  return [...DISPOSABLE_DOMAINS].some((d) => domain.endsWith(`.${d}`));
};

const withTimeout = (promise) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), MX_TIMEOUT_MS);
  });
  // Cleared once DNS answers, so no 3-second timer is left behind per sign-up.
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** DNS says this name has no such records (as opposed to DNS being unreachable). */
const isNoData = (error) => ['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(error?.code);

/** { accepts, definite }: definite is false when DNS trouble made us allow it. */
const lookUpDomain = async (domain) => {
  try {
    const mx = await withTimeout(dns.resolveMx(domain));
    if (mx.some((r) => r.exchange && r.exchange !== '.')) return { accepts: true, definite: true };
    // An MX of "." means the domain explicitly accepts no mail.
    if (mx.length) return { accepts: false, definite: true };
  } catch (error) {
    if (!isNoData(error)) return { accepts: true, definite: false }; // DNS trouble: allow
  }
  // No MX: mail can still go to the domain's own address (A/AAAA).
  for (const lookup of [dns.resolve4, dns.resolve6]) {
    try {
      const records = await withTimeout(lookup.call(dns, domain));
      if (records.length) return { accepts: true, definite: true };
    } catch (error) {
      if (!isNoData(error)) return { accepts: true, definite: false };
    }
  }
  return { accepts: false, definite: true };
};

/**
 * Clear DNS answers are remembered for a while, so the common domains (gmail.com,
 * yahoo.com, ...) don't cost a DNS round trip on every sign-up. "DNS trouble" is
 * never remembered, so a passing outage can't stick. In memory, per server.
 */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 2000;
const cache = new Map(); // domain -> { accepts, at }

const clearDomainCache = () => cache.clear();

/**
 * false only when DNS clearly answers that the domain can't receive mail
 * (no MX records and no address records to fall back to). true otherwise.
 */
const domainAcceptsMail = async (email) => {
  const domain = domainOf(email);
  if (!domain || !domain.includes('.')) return false;

  const hit = cache.get(domain);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.accepts;

  const { accepts, definite } = await lookUpDomain(domain);
  if (definite) {
    cache.delete(domain);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); // oldest first
    cache.set(domain, { accepts, at: Date.now() });
  }
  return accepts;
};

module.exports = { isDisposableEmail, domainAcceptsMail, clearDomainCache, DISPOSABLE_DOMAINS };
