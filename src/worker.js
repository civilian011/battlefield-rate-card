/*
 * Sign-in for this app: staff enter their work email, get a 6-digit one-time code
 * (Cloudflare Email Service), and a correct code starts a 30-day session cookie.
 * Only addresses in ALLOWED_EMAIL_DOMAINS (toromont.com) can sign in.
 * Every request runs through this Worker first; signed-in visitors get the static
 * files (index.html etc.), everyone else gets the sign-in page.
 *
 * Settings live in wrangler.jsonc (vars). Codes and sessions are in the shared
 * "davidwhite-auth" D1 database, kept separate per app by APP_ID.
 */

const CODE_TTL = 10 * 60;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN = 60;
const MAX_SENDS_PER_DAY = 10;
const SESSION_TTL = 60 * 60 * 24 * 30;

const T = {
  en: {
    switch: 'Français',
    lead: 'Sign in with your Toromont email address. We’ll email you a one-time code.',
    emailLabel: 'Work email',
    send: 'Email me a code',
    help: 'Only @toromont.com addresses can sign in.',
    codeTitle: 'Check your email',
    codeLead: 'We sent a 6-digit code to',
    codeLabel: 'Sign-in code',
    verify: 'Sign in',
    resend: 'Send a new code',
    other: 'Use a different email',
    codeHelp: 'The code expires in 10 minutes. Can’t find it? Check your junk or quarantine folder.',
    sent: 'A new code is on its way.',
    invalid: 'Please enter a valid email address.',
    notAllowed: 'Only @toromont.com email addresses can sign in.',
    cooldown: 'A code was just sent. Please wait a minute before asking for another.',
    dailyLimit: 'Too many codes have been sent to this address today. Please try again tomorrow.',
    failed: 'We couldn’t send the email just now. Please try again in a few minutes.',
    wrong: 'That code isn’t right. Please check it and try again.',
    expired: 'That code has expired or was already used. Please ask for a new one.',
    tooMany: 'Too many wrong tries. Please ask for a new code.',
    tagline: 'Ready to work when you are.',
    mailIntro: (app) => `Here is your code to sign in to the Battlefield Equipment Rentals ${app}:`,
    mailNote: 'This code expires in 10 minutes. If you didn’t ask for it, you can ignore this email.',
    mailSubject: (code) => `Your sign-in code: ${code}`,
  },
  fr: {
    switch: 'English',
    lead: 'Connectez-vous avec votre adresse courriel Toromont. Nous vous enverrons un code à usage unique.',
    emailLabel: 'Courriel de travail',
    send: 'M’envoyer un code',
    help: 'Seules les adresses @toromont.com peuvent se connecter.',
    codeTitle: 'Vérifiez vos courriels',
    codeLead: 'Nous avons envoyé un code à 6 chiffres à',
    codeLabel: 'Code de connexion',
    verify: 'Se connecter',
    resend: 'Envoyer un nouveau code',
    other: 'Utiliser une autre adresse',
    codeHelp: 'Le code expire dans 10 minutes. Vous ne le trouvez pas? Vérifiez vos courriels indésirables ou en quarantaine.',
    sent: 'Un nouveau code est en route.',
    invalid: 'Veuillez entrer une adresse courriel valide.',
    notAllowed: 'Seules les adresses @toromont.com peuvent se connecter.',
    cooldown: 'Un code vient d’être envoyé. Veuillez attendre une minute avant d’en demander un autre.',
    dailyLimit: 'Trop de codes ont été envoyés à cette adresse aujourd’hui. Veuillez réessayer demain.',
    failed: 'Nous n’avons pas pu envoyer le courriel pour le moment. Veuillez réessayer dans quelques minutes.',
    wrong: 'Ce code est incorrect. Veuillez le vérifier et réessayer.',
    expired: 'Ce code a expiré ou a déjà été utilisé. Veuillez en demander un nouveau.',
    tooMany: 'Trop d’essais incorrects. Veuillez demander un nouveau code.',
    tagline: 'Prêt à travailler quand vous l’êtes.',
    mailIntro: (app) => `Voici votre code pour vous connecter à l’outil ${app} de Location d’équipement Battlefield :`,
    mailNote: 'Ce code expire dans 10 minutes. Si vous n’avez pas demandé ce code, vous pouvez ignorer ce courriel.',
    mailSubject: (code) => `Votre code de connexion : ${code}`,
  },
};

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (err) {
      console.error(err);
      return new Response('Something went wrong. Please try again.', { status: 500 });
    }
  },
};

async function handle(request, env) {
  const url = new URL(request.url);
  const base = env.BASE; // e.g. "/battlefield-fence-quote"
  if (url.pathname === base) return Response.redirect(`${url.origin}${base}/${url.search}`, 301);
  if (!url.pathname.startsWith(`${base}/`)) return new Response('Not found', { status: 404 });
  const path = url.pathname.slice(base.length); // "/", "/login", ...
  const lang = pickLang(request, url);

  if (path === '/robots.txt') return serveAsset(request, env, path);

  if (request.method === 'POST') {
    // Basic CSRF protection: forms must come from this site.
    if (request.headers.get('origin') !== url.origin) return new Response('Forbidden', { status: 403 });
    const form = await request.formData();
    const next = safeNext(form.get('next'));
    if (path === '/auth/code') return sendCode(request, env, url, lang, form, next);
    if (path === '/auth/verify') return verifyCode(request, env, url, lang, form, next);
    if (path === '/auth/logout') {
      const token = getCookie(request, cookieName(env));
      if (token) await env.DB.prepare(`DELETE FROM sessions WHERE id = ?1`).bind(await sha256(token)).run();
      return redirect(`${base}/login`, { 'set-cookie': `${cookieName(env)}=; Path=${base}/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
    }
    return new Response('Not found', { status: 404 });
  }

  if (path.startsWith('/lang/')) {
    const l = path.slice(6) === 'fr' ? 'fr' : 'en';
    return redirect(`${base}${safeNext(url.searchParams.get('next'))}`, {
      'set-cookie': `lang=${l}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`,
    });
  }

  const user = await sessionUser(request, env);
  if (path === '/login') {
    const next = safeNext(url.searchParams.get('next'));
    if (user) return redirect(`${base}${next}`);
    const email = cleanEmail(url.searchParams.get('email') || '');
    return page(env, lang, url, { step: email ? 'code' : 'email', email, next });
  }

  if (!user) {
    const next = path === '/' ? '/' : path + url.search;
    return redirect(`${base}/login?next=${encodeURIComponent(next)}`);
  }
  const res = await serveAsset(request, env, path);
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'private, no-store');
  return new Response(res.body, { status: res.status, headers });
}

/* ---------------- Codes ---------------- */

async function sendCode(request, env, url, lang, form, next) {
  const t = T[lang];
  const typed = String(form.get('email') || '');
  const email = cleanEmail(typed);
  const onCodePage = form.get('resend') === '1';
  const fail = (key, status) =>
    page(env, lang, url, onCodePage && email ? { step: 'code', email, next, error: t[key] } : { step: 'email', email: typed.trim(), next, error: t[key] }, status);
  if (!email) return fail('invalid', 400);
  if (!emailAllowed(env, email)) return fail('notAllowed', 400);

  const now = Math.floor(Date.now() / 1000);
  const today = new Date().toISOString().slice(0, 10);
  const row = await env.DB.prepare(`SELECT last_sent_at, day, sends_today FROM login_codes WHERE app = ?1 AND email = ?2`)
    .bind(env.APP_ID, email)
    .first();
  if (row && now - row.last_sent_at < RESEND_COOLDOWN) {
    // Already sent one a moment ago: just show the code page.
    if (!onCodePage) return redirect(`${env.BASE}/login?email=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}`);
    return fail('cooldown', 429);
  }
  const sendsToday = row && row.day === today ? row.sends_today : 0;
  if (sendsToday >= MAX_SENDS_PER_DAY) return fail('dailyLimit', 429);

  const code = newCode();
  await env.DB.prepare(
    `INSERT INTO login_codes (app, email, code_hash, expires_at, attempts, last_sent_at, day, sends_today)
     VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7)
     ON CONFLICT(app, email) DO UPDATE SET code_hash = ?3, expires_at = ?4, attempts = 0, last_sent_at = ?5, day = ?6, sends_today = ?7`,
  )
    .bind(env.APP_ID, email, await sha256(`${env.APP_ID}:${email}:${code}`), now + CODE_TTL, now, today, sendsToday + 1)
    .run();

  try {
    const appName = lang === 'fr' ? env.APP_NAME_FR : env.APP_NAME_EN;
    await env.EMAIL.send({
      from: { email: env.EMAIL_FROM, name: lang === 'fr' ? `Battlefield – ${appName}` : `Battlefield ${appName}` },
      to: email,
      ...codeEmail(code, lang, appName),
    });
  } catch (err) {
    console.error('Sign-in code email failed', err && err.code, err);
    await env.DB.prepare(`UPDATE login_codes SET last_sent_at = 0, sends_today = sends_today - 1 WHERE app = ?1 AND email = ?2`)
      .bind(env.APP_ID, email)
      .run();
    return fail('failed', 503);
  }
  if (onCodePage) return page(env, lang, url, { step: 'code', email, next, notice: t.sent });
  return redirect(`${env.BASE}/login?email=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}`);
}

async function verifyCode(request, env, url, lang, form, next) {
  const t = T[lang];
  const email = cleanEmail(String(form.get('email') || ''));
  if (!email || !emailAllowed(env, email)) return redirect(`${env.BASE}/login?next=${encodeURIComponent(next)}`);
  const code = String(form.get('code') || '').replace(/\D/g, '');
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(`SELECT code_hash, expires_at, attempts FROM login_codes WHERE app = ?1 AND email = ?2`)
    .bind(env.APP_ID, email)
    .first();
  const err = (key) => page(env, lang, url, { step: 'code', email, next, error: t[key] }, 400);
  if (!row || !row.code_hash || row.expires_at < now) return err('expired');
  if (row.attempts >= MAX_ATTEMPTS) return err('tooMany');
  if (code.length !== 6 || (await sha256(`${env.APP_ID}:${email}:${code}`)) !== row.code_hash) {
    await env.DB.prepare(`UPDATE login_codes SET attempts = attempts + 1 WHERE app = ?1 AND email = ?2`).bind(env.APP_ID, email).run();
    return err(row.attempts + 1 >= MAX_ATTEMPTS ? 'tooMany' : 'wrong');
  }
  const token = randomHex(32);
  await env.DB.batch([
    env.DB.prepare(`UPDATE login_codes SET code_hash = '', expires_at = 0 WHERE app = ?1 AND email = ?2`).bind(env.APP_ID, email),
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?1`).bind(now),
    env.DB.prepare(`INSERT INTO sessions (id, app, email, expires_at) VALUES (?1, ?2, ?3, ?4)`).bind(await sha256(token), env.APP_ID, email, now + SESSION_TTL),
  ]);
  return redirect(`${env.BASE}${next}`, {
    'set-cookie': `${cookieName(env)}=${token}; Path=${env.BASE}/; Max-Age=${SESSION_TTL}; HttpOnly; Secure; SameSite=Lax`,
  });
}

async function sessionUser(request, env) {
  const token = getCookie(request, cookieName(env));
  if (!token) return null;
  const row = await env.DB.prepare(`SELECT email, expires_at FROM sessions WHERE id = ?1 AND app = ?2`)
    .bind(await sha256(token), env.APP_ID)
    .first();
  if (!row || row.expires_at < Date.now() / 1000) return null;
  return row.email;
}

/* ---------------- Helpers ---------------- */

async function serveAsset(request, env, path) {
  const assetUrl = new URL(request.url);
  assetUrl.pathname = path;
  const res = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers: request.headers }));
  const loc = res.headers.get('location');
  if (loc && loc.startsWith('/') && !loc.startsWith(env.BASE)) {
    const headers = new Headers(res.headers);
    headers.set('location', env.BASE + loc);
    return new Response(res.body, { status: res.status, headers });
  }
  return res;
}

const cookieName = (env) => `dw_${env.APP_ID.replace(/\W/g, '_')}`;

function getCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

function pickLang(request, url) {
  const c = getCookie(request, 'lang');
  if (c === 'en' || c === 'fr') return c;
  const accept = (request.headers.get('accept-language') || '').toLowerCase();
  const fr = accept.indexOf('fr');
  const en = accept.indexOf('en');
  return fr !== -1 && (en === -1 || fr < en) ? 'fr' : 'en';
}

function safeNext(next) {
  next = typeof next === 'string' ? next : '';
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  return next;
}

function cleanEmail(input) {
  const e = String(input).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254 ? e : null;
}

function emailAllowed(env, email) {
  const domains = (env.ALLOWED_EMAIL_DOMAINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return domains.length === 0 || domains.includes(email.split('@')[1]);
}

function newCode() {
  const buf = new Uint32Array(1);
  let n;
  do {
    crypto.getRandomValues(buf);
    n = buf[0];
  } while (n >= 4_294_000_000);
  return String(n % 1_000_000).padStart(6, '0');
}

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(input) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function redirect(location, headers = {}) {
  return new Response(null, { status: 302, headers: { location, ...headers } });
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function codeEmail(code, lang, appName) {
  const t = T[lang];
  const intro = t.mailIntro(appName);
  const text = `${intro}\n\n${code}\n\n${t.mailNote}\n`;
  const html = `<!doctype html><html lang="${lang}"><body style="margin:0;padding:24px;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;margin:0 auto;background:#ffffff;border-top:6px solid #AF0E0E">
<tr><td style="padding:28px 28px 8px;font-size:15px;line-height:1.5">${esc(intro)}</td></tr>
<tr><td style="padding:8px 28px;font-size:34px;font-weight:bold;letter-spacing:8px">${code}</td></tr>
<tr><td style="padding:8px 28px 28px;font-size:13px;line-height:1.5;color:#555555">${esc(t.mailNote)}</td></tr>
</table></body></html>`;
  return { subject: t.mailSubject(code), text, html };
}

function page(env, lang, url, { step, email, next, error, notice }, status = 200) {
  const t = T[lang];
  const base = env.BASE;
  const appName = lang === 'fr' ? env.APP_NAME_FR : env.APP_NAME_EN;
  const other = lang === 'fr' ? 'en' : 'fr';
  const here = step === 'code' ? `/login?email=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}` : `/login?next=${encodeURIComponent(next)}`;
  const msg = `${notice ? `<p class="notice" role="status">${esc(notice)}</p>` : ''}${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}`;
  const body =
    step === 'code'
      ? `<h1>${esc(t.codeTitle)}</h1>
<p class="muted">${esc(t.codeLead)} <strong>${esc(email)}</strong></p>${msg}
<form method="post" action="${base}/auth/verify">
  <input type="hidden" name="next" value="${esc(next)}"><input type="hidden" name="email" value="${esc(email)}">
  <label for="code">${esc(t.codeLabel)}</label>
  <input id="code" class="code" name="code" required inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" autofocus placeholder="123456">
  <button type="submit">${esc(t.verify)}</button>
</form>
<form method="post" action="${base}/auth/code" class="row">
  <input type="hidden" name="next" value="${esc(next)}"><input type="hidden" name="email" value="${esc(email)}"><input type="hidden" name="resend" value="1">
  <button type="submit" class="ghost">${esc(t.resend)}</button>
  <a class="ghost" href="${base}/login?next=${encodeURIComponent(next)}">${esc(t.other)}</a>
</form>
<p class="small muted">${esc(t.codeHelp)}</p>`
      : `<h1>${esc(appName)}</h1>
<p class="muted">${esc(t.lead)}</p>${msg}
<form method="post" action="${base}/auth/code">
  <input type="hidden" name="next" value="${esc(next)}">
  <label for="email">${esc(t.emailLabel)}</label>
  <input id="email" type="email" name="email" required autocomplete="email" autofocus value="${esc(email || '')}" placeholder="firstname.lastname@toromont.com">
  <button type="submit">${esc(t.send)}</button>
</form>
<p class="small muted">${esc(t.help)}</p>`;
  const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(appName)} – Battlefield</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo+Narrow:wght@400;600;700&family=Oswald:wght@600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;font-family:'Archivo Narrow',Arial,sans-serif;color:#1a1a1a;background:#f7f7f7}
.wrap{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);min-height:100vh}
.pane{background:#fff;padding:48px 40px;display:flex;flex-direction:column;justify-content:center;position:relative;max-width:560px;justify-self:end;width:100%}
.split{background:#AF0E0E;display:flex;align-items:flex-end;padding:48px}
.split h2{font-family:Oswald,Arial,sans-serif;color:#fff;text-transform:uppercase;font-size:clamp(2rem,5vw,4rem);line-height:1;margin:0;max-width:8ch}
.lang{position:absolute;top:20px;right:24px;font-weight:700;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#1a1a1a;text-decoration:none}
.logo{height:44px;width:auto;margin-bottom:28px;align-self:flex-start}
h1{font-family:Oswald,Arial,sans-serif;text-transform:uppercase;font-size:2.2rem;line-height:1.05;margin:0 0 12px}
.muted{color:#555;max-width:46ch}.small{font-size:13px;margin-top:16px}
form{display:grid;gap:8px;max-width:360px;margin-top:20px}
label{font-weight:700;font-size:12px;letter-spacing:.08em;text-transform:uppercase}
input{font:inherit;font-size:17px;padding:10px 12px;border:2px solid #1a1a1a;border-radius:4px;width:100%}
input.code{font-size:28px;letter-spacing:.3em;max-width:220px}
button{justify-self:start;margin-top:8px;font:inherit;font-weight:700;text-transform:uppercase;letter-spacing:.04em;background:#AF0E0E;color:#fff;border:0;border-radius:4px;padding:12px 20px;cursor:pointer}
button:hover{background:#8a0b0b}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:16px}
.ghost{background:none;color:#1a1a1a;border:2px solid #ccc;padding:8px 14px;font-size:14px;margin:0;text-decoration:none;border-radius:4px;font-weight:700;text-transform:uppercase}
.error{color:#AF0E0E;font-weight:700}.notice{font-weight:700}
@media (max-width:760px){.wrap{grid-template-columns:1fr}.split{display:none}.pane{justify-self:stretch;max-width:none;padding:56px 24px}}
</style></head>
<body><div class="wrap"><section class="pane">
<a class="lang" href="${base}/lang/${other}?next=${encodeURIComponent(here)}" lang="${other}">${esc(t.switch)}</a>
<svg class="logo" role="img" aria-label="Battlefield Cat Rentals" xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="0 0 288 72"> <defs> </defs> <g> <rect x="177.95" width="110.05" height="72"></rect> <rect fill="#AF0E0E" width="177.95" height="72"></rect> <path fill="#FFFFFF" d="M197.43,45.63l-1.11.03v-4.6h1.27c.96,0,1.28.73,1.28,2.33s-.35,2.24-1.44,2.24M203.02,56.12v-4.93c0-2.34-.8-3.7-2.52-4.02,2-.55,2.54-2.29,2.54-4.52,0-3.14-1.09-5.09-4.61-5.09h-6.31v20.33h4.21v-8.84h1.04c1.01,0,1.49.72,1.49,1.69v5.41c0,.9.18,1.56.29,1.74h4.25c-.15-.17-.37-.87-.37-1.77"></path> <polygon fill="#FFFFFF" points="252.86 37.56 252.86 57.9 261.67 57.9 261.67 54.04 257.18 54.04 257.18 37.56 252.86 37.56"></polygon> <polygon fill="#FFFFFF" points="204.99 37.55 205 37.55 205 57.89 214.62 57.89 214.62 53.97 209.31 53.97 209.31 49.45 213.78 49.45 213.78 45.47 209.31 45.47 209.31 41.44 214.44 41.44 214.44 37.55 204.99 37.55"></polygon> <polygon fill="#FFFFFF" points="220.4 37.57 224.18 48 224.18 37.57 228.28 37.57 228.28 57.89 224.45 57.89 220.4 47.6 220.4 57.89 216.22 57.89 216.22 37.57 220.4 37.57"></polygon> <path fill="#FFFFFF" d="M273.64,43.68h-4.1v-1.39c0-.64-.24-1.38-1.07-1.38-.61,0-1.27.37-1.35,1.1-.14,1.37.75,2.26,1.66,3.13,2.4,2.32,5.3,4.19,5.08,7.99-.12,2.13-1.41,4.06-3.41,4.83-2.24.85-5.65.37-7.08-1.72-.97-1.41-.92-2.99-.88-4.64h4.07v1.49c0,.68.43,1.39,1.14,1.48,1.36.18,1.83-.77,1.62-1.98-.1-.58-.38-1.04-.75-1.48-1.66-2-4.1-3.33-5.31-5.7-1.64-3.19-.07-7.32,3.55-8.11,2.18-.48,4.53.03,5.86,1.91.95,1.35,1.03,2.87.98,4.47"></path> <polygon fill="#FFFFFF" points="239.83 37.57 239.83 41.52 237 41.52 237 57.89 232.42 57.89 232.42 41.52 229.59 41.52 229.59 37.57 239.83 37.57"></polygon> <path fill="#FFFFFF" d="M245.35,41.13l1.09,9.47h-2.18l1.09-9.47ZM242.52,37.57l-3.35,20.32h4.25l.41-3.59h3.03s.41,3.59.41,3.59h4.25l-3.37-20.32h-5.64Z"></path> <path fill="#FFFFFF" d="M276.04,39.29c-.54,0-.64-.32-.62-.68h.44c0,.2,0,.37.25.37.15,0,.22-.1.22-.24,0-.38-.88-.4-.88-1.02,0-.33.16-.59.69-.59.43,0,.64.19.61.63h-.43c0-.16-.03-.32-.2-.32-.14,0-.23.08-.23.22,0,.4.88.36.88,1.02,0,.54-.4.61-.73.61"></path> <polygon fill="#FFFFFF" points="276.96 39.26 276.96 37.17 277.66 37.17 277.99 38.59 278 38.59 278.34 37.17 279.02 37.17 279.02 39.26 278.6 39.26 278.6 37.65 278.59 37.65 278.19 39.26 277.77 39.26 277.39 37.65 277.38 37.65 277.38 39.26 276.96 39.26"></polygon> <path fill="#FFFFFF" d="M201.92,31c.78-.65.92-1.46.92-2.18v-3.04h-4.25v4.13c0,.59-.48,1.07-1.07,1.07s-1.03-.48-1.03-1.07v-11.69c0-.59.44-1.07,1.03-1.07s1.07.48,1.07,1.07v4.15h4.24v-4.31c0-2.38-1.55-4.34-5.35-4.34-3.89,0-5.36,1.97-5.36,4.35v12.21c0,2.36,1.87,4.15,4.27,4.15h1.32l4.21-3.41Z"></path> <polygon fill="#FFFFFF" points="218.67 31.48 218.67 18.06 215.74 18.06 215.74 14.1 226.35 14.1 226.35 18.06 223.4 18.06 223.4 34.39 222.14 34.39 218.67 31.48"></polygon> <polygon fill="#FFCC00" points="220.57 34.41 210.24 25.76 199.53 34.41 220.57 34.41"></polygon> <path fill="#FFFFFF" d="M213.19,14.13h-5.92l-3.45,15.47,6.42-5.18,6.69,5.61-3.75-15.9ZM209.09,23.42l1.14-5.85,1.14,5.85h-2.28Z"></path> </g> <rect fill="none" x="21.26" y="13.71" width="135.44" height="44.19"></rect> <g> <path fill="#FFFFFF" d="M21.26,24.33h5.35c1.69,0,2.97.15,3.84.44s1.57.88,2.11,1.77c.54.89.8,2.33.8,4.31,0,1.34-.19,2.27-.57,2.8-.38.53-1.13.94-2.24,1.22,1.24.31,2.09.83,2.53,1.56.44.72.67,1.83.67,3.32v2.13c0,1.55-.16,2.71-.48,3.45-.32.75-.83,1.26-1.52,1.53-.7.28-2.12.41-4.28.41h-6.21v-22.94ZM26.64,28.24v5.07c.23,0,.4-.02.52-.02.51,0,.84-.14.98-.43.14-.28.21-1.1.21-2.46,0-.71-.06-1.22-.17-1.5-.12-.29-.27-.46-.45-.54-.19-.07-.55-.12-1.09-.13ZM26.64,36.91v6.45c.74-.03,1.21-.16,1.41-.4.2-.24.3-.82.3-1.75v-2.15c0-.98-.09-1.58-.27-1.79-.18-.21-.66-.33-1.44-.36Z"></path> <path fill="#FFFFFF" d="M46.24,24.33l3.11,22.94h-5.47l-.29-4.12h-1.96l-.3,4.12h-5.56l2.73-22.94h7.75ZM43.4,39.08c-.24-2.59-.51-5.82-.79-9.67-.52,4.42-.85,7.65-.99,9.67h1.78Z"></path> <path fill="#FFFFFF" d="M60.97,24.33v4.6h-3.19v18.34h-5.38v-18.34h-3.19v-4.6h11.77Z"></path> <path fill="#FFFFFF" d="M74.34,24.33v4.6h-3.19v18.34h-5.39v-18.34h-3.19v-4.6h11.77Z"></path> <path fill="#FFFFFF" d="M82.26,24.33v18.34h3.24v4.6h-8.62v-22.94h5.38Z"></path> <path fill="#FFFFFF" d="M88.14,24.33h8.96v4.6h-3.57v4.34h3.33v4.39h-3.33v5.02h3.91v4.6h-9.29v-22.94Z"></path> <path fill="#FFFFFF" d="M100.32,24.33h9.05v4.6h-3.67v4.34h3.24v4.39h-3.24v9.62h-5.39v-22.94Z"></path> <path fill="#FFFFFF" d="M117.42,24.33v22.94h-5.39v-22.94h5.39Z"></path> <path fill="#FFFFFF" d="M120.87,24.33h8.96v4.6h-3.57v4.34h3.33v4.39h-3.33v5.02h3.91v4.6h-9.29v-22.94Z"></path> <path fill="#FFFFFF" d="M138.43,24.33v18.34h3.24v4.6h-8.62v-22.94h5.38Z"></path> <path fill="#FFFFFF" d="M144.3,24.33h4.01c2.58,0,4.33.13,5.24.4.91.26,1.6.7,2.08,1.3.47.6.77,1.28.89,2.02.12.74.18,2.2.18,4.37v8.04c0,2.05-.09,3.43-.26,4.13-.17.69-.47,1.24-.91,1.63-.43.39-.97.67-1.6.82-.64.15-1.6.23-2.87.23h-6.75v-22.94ZM149.69,28.24v15.12c.74,0,1.19-.18,1.37-.52.17-.35.25-1.29.25-2.82v-8.93c0-1.04-.03-1.71-.08-2-.06-.29-.19-.51-.39-.65-.21-.14-.59-.21-1.15-.21Z"></path> </g> </svg>
${body}
</section><section class="split" aria-hidden="true"><h2>${esc(t.tagline)}</h2></section></div></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
      'x-robots-tag': 'noindex',
    },
  });
}
