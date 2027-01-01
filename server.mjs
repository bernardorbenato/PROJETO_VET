import { crc32, inflateSync } from 'node:zlib';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, parsePasswordHash, verifyPassword } from './scripts/piloto.mjs';

const mode = process.env.VET_MODE ?? 'demo';
if (!['demo', 'piloto'].includes(mode) ||
    ((process.env.NODE_ENV === 'production' || process.env.RENDER) && mode !== 'piloto')) {
  throw new Error('Defina VET_MODE=piloto no serviço remoto; demo é exclusivo do ambiente local.');
}
const pilot = mode === 'piloto';
const required = name => {
  if (!process.env[name]?.trim()) throw new Error('Configuração obrigatória ausente: ' + name);
  return process.env[name];
};
let publicOrigin;
let databasePath = fileURLToPath(new URL('./data/teste.sqlite', import.meta.url));
const passwordHashes = new Map();
let clinicName;
if (pilot) {
  const origin = required('VET_PUBLIC_ORIGIN');
  const parsed = new URL(origin);
  if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
    throw new Error('VET_PUBLIC_ORIGIN deve ser uma origem HTTPS, sem caminho, credenciais ou barra final.');
  }
  publicOrigin = origin;
  const disk = required('VET_PERSISTENT_DIR');
  databasePath = required('VET_DB_PATH');
  // The mount must already exist. Never silently create an ephemeral replacement for it.
  if (!isAbsolute(disk) || !isAbsolute(databasePath) || !existsSync(disk) ||
      dirname(resolve(databasePath)) !== realpathSync(disk) ||
      (existsSync(databasePath) && realpathSync(databasePath) !== resolve(databasePath))) {
    throw new Error('VET_DB_PATH deve ser um arquivo diretamente no disco existente VET_PERSISTENT_DIR.');
  }
  clinicName = required('VET_CLINIC_NAME').trim();
  if (clinicName.length > 100 || /[\u0000-\u001f\u007f]/.test(clinicName)) throw new Error('VET_CLINIC_NAME inválido.');
  for (const [account, variable] of [['admin', 'VET_ADMIN_PASSWORD_HASH'], ['ekovet', 'VET_CLINIC_PASSWORD_HASH']]) {
    const encoded = required(variable);
    parsePasswordHash(encoded);
    if (await verifyPassword('teste-vet-2027', encoded)) throw new Error(variable + ' não pode usar a senha de demonstração.');
    passwordHashes.set(account, encoded);
  }
  if (passwordHashes.get('admin') === passwordHashes.get('ekovet')) throw new Error('Configure credenciais independentes para as duas contas.');
  process.umask(0o077);
}
mkdirSync(dirname(databasePath), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = ON');

const builtins = new Map(pilot ? [['admin', 'Veterinária'], ['ekovet', clinicName]] : [
  ['admin', 'Veterinária'],
  ['ekovet', 'Ekovet · teste'],
  ['outra-clinica', 'Outra clínica · teste'],
  ['vet-autonomo', 'Veterinário autônomo · teste']
]);
const accounts = new Map(builtins);
const clinicLogins = new Map();
const optionLabel = (id, label) => clinicLogins.has(id) ? label + ' · ' + clinicLogins.get(id) : label;
const sessions = new Map();
const sessionLifetime = 8 * 60 * 60 * 1000;
const cookieName = pilot ? '__Host-vet_piloto' : 'vet_teste';
const cookieFlags = '; HttpOnly; SameSite=Strict; Path=/' + (pilot ? '; Secure' : '');
const loginAttempts = new Map();
let checkingPassword = false;
const dummyHash = 'scrypt$32768$8$3$' + '0'.repeat(32) + '$' + '0'.repeat(64);

async function authenticate(account, password, typed) {
  if (!typed && !pilot) return builtins.has(account) && password === 'teste-vet-2027' ? account : null;
  const now = performance.now();
  for (const [key, entry] of loginAttempts) if (entry.until <= now) loginAttempts.delete(key);
  const login = typed && typeof account === 'string' ? account.trim().toLowerCase() : '';
  const key = typed ? 'clinic:' + (validLogin(login) ? login : '') : builtins.has(account) ? account : 'desconhecida';
  for (const [bucket, maximum] of [[key, 5], ['total', 30]]) {
    const entry = loginAttempts.get(bucket);
    if (entry?.count >= maximum) throw error('Muitas tentativas. Aguarde 15 minutos e tente novamente.', 429);
  }
  if (checkingPassword) throw error('Aguarde e tente entrar novamente.', 429);
  for (const bucket of [key, 'total']) {
    const entry = loginAttempts.get(bucket) ?? { count: 0, until: now + 15 * 60 * 1000 };
    entry.count++;
    loginAttempts.set(bucket, entry);
  }
  checkingPassword = true;
  try {
    // Use the same expensive verification for unknown accounts; never trust forwarded IP headers.
    const clinic = typed && validLogin(login)
      ? get('SELECT id, senha_hash FROM clinicas WHERE login = ? AND ambiente = ?', login, mode) : null;
    const id = typed ? clinic?.id : builtins.has(account) ? account : null;
    const encoded = typed ? clinic?.senha_hash : passwordHashes.get(id);
    const valid = typeof password === 'string' && password.length <= 256 &&
      await verifyPassword(password, encoded ?? passwordHashes.get('admin') ?? dummyHash);
    if (!id || !encoded || !valid || password === 'teste-vet-2027') return null;
    loginAttempts.delete(key);
    return id;
  } finally {
    checkingPassword = false;
  }
}
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const esc = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const get = (sql, ...params) => db.prepare(sql).get(...params);
const all = (sql, ...params) => db.prepare(sql).all(...params);
const run = (sql, ...params) => db.prepare(sql).run(...params);
const input = (form, name, max) => String(form.get(name) ?? '').trim().slice(0, max);
const allowed = (user, exam) => exam && (user === 'admin' || exam.publicado && exam.solicitante === user);
const error = (message, status = 400) => Object.assign(new Error(message), { status });

function requestingVet(form, required = false) {
  const values = form.getAll('veterinario_solicitante');
  if (values.length > 1 || (required && values.length !== 1) || values.some(value => typeof value !== 'string')) {
    throw error('Envie apenas um nome de veterinário solicitante.');
  }
  const name = (values[0] ?? '').trim().normalize('NFC');
  if (name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw error('Informe um nome de até 100 caracteres, em uma única linha.');
  }
  return name || null;
}

async function saveRequestingVet(req, res, id) {
  const name = requestingVet(await formData(req), true);
  db.exec('BEGIN');
  try {
    if (!run('UPDATE exames SET veterinario_solicitante = ? WHERE id = ?', name, id).changes) {
      throw error('Exame não encontrado.', 404);
    }
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + id + '#veterinario-solicitante');
}

const iconPaths = {
  pets: 'M8 10.8c2-3 6-3 8 0l3 4.4c2.1 3.1-.7 6.4-4.1 5l-1.2-.5a4.5 4.5 0 0 0-3.4 0l-1.2.5c-3.4 1.4-6.2-1.9-4.1-5z M3.4 7.8c-2.6 1 .1 6 2 4.5s.1-5.2-2-4.5z M8 2.6c-2.7.5-1.7 6.2.8 5.4s1.7-5.9-.8-5.4z M16 2.6c2.7.5 1.7 6.2-.8 5.4s-1.7-5.9.8-5.4z M20.6 7.8c2.6 1-.1 6-2 4.5s-.1-5.2 2-4.5z',
  exams: 'M9 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3 M9 2h6v5H9z M8 12h8 M8 16h5',
  tutors: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1',
  clinics: 'M4 21V4h16v17H4z M12 7v6 M9 10h6 M10 21v-5h4v5',
  finance: 'M20 8V5H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h15V9H5a2 2 0 0 1 0-4 M21 12h-5a2.5 2.5 0 0 0 0 5h5z',
  ultrasound: 'M2 12h5l3-8 4 16 3-8h5',
  xray: 'M8 3H3v5 M16 3h5v5 M3 16v5h5 M21 16v5h-5 M8 12h8 M12 8v8'
};
function icon(name) {
  return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${iconPaths[name]}"/></svg>`;
}

function page(title, body, user, { access = false, active = 'exams', action = '' } = {}) {
  const navigation = user === 'admin'
    ? [['/', 'Exames', 'exams'], ['/animais', 'Pets', 'pets'], ['/tutores', 'Tutores', 'tutors'], ['/clinicas', 'Clínicas', 'clinics'], ['/financeiro', 'Financeiro', 'finance']]
    : [['/', 'Exames', 'exams']];
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${access ? 'Entrar | Portal de Exames' : (navigation.find(item => item[2] === active)?.[1] ?? 'Portal de Exames') + ' | Animagem'}</title>
  <meta name="description" content="Animagem · Portal de exames veterinários">
  <style>
    :root {
      color-scheme: light;
      --ink: #292431;
      --muted: #62586f;
      --brand: #7129a5;
      --deep: #400963;
      --accent: #b85cdb;
      --paper: #f4f1f7;
      --surface: #fff;
      --soft: #f2e8fc;
      --line: #e2dbea;
      --edge: #897696;
      --success: #18583f;
      --positive: #e2f5ec;
      --warning: #79420b;
      --pending: #fff1d6;
      --danger: #92203d;
      --shadow: 0 2px 4px #40096306, 0 6px 18px #40096306;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--paper); color: var(--ink); font: 16px/1.5 "Segoe UI", system-ui, sans-serif; }
    a { color: var(--brand); text-underline-offset: 3px; font-weight: 600; }
    :focus-visible { outline: 3px solid var(--brand); outline-offset: 3px; }
    .site-header { background: linear-gradient(105deg, var(--deep), #592182 65%, #63208d); color: white; }
    .site-header :focus-visible { outline-color: white; }
    .skip { position: absolute; top: -8rem; left: 8px; background: white; padding: 10px; z-index: 1; }
    .skip:focus { top: 8px; }
    .header-inner, main { max-width: 1184px; margin: auto; padding-inline: 32px; }
    .header-inner { min-height: 80px; padding-block: 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 14px 40px; }
    .brand, .site-nav a, .account { display: flex; align-items: center; gap: 9px; }
    .brand { color: inherit; text-decoration: none; font-size: 1.42rem; letter-spacing: -.035em; font-weight: 700; }
    .icon { width: 1.22em; height: 1.22em; flex: none; }
    .brand .icon { fill: currentColor; stroke-width: .7; color: #ecd2ff; width: 34px; height: 34px; transform: rotate(-12deg); }
    .site-nav { display: flex; flex-wrap: wrap; gap: 4px; }
    .site-nav a { min-height: 44px; padding: 9px 14px; border-radius: 10px; color: #f5edff; text-decoration: none; font-size: .95rem; }
    .site-nav a:hover, .account button:hover { background: #ffffff21; }
    .site-nav a[aria-current] { color: var(--deep); background: white; font-weight: 700; }
    .account { min-width: 0; margin-left: auto; font-size: .92rem; gap: 16px; }
    .account span { min-width: 0; overflow-wrap: anywhere; }
    .account button { padding-inline: 16px; background: transparent; border-color: #dcb7ef; box-shadow: none; }
    main { padding-block: 36px 60px; }
    .portal { font-variant-numeric: tabular-nums slashed-zero; overflow-wrap: anywhere; }
    .portal :is(h1,h2,h3) { color: var(--deep); text-wrap: pretty; }
    h1, h2, h3 { line-height: 1.2; overflow-wrap: anywhere; }
    h1 { margin: 0; font-size: clamp(2rem, 3vw, 2.45rem); letter-spacing: -.035em; }
    h2 { margin: 0 0 14px; font-size: 1.24rem; letter-spacing: -.017em; }
    h3 { margin: 20px 0 8px; font-size: 1.07rem; }
    p { overflow-wrap: anywhere; }
    .page-heading, .pet-card, .pet-actions, .chart-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
    .page-heading { margin-bottom: 24px; justify-content: space-between; }
    .page-heading .button::before { content: ""; width: 14px; height: 14px; background: linear-gradient(currentColor 0 0) center/100% 2px no-repeat, linear-gradient(currentColor 0 0) center/2px 100% no-repeat; }
    section, article { min-width: 0; background: var(--surface); border: 1px solid var(--line); border-radius: 16px; padding: 24px; margin: 16px 0; box-shadow: var(--shadow); }
    section article { box-shadow: none; }
    section > :first-child, article > :first-child { margin-top: 0; }
    section > :last-child, article > :last-child { margin-bottom: 0; }
    .portal :is(h2,h3) + p { margin-top: 6px; }
    .portal section:has(> .chart-heading), .portal .pet-form { border-top: 4px solid var(--accent); }
    label { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: 6px; font-weight: 650; margin: 0 0 16px; }
    input, select, textarea, button, .button { font: inherit; border-radius: 9px; min-height: 44px; }
    input, select, textarea { width: 100%; min-width: 0; max-width: 100%; border: 1px solid var(--edge); background: white; color: inherit; padding: 10px 12px; font-weight: 400; }
    .portal input::placeholder { color: var(--muted); opacity: 1; }
    input[readonly] { background: var(--paper); }
    textarea { min-height: 98px; resize: vertical; }
    input[type=file] { padding: 6px; }
    input::file-selector-button { margin-right: 8px; padding: 6px 10px; border: 0; border-radius: 5px; color: var(--deep); background: var(--soft); font: inherit; cursor: pointer; }
    fieldset { min-width: 0; margin: 0 0 18px; padding: 14px 16px 0; border: 1px solid var(--line); border-radius: 12px; }
    legend { padding: 0 6px; color: var(--deep); font-weight: 650; }
    button, .button { display: inline-flex; align-items: center; justify-content: center; padding: 9px 16px; border: 1px solid transparent; background: var(--brand); color: white; text-decoration: none; cursor: pointer; font-weight: 700; }
    .portal :is(.button,button) { font-size: .94rem; gap: 8px; text-align: center; max-width: 100%; overflow-wrap: anywhere; box-shadow: 0 2px 4px #40096310; }
    button:hover, .button:hover { background: var(--deep); }
    button:disabled { background: #ede9f1; color: var(--muted); cursor: default; }
    .button-secondary, .finance-filter button[formaction] { color: var(--brand); background: white; border-color: #9463b2; }
    .button-secondary:hover, .finance-filter button[formaction]:hover { color: var(--deep); background: var(--soft); }
    .pet-card { justify-content: space-between; margin: 14px 0; }
    .pet-card > .chart-meta { width: 100%; }
    .pet-card > div, .exam-copy { min-width: 0; }
    .pet-card h2, .pet-card h3 { margin: 0 0 4px; }
    .pet-card p { margin: 4px 0 0; }
    .pet-id, .section-heading span { display: inline-block; margin-left: 6px; padding: 2px 9px; border-radius: 20px; background: var(--soft); color: var(--brand); font-size: .84rem; font-weight: 650; vertical-align: middle; }
    .pet-form { max-width: 640px; }
    .pet-form:has(.exam-form) { max-width: 820px; margin-inline: auto; }
    .pet-form > p:first-child { color: var(--muted); font-weight: 600; }
    .form-error, .portal [role=status] { padding: 12px 16px; border-radius: 10px; font-weight: 600; border-inline-start: 4px solid currentColor; }
    .form-error { color: var(--danger); background: #fff0f3; }
    .portal [role=status] { background: var(--positive); color: var(--success); }
    .tutor-row { margin: 10px 0; padding: 18px 22px; color: var(--muted); }
    .tutor-row a { font-size: 1.06rem; }
    .exam-card { display: grid; grid-template-columns: minmax(0,1fr) auto auto; align-items: center; gap: 24px; padding: 18px 22px; margin: 12px 0; }
    .exam-card:focus-within, .pet-card:focus-within, .tutor-row:focus-within { border-color: var(--brand); }
    .exam-copy, .pet-summary { display: grid; grid-template-columns: auto minmax(0,1fr); column-gap: 16px; align-items: center; }
    .exam-copy .icon, .pet-summary .icon { grid-row: 1 / 4; width: 50px; height: 50px; padding: 12px; color: var(--brand); background: var(--soft); border-radius: 14px; }
    .exam-name { font-size: 1.18rem; line-height: 1.4; }
    .exam-type { color: var(--brand); font-size: .83rem; font-weight: 700; }
    .exam-card .muted { margin-top: 2px; font-size: .91rem; }
    .status { display: inline-flex; align-items: center; gap: 7px; justify-self: start; border-radius: 20px; padding: 6px 12px; background: var(--positive); color: var(--success); font-size: .85rem; font-weight: 650; }
    .status::before { content: ""; width: 7px; height: 7px; flex: none; border-radius: 50%; background: currentColor; }
    .status-pending { background: var(--pending); color: var(--warning); }
    .status-arquivado { color: var(--warning); background: var(--pending); }
    .status-falecido { color: var(--deep); background: var(--soft); }
    .pet-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 20px; }
    .pet-tabs a { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 8px clamp(6px, 2vw, 18px); border-radius: 10px; font-size: .91rem; }
    .pet-tabs a[aria-current] { background: var(--brand); color: white; text-decoration: none; }
    .pet-confirm { display: flex; align-items: center; gap: 10px; }
    .pet-events { margin-top: 18px; border-top: 1px solid var(--line); padding-top: 12px; }
    .pet-events summary { color: var(--brand); cursor: pointer; font-weight: 650; padding-block: 10px; }
    .pet-events ol { list-style: none; padding: 0; }
    .pet-events li { padding: 12px; margin-top: 8px; border-radius: 10px; background: var(--paper); }
    .section-heading { margin: 30px 0 14px; }
    .empty { border: 1px dashed var(--edge); color: var(--muted); box-shadow: none; }
    .muted { color: var(--muted); }
    .payments { min-width: 1020px; }
    .payments :is(th,td) { padding-inline: 10px; overflow-wrap: normal; }
    .payments :is(th,label), .payments td:nth-child(5) { white-space: nowrap; }
    .payments :is(td:nth-child(3), td:nth-child(4)) { min-width: 88px; overflow-wrap: anywhere; }
    .payments td:last-child { width: 130px; }
    @media (min-width: 960px) {
      form.finance-filter { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); }
      form.finance-filter .filter-actions { grid-column: span 2; }
    }
    .payments td:nth-child(n+6):nth-child(-n+8) { white-space: nowrap; text-align: right; }
    .payments td:last-child input { min-width: 100px; }
    #financeiro summary { cursor: pointer; font-weight: 600; color: var(--brand); padding-block: 10px; }
    .table-scroll { max-width: 100%; overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; }
    table { width: 100%; min-width: 850px; border-collapse: collapse; font-size: .94rem; }
    th, td { text-align: left; vertical-align: middle; padding: 14px; border-bottom: 1px solid var(--line); }
    th { color: var(--deep); background: var(--soft); font-size: .88rem; }
    td { max-width: 18rem; }
    td:nth-child(2), td:nth-child(6) { white-space: nowrap; }
    td:nth-child(6), th:nth-child(6) { text-align: right; font-weight: 650; }
    tbody tr:nth-child(even) { background: #faf8fc; }
    tbody tr:focus-within, tbody tr:hover { background: var(--paper); }
    tr:last-child td { border-bottom: 0; }
    td label { display: flex; align-items: center; gap: 8px; margin: 0; font-weight: 400; }
    input[type=checkbox] { width: 22px; min-height: 0; height: 22px; flex: none; accent-color: var(--brand); }
    .finance-filter, .tutor-search { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
    .finance-filter label, .tutor-search label { flex: 1 1 190px; margin: 0; }
    .metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; margin: 20px 0; }
    .metric { padding: 17px 20px; margin: 0; background: var(--soft); color: var(--deep); border-radius: 12px; font-size: clamp(1.25rem, 2.3vw, 1.7rem); font-weight: 700; letter-spacing: -.02em; }
    .metric strong { display: block; margin-bottom: 4px; font-size: .92rem; font-weight: 650; letter-spacing: normal; }
    .metric-received { background: var(--positive); color: var(--success); }
    .metric-open { background: var(--pending); color: var(--warning); }
    .chart-heading { justify-content: space-between; margin-bottom: 18px; }
    .chart-heading h2 { margin: 0; font-size: 1.4rem; }
    .finance-confirm p { align-self: center; margin: 0; color: var(--muted); font-size: .94rem; }
    .chart-meta { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .chart-meta p { margin: 0; padding: 12px 16px; background: var(--paper); border-radius: 10px; min-width: 0; }
    .exam-form, .quick-registration, #novo-tutor form, .finance-confirm { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: end; }
    .exam-form label, .exam-form fieldset, #novo-tutor label, .finance-confirm label { margin: 0; }
    #regioes { display: grid; gap: 16px; min-width: 0; }
    #regioes fieldset { padding-bottom: 14px; }
    .conditions { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 4px 16px; }
    .conditions label { display: flex; align-items: center; gap: 10px; min-height: 44px; font-weight: 500; }
    .report-heading { margin: 8px 0 0; background: var(--soft); color: var(--deep); padding: 12px 16px; border-radius: 9px; }
    #galeria article { padding: 16px 0; border-bottom: 1px solid var(--edge); }
    #galeria img { width: 100%; height: 220px; object-fit: contain; background: var(--soft); border-radius: 10px; }
    #galeria button:disabled { opacity: .55; cursor: default; }
    #pdf .button { margin: 4px 0; }
    .exam-form .full-width { grid-column: 1 / -1; }
    .exam-form button, #novo-tutor button, #financeiro button { justify-self: start; }
    .quick-registration { padding-bottom: 14px; }
    .images { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr)); gap: 12px; margin-top: 16px; }
    .images img { display: block; width: 100%; height: auto; max-height: 360px; object-fit: contain; background: var(--paper); border: 1px solid var(--line); border-radius: 10px; }
    .access {
      min-height: 100dvh; max-width: 1080px; padding: 40px;
      display: grid; align-items: center; color: #292431;
    }
    .access-layout {
      display: grid; grid-template-columns: 1fr 1fr; align-items: center;
      margin: 0; padding: 56px 0; border: 1px solid #e6dfed; border-radius: 24px;
      box-shadow: 0 12px 40px #4009630a;
    }
    .access-intro { display: grid; justify-items: center; min-width: 0; padding: 0 10%; }
    .access-mark { display: block; width: 100%; max-width: 380px; height: auto; margin-block: 0 -8%; }
    .access-name { font-size: clamp(2rem, 5vw, 3.5rem); letter-spacing: -.04em; color: #400963; }
    .access-form { min-width: 0; padding: 6px clamp(36px, 5vw, 68px); border-left: 1px solid #e6dfed; }
    .access-form header { margin-bottom: 26px; }
    .access-form h1 { color: #400963; font-size: clamp(1.65rem, 3vw, 2.1rem); }
    .access-form small { display: block; color: #7129a5; font-size: .75rem; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; margin-bottom: 6px; }
    .access-form p { margin: 8px 0 0; color: #61596b; font-size: .9375rem; }
    .access-form [role=alert] { color: #92203d; font-weight: 600; margin-bottom: 16px; }
    .access-form label { font-size: .9375rem; gap: 8px; margin-bottom: 20px; }
    .access-form input, .access-form select {
      background: white; border-color: #94879f; font-size: 1rem; min-height: 50px; font-weight: 400;
    }
    .access-form button { width: 100%; min-height: 50px; background: #7129a5; margin-top: 6px; gap: 10px; }
    .access-form button:hover { background: #400963; }
    .access-form :focus-visible { outline: 3px solid #7129a5; outline-offset: 3px; }
    @media (max-width: 900px), (orientation: portrait) {
      .access { max-width: 548px; padding: 24px; }
      .access-layout { grid-template-columns: 100%; padding: 32px 40px 40px; gap: 28px; }
      .access-mark { max-width: min(290px, 30dvh); margin-block: -6% -12%; }
      .access-form { border: 0; padding: 0; }
      .access-form header { text-align: center; }
    }
    @media (max-width: 540px), (max-height: 650px) and (max-width: 900px) {
      .access { padding: 16px 12px; }
      .access-layout { padding: 22px clamp(16px, 6vw, 28px) 26px; gap: 22px; border-radius: 18px; }
      .access-intro { padding: 0; }
      .access-mark { max-width: clamp(148px, 26dvh, 224px); margin-block: -10px -20px; }
      .access-form header { margin-bottom: 18px; }
      .access-form label { margin-bottom: 14px; gap: 6px; }
    }
    @media (max-width: 960px) {
      .header-inner { gap: 12px; padding-inline: 22px; }
      .site-nav { order: 3; flex-basis: 100%; }
      main { padding: 26px 22px 48px; }
      .exam-card { gap: 14px; }
    }
    @media (max-width: 720px) {
      .header-inner { padding: 12px 14px; }
      .brand { font-size: 1.19rem; gap: 6px; }
      .brand .icon { width: 28px; height: 28px; }
      .account { gap: 9px; flex-wrap: wrap; justify-content: flex-end; font-size: .85rem; }
      .account button { padding-inline: 11px; }
      .site-nav.admin-nav { justify-content: center; }
      .site-nav a { justify-content: center; font-size: .86rem; padding-inline: 6px; }
      .site-nav .icon { display: none; }
      main { padding-inline: 14px; }
      .page-heading { margin-bottom: 20px; }
      .portal h1 { font-size: 1.8rem; }
      .portal h2 { font-size: 1.15rem; }
      section, article, .exam-card { padding: 16px; }
      .tutor-search label { flex-basis: 100%; }
      .tutor-search :is(button, .button) { flex: 1 1 auto; }
      .pet-actions { gap: 9px; width: 100%; }
      .pet-actions :is(.button,button) { flex: 1 1 auto; padding-inline: 10px; font-size: .9rem; }
      .exam-card { grid-template-columns: minmax(0,1fr) auto; gap: 14px 6px; }
      .exam-copy { grid-column: 1 / -1; }
      .exam-card .button { padding-inline: 10px; font-size: .86rem; }
      .exam-card .status { font-size: .8rem; padding-inline: 9px; }
      .exam-copy, .pet-summary { column-gap: 12px; }
      .exam-copy .icon, .pet-summary .icon { width: 42px; height: 42px; padding: 10px; }
      .metrics, .chart-meta, .exam-form, .quick-registration, #novo-tutor form, .finance-confirm { grid-template-columns: minmax(0,1fr); }
      .metrics { gap: 8px; }
      .metric { padding: 12px 14px; }
    }
    @media (max-width: 380px) {
      .site-nav.admin-nav { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); }
      .exam-card { grid-template-columns: minmax(0,1fr); }
      .exam-card .button { justify-self: start; }
      .exam-copy .icon, .pet-summary .icon { display: none; }
      .exam-copy, .pet-summary { grid-template-columns: minmax(0,1fr); }
    }
    @media (max-width: 280px) {
      .site-nav.admin-nav { grid-template-columns: minmax(0,1fr); }
      .account { margin-left: 0; }
      .portal .button, .portal button { padding-inline: 6px; }
      .portal section, .portal article { padding: 10px; }
    }
  </style>
  </head><body${access ? ' style="background: #f4f1f7"' : ''}>
    ${access ? `<main class="access"><section class="access-layout">
      <div class="access-intro">${logo
        ? '<img class="access-mark" src="/marca/animagem.jpeg" alt="Animagem — Diagnóstico por imagem veterinário" width="1600" height="1600">'
        : '<strong class="access-name">Animagem</strong>'}</div>
      <div class="access-form">${body}</div>
    </section></main>` : `<a class="skip" href="#conteudo">Pular para o conteúdo</a><header class="site-header"><div class="header-inner">
      <a class="brand" href="/">${icon('pets')}Animagem</a>
      ${user ? `<nav class="site-nav${user === 'admin' ? ' admin-nav' : ''}" aria-label="Menu principal">${navigation.map(([href, label, item]) =>
        `<a href="${href}"${active === item ? ' aria-current="page"' : ''}>${icon(item)}${label}</a>`).join('')}</nav>
      <form class="account" method="post" action="/sair"><span>${esc(accounts.get(user))}</span><button>Sair</button></form>` : ''}
    </div></header>
    <main class="portal" id="conteudo" tabindex="-1"><div class="page-heading"><h1>${esc(title)}</h1>${action}</div>${body}</main>`}
  </body></html>`;
}

function send(res, status, body, type = 'text/html; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

function redirect(res, location, cookie) {
  res.writeHead(303, { Location: location, ...(cookie ? { 'Set-Cookie': cookie } : {}) });
  res.end();
}

async function formData(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 25 * 1024 * 1024) {
      // Drain the remainder so the browser receives the error page.
      continue;
    }
    chunks.push(chunk);
  }
  if (bytes > 25 * 1024 * 1024) throw error('O envio excedeu 25 MB.', 413);
  try {
    return await new Response(Buffer.concat(chunks), {
      headers: { 'Content-Type': req.headers['content-type'] ?? '' }
    }).formData();
  } catch {
    throw error('Não foi possível ler o formulário.');
  }
}

function formatDate(value) {
  return new Date(value.replace(' ', 'T') + 'Z').toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short'
  });
}

const clinicIds = new Set(pilot ? ['ekovet'] : ['ekovet', 'outra-clinica']);
const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const money = cents => currency.format((BigInt(cents) / 100n).toString() + '.' + String(cents % 100).padStart(2, '0'));
const day = value => value.split('-').reverse().join('/');
const financialLabels = { a_conferir: 'A conferir', em_aberto: 'Em aberto', parcial: 'Parcialmente pago', recebido: 'Recebido' };
const validMonth = value => /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value);
const validDay = value => /^[1-9]\d{3}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value) &&
  new Date(value + 'T12:00:00Z').toISOString().slice(0, 10) === value;
const recordedNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function currentMonth() {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit'
  }).formatToParts(new Date());
  return parts.find(part => part.type === 'year').value + '-' + parts.find(part => part.type === 'month').value;
}

function financialFilter(params, defaults = false) {
  const clinic = String(params.get('clinica') ?? (defaults ? 'ekovet' : ''));
  const month = String(params.get('mes') ?? (defaults ? currentMonth() : ''));
  if (params.getAll('clinica').length > 1 || params.getAll('mes').length > 1 ||
      !clinicIds.has(clinic) || !validMonth(month)) throw error('Escolha uma clínica e um mês válidos.');
  return { clinic, month };
}

function financeUrl(clinic, month) {
  return '/financeiro?' + new URLSearchParams({ clinica: clinic, mes: month });
}

function valueInCents(value) {
  const match = /^(0|[1-9]\d{0,8})(?:[,.](\d{1,2}))?$/.exec(value);
  if (!match) throw error('Informe um valor não negativo, com até duas casas decimais e sem separador de milhar.');
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

function expectedFinancialRevision(form, name = 'revisao') {
  const values = form.getAll(name);
  const value = String(values[0] ?? '');
  if (values.length !== 1 || !/^(0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw error('Formulário financeiro desatualizado. Reabra a página antes de tentar novamente.', 409);
  }
  return Number(value);
}

const methods = { pix: 'Pix', credito: 'Crédito', debito: 'Débito' };
const methodNames = { ...methods, legado: 'Não informada' };
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const staleFinance = () => error('Os dados financeiros mudaram. Reabra a página antes de tentar novamente.', 409);

function addCents(a, b) {
  if (!Number.isSafeInteger(b) || b < 0 || !Number.isSafeInteger(a + b)) throw error('Valor financeiro inválido.', 409);
  return a + b;
}

function balance(exam) {
  const history = all(`SELECT r.id, r.valor_centavos, r.forma, r.registrado_em, r.data_exame, r.responsavel, s.correcao
    FROM recebimentos r LEFT JOIN estornos s ON s.recebimento=r.id WHERE r.exame=? ORDER BY r.rowid`, exam.id);
  const active = history.filter(r => r.correcao == null);
  const paid = active.reduce((sum, r) => addCents(sum, r.valor_centavos), 0);
  const pending = exam.financeiro_situacao === 'a_conferir';
  const amount = pending ? 0 : addCents(0, exam.valor_centavos);
  if (paid > amount || (pending && active.length)) throw error('O recebido não pode superar o valor do exame.', 409);
  const due = amount - paid;
  const state = pending ? 'a_conferir' : !active.length ? 'em_aberto' : !due ? 'recebido' : 'parcial';
  return { history, active, paid, due, state };
}

function financialExam(id, revision) {
  const exam = get('SELECT * FROM exames WHERE id = ?', id);
  if (!exam || !clinicIds.has(exam.solicitante) || exam.financeiro_revisao !== revision ||
      !Number.isSafeInteger(revision + 1)) throw staleFinance();
  return exam;
}

function updateBalance(exam) {
  const { state, active } = balance(exam);
  const last = state === 'recebido' ? active.at(-1) : null;
  const result = run(`UPDATE exames SET financeiro_situacao=?, baixa_id=?, baixado_em=?,
    data_exame=?, valor_centavos=?, financeiro_revisao=financeiro_revisao+1 WHERE id=? AND financeiro_revisao=?`,
    last ? 'recebido' : 'em_aberto', last?.id ?? null, last?.registrado_em ?? null,
    exam.data_exame, exam.valor_centavos, exam.id, exam.financeiro_revisao);
  if (result.changes !== 1) throw staleFinance();
}

function operation(form) {
  const key = field(form, 'operacao', 36, 'Operação');
  if (!uuidPattern.test(key)) throw staleFinance();
  return key;
}

function paymentMethod(form, amount) {
  const method = field(form, 'forma', 10, 'Forma de pagamento');
  if (!method && !amount) return null;
  if (!Object.hasOwn(methods, method)) throw error('Selecione Pix, crédito ou débito.');
  return amount ? method : null;
}

function recordPayments(exam, parts, key, request, user, now = recordedNow()) {
  const { state, due } = balance(exam);
  if (state === 'recebido' || state === 'a_conferir') throw staleFinance();
  const total = parts.reduce((sum, [, amount]) => addCents(sum, amount), 0);
  if (total > due || (!total && due)) throw error('O valor deve ser positivo e não pode superar o saldo.', 409);
  for (const [method, amount] of parts) {
    const saved = run(`INSERT INTO recebimentos(id, exame, valor_centavos, forma, registrado_em, data_exame, responsavel, operacao, pedido)
      VALUES(?,?,?,?,?,?,?,?,?)`, randomUUID(), exam.id, amount, method, now, exam.data_exame, user, key, request);
    if (saved.changes !== 1) throw staleFinance();
  }
  updateBalance(exam);
}

function financialTransaction(work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    work();
    db.exec('COMMIT');
  } catch (failure) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw failure;
  }
}

async function receivePayment(req, res, id, user) {
  const form = await formData(req);
  const revision = expectedFinancialRevision(form);
  const key = operation(form);
  const parts = [];
  for (const [method, label] of Object.entries(methods)) {
    const raw = field(form, method, 12, label);
    if (!raw) continue;
    const amount = valueInCents(raw);
    if (!amount) throw error('Informe valores positivos ou deixe o campo vazio.');
    parts.push([method, amount]);
  }
  if (!parts.length || [...form.keys()].some(k => !['revisao','operacao', ...Object.keys(methods)].includes(k))) {
    throw error('Informe o valor em pelo menos uma forma de pagamento.');
  }
  financialTransaction(() => {
    const exam = financialExam(id, revision);
    if (get('SELECT 1 FROM recebimentos WHERE operacao=?', key)) throw staleFinance();
    recordPayments(exam, parts, key, 'individual', user);
  });
  redirect(res, '/exames/' + id + '#financeiro');
}

function options(labels, selected = '') {
  return Object.entries(labels).map(([id, label]) =>
    `<option value="${id}"${id === selected ? ' selected' : ''}>${label}</option>`).join('');
}

const operationInput = () => `<input type="hidden" name="operacao" value="${randomUUID()}">`;
const methodInput = `<label>Forma de pagamento<select name="forma"><option value="">Selecione para receber</option>${options(methods)}</select></label>`;

function financialSection(exam) {
  if (!clinicIds.has(exam.solicitante)) return '';
  const { state, history, paid, due } = balance(exam);
  const revision = `<input type="hidden" name="revisao" value="${exam.financeiro_revisao}">`;
  const corrections = all('SELECT * FROM correcoes_baixa WHERE exame = ? ORDER BY id DESC', exam.id);
  return `<section id="financeiro"><h2>Financeiro do exame</h2>
    <p>Situação: <strong>${financialLabels[state]}</strong></p>
    ${state === 'a_conferir' ? '' : `<p>Realizado em ${day(exam.data_exame)}</p>
      <div class="metrics"><p class="metric"><strong>Valor acordado</strong>${money(exam.valor_centavos)}</p>
      <p class="metric metric-received"><strong>Recebido</strong>${money(paid)}</p>
      <p class="metric metric-open"><strong>Saldo</strong>${money(due)}</p></div>`}
    ${due ? `<h3>Registrar recebimento</h3>
      <p>Preencha uma ou mais formas de pagamento. Deixe as demais em branco.</p>
      <form class="finance-confirm" method="post" action="/exames/${exam.id}/receber">
        ${revision}${operationInput()}${Object.entries(methods).map(([method, label]) =>
          `<label>${label} (R$)<input name="${method}" inputmode="decimal" maxlength="12" placeholder="0,00"></label>`).join('')}
        <button>Registrar recebimento</button>
      </form>` : ''}
    ${state === 'recebido' ? '' : `<details class="pet-events"${state === 'a_conferir' || !due ? ' open' : ''}><summary>Conferir data e valor</summary>
    <form class="finance-confirm" method="post" action="/exames/${exam.id}/conferir-financeiro">
    ${revision}${operationInput()}
    <label>Data de realização<input type="date" name="data_exame" value="${esc(exam.data_exame ?? '')}" required></label>
    <label>Valor acordado (R$)<input name="valor" inputmode="decimal" maxlength="12" placeholder="150,00" value="${exam.valor_centavos == null ? '' : (exam.valor_centavos / 100).toFixed(2).replace('.', ',')}" required></label>
    <label>Ao confirmar<select name="situacao"><option value="em_aberto">Apenas conferir</option><option value="recebido">Quitar saldo</option></select></label>
    ${methodInput}<button>Confirmar dados financeiros</button></form></details>`}
    ${history.length ? `<h3>Histórico de recebimentos</h3>${history.map(r => `<article>
      <strong>${money(r.valor_centavos)} · ${r.valor_centavos ? methodNames[r.forma ?? 'legado'] : 'Valor zero'}</strong>
      <p>${r.registrado_em ? formatDate(r.registrado_em) : 'Data não informada'} · ${r.responsavel ? esc(accounts.get(r.responsavel) ?? r.responsavel) : 'Registro anterior'}</p>
      ${r.correcao ? '<strong>Estornado</strong>' : `<details><summary>Estornar recebimento</summary>
      <form method="post" action="/exames/${exam.id}/desfazer-baixa">
      ${revision}<input type="hidden" name="baixa_id" value="${esc(r.id)}">
      <label>Motivo da correção<textarea name="motivo" maxlength="1000" required></textarea></label>
      <button>Confirmar estorno</button></form></details>`}</article>`).join('')}` : ''}
    <p><a href="${esc(financeUrl(exam.solicitante, exam.data_exame?.slice(0, 7) ?? currentMonth()))}">Consultar mês da clínica</a></p>
    <h3>Correções de baixa</h3>${corrections.map(correction => `<article>
    <p>Correção registrada em ${formatDate(correction.corrigido_em)} por ${esc(accounts.get(correction.responsavel) ?? correction.responsavel)}.</p>
    <p>Motivo: ${esc(correction.motivo)}</p>
    <p>Baixa anterior: ${formatDate(correction.baixado_em_anterior)} · ${money(correction.valor_centavos)} · realização em ${day(correction.data_exame)}.</p>
    <p>Clínica: ${esc(accounts.get(correction.solicitante) ?? correction.solicitante)} · Identificador da baixa: ${esc(correction.baixa_id)}</p>
    </article>`).join('') || '<p>Nenhuma correção registrada.</p>'}</section>`;
}

async function undoSettlement(req, res, id, user) {
  const form = await formData(req);
  const receipt = field(form, 'baixa_id', 100, 'Baixa');
  const reason = field(form, 'motivo', 1000, 'Motivo');
  if (!receipt || !reason || reason.includes('\0')) throw error('Informe a baixa e o motivo da correção.');
  financialTransaction(() => {
    const payment = get('SELECT * FROM recebimentos WHERE exame=? AND id=?', id, receipt);
    if (!payment && !uuidPattern.test(receipt)) throw error('Informe uma baixa válida.');
    if (!payment) throw staleFinance();
    if (get('SELECT 1 FROM estornos WHERE recebimento=?', receipt)) return;
    const exam = financialExam(id, expectedFinancialRevision(form));
    const correction = run(`INSERT INTO correcoes_baixa
      (exame, baixa_id, motivo, corrigido_em, responsavel, baixado_em_anterior, data_exame, valor_centavos, solicitante, revisao_anterior)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, receipt, reason, recordedNow(), user, payment.registrado_em, payment.data_exame, payment.valor_centavos, exam.solicitante, exam.financeiro_revisao);
    if (correction.changes !== 1 || run('INSERT INTO estornos VALUES (?,?)', receipt, correction.lastInsertRowid).changes !== 1) throw staleFinance();
    updateBalance(exam);
  });
  redirect(res, '/exames/' + id + '#financeiro');
}

async function confirmFinancial(req, res, id, user) {
  const form = await formData(req);
  const revision = expectedFinancialRevision(form);
  const date = field(form, 'data_exame', 10, 'Data');
  const status = field(form, 'situacao', 12, 'Situação');
  if (!validDay(date) || !['em_aberto', 'recebido'].includes(status)) throw error('Confira a data e a situação do exame.');
  const cents = valueInCents(field(form, 'valor', 12, 'Valor'));
  financialTransaction(() => {
    const exam = financialExam(id, revision);
    const { paid, state } = balance(exam);
    const changed = exam.data_exame !== date || exam.valor_centavos !== cents;
    if (state === 'recebido') {
      if (changed || status !== 'recebido') throw staleFinance();
      return;
    }
    if (cents < paid) throw error('O valor acordado não pode ser inferior ao recebido líquido.', 409);
    Object.assign(exam, { data_exame: date, valor_centavos: cents, financeiro_situacao: 'em_aberto' });
    if (status === 'recebido' && (cents > paid || !cents)) {
      const method = paymentMethod(form, cents - paid);
      const key = operation(form);
      if (get('SELECT 1 FROM recebimentos WHERE operacao=?', key)) throw staleFinance();
      recordPayments(exam, [[method, cents - paid]], key, 'conferencia', user);
    } else {
      if (form.get('forma')) throw error('Selecione Quitar saldo para registrar um pagamento.');
      if (changed || state === 'a_conferir') updateBalance(exam);
    }
  });
  redirect(res, '/exames/' + id + '#financeiro');
}

// Missing snapshots must neither hide exams nor attribute today's names to past care.
const examQuery = `SELECT e.*,
  coalesce(i.animal_nome, 'Pet sem identificação histórica') AS nome,
  coalesce(i.tutor_nome, 'Tutor sem identificação histórica') AS tutor
  FROM exames e LEFT JOIN exame_identificacao i ON i.exame_id = e.id`;

function reportFilter(params, defaults) {
  const { clinic, month } = financialFilter(params, defaults || (params.has('clinica') && !params.has('mes') && !!params.get('inicio') && !!params.get('fim')));
  const from = field(params, 'inicio', 10, 'Início');
  const until = field(params, 'fim', 10, 'Fim');
  const status = field(params, 'situacao', 20, 'Situação');
  const method = field(params, 'metodo', 12, 'Forma');
  if (((from || until) && (!validDay(from) || !validDay(until) || from > until)) ||
      (status && !Object.hasOwn(financialLabels, status)) || (method && !Object.hasOwn(methodNames, method))) {
    throw error('Confira o intervalo, a situação e a forma de pagamento.');
  }
  return { clinic, month, from, until, status, method };
}

function monthlyFinance(params, defaults = false) {
  const filter = reportFilter(params, defaults);
  const { clinic, month, from, until, status, method } = filter;
  const exams = [];
  const totals = { total: 0, recebido: 0, em_aberto: 0 };
  const byMethod = { pix: 0, credito: 0, debito: 0, legado: 0 };
  const rows = all(`${examQuery} WHERE e.solicitante=? AND e.data_exame BETWEEN ? AND ?
    AND e.financeiro_situacao <> 'a_conferir' ORDER BY e.data_exame, e.id`, clinic, from || month + '-01', until || month + '-31');
  for (const exam of rows) {
    const { active, state, paid, due } = balance(exam);
    if (status && state !== status) continue;
    if (method && !active.some(r => r.valor_centavos && (r.forma ?? 'legado') === method)) continue;
    exams.push({ ...exam, state, paid, due });
    totals.total = addCents(totals.total, exam.valor_centavos);
    totals.recebido = addCents(totals.recebido, paid);
    totals.em_aberto = addCents(totals.em_aberto, due);
    for (const r of active) byMethod[r.forma ?? 'legado'] += r.valor_centavos;
  }
  return { ...filter, exams, totals, byMethod };
}

async function financePdf({ clinic, month, from, until, status, method, exams, totals, byMethod }) {
  // Load only for export; the other temporary-server suites do not need PDFKit.
  const { PDFDocument } = await import('pdfkit');
  const generatedAt = formatDate(recordedNow());
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40,
      info: { Title: 'Fechamento mensal', Author: 'Portal de Exames' } });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.once('end', () => resolve(Buffer.concat(chunks)));
    doc.once('error', reject);
    try {
      const left = 40;
      const width = doc.page.width - left * 2;
      const bottom = doc.page.height - 60;
      const columns = [
        { label: 'Realização', width: 78 },
        { label: 'Tutor', width: 164 },
        { label: 'Veterinário\nsolicitante', width: 118 },
        { label: 'Valor', width: 82, align: 'right' },
        { label: 'Situação', width: width - 442 }
      ];
      let pageNumber = 0;
      let y;
      function startPage() {
        if (pageNumber) doc.addPage();
        pageNumber++;
        doc.fillColor('#172c3b').font('Helvetica-Bold').fontSize(18)
          .text(from ? 'Fechamento por período' : 'Fechamento mensal', left, 40, { width });
        doc.font('Helvetica').fontSize(11).text(accounts.get(clinic), left, 67, { width });
        doc.fontSize(9).fillColor('#415563').text(
          (from ? 'Realização: ' + day(from) + ' a ' + day(until) : 'Mês de realização: ' + month.slice(5) + '/' + month.slice(0, 4)) + ' | Gerado em: ' + generatedAt,
          left, 87, { width });
        doc.fontSize(8).text('Página ' + pageNumber, left, doc.page.height - 52, { width, align: 'right', lineBreak: false });
        y = 115;
        if (pageNumber === 1) {
          doc.font('Helvetica-Bold').fontSize(10).fillColor('#172c3b')
            .text(from ? 'Totais do período' : 'Totais dos exames do mês selecionado', left, y, { width });
          y += 20;
          for (const [label, value] of [['Total conferido', totals.total], ['Recebido', totals.recebido], ['Em aberto', totals.em_aberto]]) {
            doc.font('Helvetica').text(label + ': ' + money(value), left, y, { width });
            y += 16;
          }
          const breakdown = Object.entries(byMethod).map(([key, value]) => methodNames[key] + ': ' + money(value)).join('   |   ');
          doc.fontSize(9).text(breakdown, left, y, { width });
          y = doc.y + 6;
          doc.text('Situação: ' + (financialLabels[status] ?? 'Todas') + '   |   Forma: ' + (methodNames[method] ?? 'Todas'), left, y, { width });
          y = doc.y + 6;
          const note = 'Exames A conferir ficam fora deste relatório e dos totais. Os totais seguem o mês de realização, mesmo quando a baixa ocorre em outro mês.';
          doc.fontSize(8).fillColor('#415563');
          const noteHeight = doc.heightOfString(note, { width, lineGap: 1 });
          doc.text(note, left, y + 4, { width, lineGap: 1 });
          y += noteHeight + 20;
        }
        doc.rect(left, y, width, 34).fill('#e8eff3');
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#172c3b');
        let x = left;
        for (const column of columns) {
          doc.text(column.label, x + 8, y + 7, { width: column.width - 16, align: column.align ?? 'left', lineGap: 1 });
          x += column.width;
        }
        y += 34;
      }
      startPage();
      if (!exams.length) {
        doc.font('Helvetica').fontSize(10).fillColor('#172c3b')
          .text(from || status || method ? 'Nenhum exame conferido para estes filtros.' : 'Nenhum exame conferido neste mês.', left + 8, y + 14, { width: width - 16 });
      }
      for (const [index, exam] of exams.entries()) {
        const cells = [day(exam.data_exame), exam.tutor, exam.veterinario_solicitante || 'Não cadastrado',
          money(exam.valor_centavos), financialLabels[exam.state]];
        doc.font('Helvetica').fontSize(9);
        const detail = `Exame #${exam.id} · ${exam.nome} · ${exam.tipo} | Recebido: ${money(exam.paid)} | Saldo: ${money(exam.due)}`;
        const footer = doc.heightOfString(detail, { width: width - 16 }) + 10;
        const height = footer + Math.max(30, ...cells.map((value, i) =>
          doc.heightOfString(value, { width: columns[i].width - 16, lineGap: 2 }) + 16));
        if (y + height > bottom) startPage();
        if (index % 2 === 0) doc.rect(left, y, width, height).fill('#f5f8fa');
        doc.font('Helvetica').fontSize(9).fillColor('#172c3b');
        let x = left;
        cells.forEach((value, i) => {
          doc.text(value, x + 8, y + 8, { width: columns[i].width - 16, align: columns[i].align ?? 'left', lineGap: 2 });
          x += columns[i].width;
        });
        doc.text(detail, left + 8, y + height - footer, { width: width - 16 });
        doc.moveTo(left, y + height).lineTo(left + width, y + height).lineWidth(0.4).stroke('#d5e0e7');
        y += height;
      }
      doc.end();
    } catch (failure) {
      doc.destroy();
      reject(failure);
    }
  });
}

function financePage(params) {
  const { clinic, month, from, until, status, method, exams, totals, byMethod } = monthlyFinance(params, true);
  const unconfirmed = !method && (!status || status === 'a_conferir') ? all(`${examQuery}
    WHERE e.solicitante = ? AND e.financeiro_situacao = 'a_conferir' ORDER BY e.id DESC`, clinic) : [];
  const clinics = [...accounts].filter(([id]) => clinicIds.has(id)).map(([id, label]) =>
    `<option value="${id}" ${id === clinic ? 'selected' : ''}>${esc(optionLabel(id, label))}</option>`).join('');
  const rows = exams.map(exam => `<tr><td>${exam.state !== 'recebido'
    ? `<input type="hidden" name="revisao_${exam.id}" value="${exam.financeiro_revisao}"><label><input type="checkbox" name="exames" value="${exam.id}">#${exam.id}</label>` : '—'}</td>
    <td>${day(exam.data_exame)}</td><td><a href="/exames/${exam.id}">${esc(exam.nome)}</a></td>
    <td>${esc(exam.tutor)}</td><td>${esc(exam.tipo)}</td><td>${money(exam.valor_centavos)}</td>
    <td>${money(exam.paid)}</td><td>${money(exam.due)}</td>
    <td>${financialLabels[exam.state]}${exam.baixado_em ? '<br>Baixa em ' + formatDate(exam.baixado_em) : ''}</td>
    <td>${exam.due ? `<input aria-label="Distribuir no exame ${exam.id} (R$)" name="valor_${exam.id}" inputmode="decimal" maxlength="12" placeholder="R$">` : '—'}</td></tr>`).join('');
  const context = { clinica: clinic, mes: month, inicio: from, fim: until, situacao: status, metodo: method };
  return `<section><form class="finance-filter" action="/financeiro">
    <label>Clínica<select name="clinica">${clinics}</select></label>
    <label>Mês de realização<input type="month" name="mes" value="${month}" required></label>
    <label>Situação<select name="situacao"><option value="">Todas</option>${options(financialLabels,status)}</select></label>
    <label>Forma de pagamento<select name="metodo"><option value="">Todas</option>${options(methodNames,method)}</select></label>
    <label>Início opcional<input type="date" name="inicio" value="${from}"></label>
    <label>Fim opcional<input type="date" name="fim" value="${until}"></label>
    <div class="pet-actions filter-actions"><button>Consultar</button><button formaction="/financeiro/pdf">Exportar PDF</button>
    <a href="${esc(financeUrl(clinic,month))}">Limpar filtros</a></div></form>
    <p class="muted">O intervalo substitui o mês. A forma seleciona exames e mantém todos os pagamentos desses exames nos totais.</p></section>
    <section><h2>${from ? 'Totais do período selecionado' : 'Totais dos exames do mês selecionado'}</h2>
    <p class="muted">${from ? day(from) + ' a ' + day(until) : month.slice(5) + '/' + month.slice(0,4)} · ${esc(accounts.get(clinic))}</p>
    <div class="metrics">
      <p class="metric"><strong>Total conferido:</strong> ${money(totals.total)}</p>
      <p class="metric metric-received"><strong>Recebido:</strong> ${money(totals.recebido)}</p>
      <p class="metric metric-open"><strong>Em aberto:</strong> ${money(totals.em_aberto)}</p>
    </div>
    <h3>Recebimentos líquidos por forma</h3>
    <div class="chart-meta">${Object.entries(byMethod).map(([key,value]) =>
      `<p>${methodNames[key]} · <strong>${money(value)}</strong></p>`).join('')}</div></section>
    <section><h2>Exames do período</h2>${exams.length ? `<form method="post" action="/financeiro/baixar">
    ${operationInput()}${Object.entries(context).map(([name,value]) => `<input type="hidden" name="${name}" value="${value}">`).join('')}
    <div class="table-scroll" tabindex="0" role="region" aria-label="Exames do mês selecionado"><table class="payments"><thead><tr><th>Baixa</th><th>Realização</th><th>Animal</th><th>Tutor</th><th>Tipo</th><th>Valor</th><th>Recebido</th><th>Saldo</th><th>Situação</th><th>Manual (R$)</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    ${exams.some(e => e.state !== 'recebido') ? `<h3>Baixa em lote</h3>
    <p>Selecione os exames. Para distribuir um pagamento, escolha Manual, informe o total e preencha a última coluna dos selecionados.</p>
    <div class="finance-filter">${methodInput}
    <label>Distribuição<select name="distribuicao"><option value="integral">Quitar saldos</option><option value="manual">Manual</option></select></label>
    <label>Total manual (R$)<input name="total" inputmode="decimal" placeholder="Somente manual"></label>
    <button>Dar baixa nos selecionados</button></div>` : ''}</form>`
    : from || status || method ? '<p>Nenhum exame conferido para estes filtros.</p>' : '<p>Nenhum exame conferido neste mês.</p>'}</section>
    ${!method && (!status || status === 'a_conferir') ? `<section><h2>A conferir nesta clínica (${unconfirmed.length})</h2>
    <p>Sem data confirmada, estes exames ficam fora do período, dos totais e do PDF.</p>
    ${unconfirmed.map(exam => `<article>${esc(exam.nome)} · ${esc(exam.tutor)} · ${esc(exam.tipo)}
    <a href="/exames/${exam.id}#financeiro">Conferir dados do exame ${exam.id}</a></article>`).join('') || '<p>Nenhum exame a conferir.</p>'}</section>` : ''}`;
}

async function settleSelected(req, res, user) {
  const form = await formData(req);
  const { clinic, month, from, until, status, method } = reportFilter(form, false);
  const selected = form.getAll('exames');
  if (!selected.length || selected.length > 5000 || new Set(selected).size !== selected.length ||
      selected.some(id => !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw error('Selecione exames válidos, sem repetições.');
  }
  const revisions = selected.map(id => expectedFinancialRevision(form, 'revisao_' + id));
  const key = operation(form);
  const mode = field(form, 'distribuicao', 12, 'Distribuição') || 'integral';
  if (!['integral','manual'].includes(mode)) throw error('Distribuição inválida.');
  const manual = mode === 'manual';
  const amounts = selected.map(id => field(form, 'valor_' + id, 12, 'Valor por exame'));
  const selection = new Set(selected);
  for (const [name, value] of form) {
    if (name.startsWith('valor_') && value && !selection.has(name.slice(6))) {
      throw error('Selecione todos os exames que receberam valores manuais.');
    }
  }
  const rawTotal = field(form, 'total', 16, 'Total');
  if (!manual && (amounts.some(Boolean) || rawTotal)) throw error('Escolha distribuição manual para informar valores.');
  const declared = manual ? valueInCents(rawTotal) : null;
  const request = JSON.stringify([clinic, month, from, until, status, method, mode, declared, form.get('forma'), selected, revisions, amounts]);
  const fingerprint = createHash('sha256').update(request).digest('hex');
  financialTransaction(() => {
    const replay = get('SELECT pedido FROM recebimentos WHERE operacao=?', key);
    if (replay && replay.pedido !== fingerprint) throw staleFinance();
    let total = 0;
    const entries = [];
    for (const [i, id] of selected.entries()) {
      const exam = get('SELECT * FROM exames WHERE id=?', id);
      if (!exam || exam.solicitante !== clinic || !validDay(exam.data_exame ?? '') ||
          (from ? exam.data_exame < from || exam.data_exame > until : exam.data_exame.slice(0,7) !== month)) throw staleFinance();
      const previous = replay && get('SELECT 1 FROM recebimentos WHERE exame=? AND operacao=?', id, key);
      financialExam(id, revisions[i] + (previous ? 1 : 0));
      if (replay) continue;
      const { state, active, due } = balance(exam);
      if (state === 'a_conferir' || (status && status !== state) ||
          (method && !active.some(r => r.valor_centavos && (r.forma ?? 'legado') === method))) throw staleFinance();
      if (state === 'recebido') {
        if (manual) throw staleFinance();
        continue;
      }
      const amount = manual ? valueInCents(amounts[i]) : due;
      if (amount > due || (manual && !amount)) throw error('Confira os valores distribuídos e os saldos.', 409);
      total = addCents(total, amount);
      entries.push({ exam, amount });
    }
    if (replay) return;
    if (manual && declared !== total) throw error('A soma dos valores deve ser igual ao total informado.');
    const payment = paymentMethod(form, total);
    const now = recordedNow();
    for (const { exam, amount } of entries) {
      recordPayments(exam, [[amount ? payment : null, amount]], key, fingerprint, user, now);
    }
  });
  const filters = new URLSearchParams({ clinica: clinic, mes: month });
  for (const [name, value] of Object.entries({ inicio: from, fim: until, situacao: status, metodo: method })) {
    if (value) filters.set(name, value);
  }
  redirect(res, '/financeiro?' + filters);
}

function examStatus(exam) {
  return exam.publicado
    ? '<span class="status">Publicado</span>'
    : '<span class="status status-pending">Aguardando laudo</span>';
}

function examCard(exam) {
  return `<article class="exam-card"><div class="exam-copy">${icon(exam.tipo === 'Raio-X' ? 'xray' : 'ultrasound')}<span class="exam-type">${esc(exam.tipo)}</span>
    <strong class="exam-name">${esc(exam.nome)}</strong>
    <div class="muted">${esc(exam.tutor)} · Pedido em ${formatDate(exam.criado)}</div></div>
    ${examStatus(exam)}
    <a class="button button-secondary" href="/exames/${exam.id}">Abrir prontuário</a></article>`;
}

function examDashboard(user, params) {
  validateFilters(params, ['tipo']);
  const types = ['Todos', 'Ultrassom', 'Raio-X'];
  const type = params.get('tipo') ?? 'Todos';
  if (!types.includes(type)) throw error('Escolha Todos, Ultrassom ou Raio-X.');
  const admin = user === 'admin';
  const access = admin ? '1' : 'e.publicado = 1 AND e.solicitante = ?';
  const args = admin ? [] : [user];
  const filtered = type !== 'Todos';
  if (filtered) args.push(type);
  const exams = all(`${examQuery} WHERE ${access}${filtered ? ' AND e.tipo = ?' : ''}
    ORDER BY e.publicado ASC, e.id DESC`, ...args);
  const tabs = `<nav class="pet-tabs" aria-label="Modalidade dos exames">${types.map(label =>
    `<a href="${label === 'Todos' ? '/' : '/?tipo=' + label}"${type === label ? ' aria-current="page"' : ''}>${label}</a>`
  ).join('')}</nav>`;
  if (filtered && !exams.length) {
    return tabs + `<article class="empty">Nenhum exame de ${type} encontrado. <a href="/">Limpar filtro</a></article>`;
  }
  const pending = admin
    ? examGroup('Aguardando laudo', exams.filter(exam => !exam.publicado), 'Nenhum exame aguardando laudo.')
    : '';
  return tabs + pending + examGroup('Laudos publicados', exams.filter(exam => exam.publicado), 'Nenhum exame disponível.');
}

function examGroup(title, exams, empty) {
  return `<h2 class="section-heading">${title} <span>${exams.length}</span></h2>
    ${exams.map(examCard).join('') || `<article class="empty">${empty}</article>`}`;
}

function field(form, key, max, label) {
  const values = form.getAll(key);
  if (values.length > 1 || values.some(value => typeof value !== 'string')) {
    throw error(`Envie apenas um valor para ${label}.`);
  }
  const value = (values[0] ?? '').trim();
  if (value.length > max) throw error(`${label}: use até ${max} caracteres.`);
  return value;
}

function idValue(value) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw error('Identificador inválido.');
  }
  return Number(value);
}

function optionalId(params, key) {
  if (!params.has(key)) return null;
  const values = params.getAll(key);
  if (values.length !== 1 || typeof values[0] !== 'string') throw error('Envie apenas um identificador.');
  return idValue(values[0]);
}

function findTutor(id) {
  const tutor = get('SELECT * FROM tutores WHERE id = ?', id);
  if (!tutor) throw error('Tutor não encontrado.', 404);
  return tutor;
}

function findPet(id, tutorId = null) {
  const pet = get('SELECT * FROM animais WHERE id = ?', id);
  if (!pet) throw error('Pet não encontrado.', 404);
  if (tutorId !== null && pet.tutor_id !== tutorId) throw error('O pet não pertence ao tutor selecionado.');
  return pet;
}

function insertPet(name, tutorId) {
  const result = run(`INSERT INTO animais (nome, tutor, telefone, tutor_id)
    SELECT ?, nome, telefone, id FROM tutores WHERE id = ?`, name, tutorId);
  if (!result.changes) throw error('Tutor não encontrado.', 404);
  return result.lastInsertRowid;
}

function petLabel(pet) {
  return `${esc(pet.nome)} · #${pet.id}`;
}

const situationNames = { ativo: 'Ativo', arquivado: 'Arquivado', falecido: 'Falecido' };
const situationTabs = { ativo: 'Ativos', arquivado: 'Arquivados', falecido: 'Obituário' };
const actionLabels = {
  arquivar: 'Arquivar pet', reativar: 'Reativar pet',
  falecimento: 'Registrar falecimento', corrigir: 'Corrigir falecimento'
};
const situationSQL = `COALESCE((SELECT h.nova FROM animal_situacao_historico h
  WHERE h.animal_id = a.id ORDER BY h.id DESC LIMIT 1), 'ativo')`;

function situationBadge(state) {
  return `<span class="status status-${state}">${situationNames[state]}</span>`;
}

function activePet(id, tutorId) {
  const pet = findPet(id, tutorId);
  if (get(`SELECT ${situationSQL} AS situacao FROM animais a WHERE a.id = ?`, pet.id).situacao !== 'ativo') {
    throw error('Somente pets ativos podem receber novos exames.', 409);
  }
}

function transitions(last) {
  if (last?.nova === 'falecido') return { corrigir: last.anterior };
  return last?.nova === 'arquivado'
    ? { reativar: 'ativo', falecimento: 'falecido' }
    : { arquivar: 'arquivado', falecimento: 'falecido' };
}

function situationPanel(pet, events) {
  const actions = Object.keys(transitions(events[0])).map(action =>
    `<a class="button button-secondary" href="/animais/${pet.id}/situacao?acao=${action}">${actionLabels[action]}</a>`);
  return `<section><h2>Situação cadastral</h2>
    <p>${events[0]?.nova === 'falecido' ? 'Falecimento registrado' +
      (events[0].data_falecimento ? ' em ' + day(events[0].data_falecimento) : ' sem data informada') + '. ' : ''}
    ${events.length && events[0].nova !== 'ativo' ? 'Novos exames estão bloqueados. Os anteriores podem ser concluídos.' : 'Este pet pode receber novos exames.'}</p>
    <div class="pet-actions">${actions.join('')}</div>
    ${events.length ? `<details class="pet-events"><summary>Histórico de situações (${events.length})</summary>
      <ol>${events.map(event => `<li><strong>${situationNames[event.anterior]} → ${situationNames[event.nova]}</strong>
        · ${formatDate(event.registrado_em)} · ${esc(accounts.get(event.responsavel) ?? event.responsavel)}
        ${event.data_falecimento ? '<br>Data do falecimento · ' + day(event.data_falecimento) : ''}
        ${event.observacao ? '<br>Observação · ' + esc(event.observacao) : ''}
        ${event.justificativa ? '<br>Correção · ' + esc(event.justificativa) : ''}</li>`).join('')}</ol></details>` : ''}
    </section>`;
}

function situationPage(res, user, pet, last, action, form = new URLSearchParams(), message = '') {
  const choices = transitions(last);
  if (!Object.hasOwn(choices, action)) throw error('Ação indisponível para a situação atual.', 409);
  const path = '/animais/' + pet.id;
  const value = key => typeof form.get(key) === 'string' ? esc(form.get(key)) : '';
  const death = action === 'falecimento';
  const correction = action === 'corrigir';
  const body = `<section class="pet-form">
    <p>${petLabel(pet)} · Tutor · ${esc(pet.tutor)}</p>
    <p>${situationBadge(last?.nova ?? 'ativo')} → ${situationBadge(choices[action])}</p>
    <p>${choices[action] === 'ativo' ? 'Novos exames serão permitidos.' : 'Novos exames ficarão bloqueados.'}
      Os exames anteriores e o histórico serão preservados.</p>
    ${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ''}
    <form method="post" action="${path}/situacao">
      <input type="hidden" name="acao" value="${action}">
      <input type="hidden" name="revisao" value="${pet.cadastro_revisao}">
      ${death ? `<label>Data do falecimento (opcional)<input type="date" name="data" max="${localDay.format(new Date())}" value="${value('data')}"></label>
        <label>Observação (opcional)<textarea name="observacao" maxlength="500">${value('observacao')}</textarea></label>
        <label class="pet-confirm"><input type="checkbox" name="confirmar" value="sim" required>Confirmo o falecimento de ${esc(pet.nome)}.</label>` : ''}
      ${correction ? `<label>Justificativa da correção<textarea name="justificativa" required maxlength="500">${value('justificativa')}</textarea></label>` : ''}
      <div class="pet-actions"><button>${actionLabels[action]}</button>
        <a class="button button-secondary" href="${path}">Cancelar</a></div>
    </form></section>`;
  return send(res, message ? 400 : 200, page(actionLabels[action], body, user, { active: 'pets' }));
}

const latestSituation = id => get('SELECT * FROM animal_situacao_historico WHERE animal_id = ? ORDER BY id DESC LIMIT 1', id);

async function changeSituation(req, res, id, user) {
  const form = await formData(req);
  const action = field(form, 'acao', 20, 'Ação');
  const revision = field(form, 'revisao', 16, 'Revisão');
  const stale = () => error('A situação ou o cadastro mudou. Confira a ficha antes de tentar novamente.', 409);
  db.exec('BEGIN IMMEDIATE');
  try {
    const pet = findPet(id);
    const last = latestSituation(id);
    const choices = transitions(last);
    if (revision !== String(pet.cadastro_revisao) || !Object.hasOwn(choices, action)) throw stale();
    if (!Number.isSafeInteger(pet.cadastro_revisao + 1)) throw error('Limite de revisões atingido.', 409);
    const allowed = ['acao', 'revisao'];
    if (action === 'falecimento') allowed.push('confirmar', 'data', 'observacao');
    if (action === 'corrigir') allowed.push('justificativa');
    if ([...form].some(([key, value]) => !allowed.includes(key) || typeof value !== 'string' || value.includes('\0'))) {
      throw error('Confira os campos enviados.');
    }
    const date = field(form, 'data', 10, 'Data do falecimento') || null;
    const note = field(form, 'observacao', 500, 'Observação') || null;
    const reason = field(form, 'justificativa', 500, 'Justificativa') || null;
    if (action === 'falecimento') {
      if (field(form, 'confirmar', 3, 'Confirmação') !== 'sim') throw error('Confirme o falecimento para prosseguir.');
      if (date && (!validDay(date) || date > localDay.format(new Date()) || (petProfile(id).nascimento > date))) {
        throw error('Informe uma data válida, até hoje e não anterior ao nascimento.');
      }
    }
    if (action === 'corrigir' && !reason) throw error('Informe a justificativa da correção.');
    const updated = run('UPDATE animais SET cadastro_revisao = cadastro_revisao + 1 WHERE id = ? AND cadastro_revisao = ?',
      id, pet.cadastro_revisao);
    if (updated.changes !== 1) throw stale();
    const saved = run(`INSERT INTO animal_situacao_historico
      (animal_id, anterior, nova, acao, responsavel, data_falecimento, observacao, justificativa)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, last?.nova ?? 'ativo', choices[action], action, user, date, note, reason);
    if (saved.changes !== 1) throw stale();
    db.exec('COMMIT');
  } catch (failure) {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (failure.status === 400) return situationPage(res, user, findPet(id), latestSituation(id), action, form, failure.message);
    if (failure.status !== 409) throw failure;
    return send(res, 409, page('Confira o cadastro', `<p class="form-error" role="alert">${esc(failure.message)}</p>
      <a href="/animais/${id}">Recarregar ficha atualizada</a>`, user, { active: 'pets' }));
  }
  return redirect(res, '/animais/' + id + '?situacao=salva');
}

function validateFilters(params, allowed) {
  for (const [key, value] of params) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1 || /[\u0000-\u001f\u007f\ufffd]/u.test(value)) {
      throw error('Parâmetros de pesquisa inválidos. Confira os filtros e tente novamente.');
    }
  }
}

const normalizeName = value => (value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const digits = value => (value ?? '').replace(/\D/g, '');
db.function('nome_busca', { deterministic: true }, normalizeName);
db.function('telefone_busca', { deterministic: true }, digits);

function registrySearch(params, pets = false) {
  validateFilters(params, pets ? ['busca', 'situacao'] : ['busca']);
  if (params.get('busca')?.length > 100) throw error('Busca: use até 100 caracteres.');
  const query = field(params, 'busca', 100, 'Busca');
  if (!query) return { query, condition: '1', args: [] };
  const name = normalizeName(query);
  if (!name) throw error('Informe um nome ou telefone para buscar.');
  const conditions = ['instr(nome_busca(t.nome), ?) > 0'];
  const args = [name];
  if (pets) {
    conditions.push('instr(nome_busca(a.nome), ?) > 0');
    args.push(name);
  }
  // A palavra "Sol" ou um nome como "Bia 2" nunca deve pesquisar telefones.
  if (/^[\d\s()+.-]+$/.test(query) && /\d/.test(query)) {
    conditions.push('instr(telefone_busca(t.telefone), ?) > 0');
    args.push(digits(query));
  }
  return { query, condition: conditions.join(' OR '), args };
}

function searchForm(query, state) {
  const path = state ? '/animais' : '/tutores';
  const clear = state ? path + '?situacao=' + state : path;
  return `<section><form class="tutor-search" role="search" action="${path}">
    ${state ? `<input type="hidden" name="situacao" value="${state}">` : ''}
    <label>${state ? 'Buscar por pet, tutor ou telefone' : 'Buscar por nome ou telefone'}
      <input type="search" name="busca" maxlength="100" value="${esc(query)}"></label>
    <button>Buscar</button>${query ? `<a class="button button-secondary" href="${clear}">Limpar busca</a>` : ''}
  </form></section>`;
}

function petList(params) {
  const { query, condition, args } = registrySearch(params, true);
  const state = params.get('situacao') ?? 'ativo';
  if (!Object.hasOwn(situationTabs, state)) throw error('Situação inválida.');
  const suffix = query ? '&amp;' + new URLSearchParams({ busca: query }) : '';
  const tabs = `<nav class="pet-tabs" aria-label="Situação dos pets">${Object.entries(situationTabs).map(([key, label]) =>
    `<a href="/animais?situacao=${key}${suffix}"${key === state ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`;
  const controls = tabs + searchForm(query, state);
  const pets = all(`SELECT a.id, a.nome, t.id AS tutor_id, t.nome AS responsavel
    FROM animais a LEFT JOIN tutores t ON t.id = a.tutor_id
    WHERE ${situationSQL} = ? AND (${condition})`, state, ...args);
  const collator = new Intl.Collator('pt-BR', { sensitivity: 'accent' });
  pets.sort((a, b) => collator.compare(a.nome, b.nome) || a.id - b.id);
  if (!pets.length && query) return controls + '<article class="empty">Nenhum pet encontrado nesta aba. Tente outro nome ou telefone.</article>';
  if (!pets.length) return controls + `<article class="empty"><h2>${state === 'falecido' ? 'Nenhum falecimento registrado' :
    'Nenhum pet ' + situationNames[state].toLowerCase()}</h2></article>`;
  return controls + pets.map(pet => `<article class="pet-card">
    <div class="pet-summary">${icon('pets')}<h2><a href="/animais/${pet.id}">${esc(pet.nome)}</a> <span class="pet-id">#${pet.id}</span></h2>
    <div class="muted">Tutor · ${pet.tutor_id
      ? `<a href="/tutores/${pet.tutor_id}">${esc(pet.responsavel)}</a>` : 'Vínculo não encontrado'}</div></div>
    <div class="pet-actions"><a class="button button-secondary" href="/animais/${pet.id}">Abrir ficha</a>
    ${state === 'ativo' ? `<a class="button" href="/novo?animal=${pet.id}">Registrar exame</a>` : ''}</div></article>`).join('');
}

const petFields = ['especie', 'raca', 'sexo', 'nascimento', 'idade', 'unidade', 'referencia'];
const sexes = ['Macho', 'Fêmea'];
const ageUnits = ['dias', 'meses', 'anos'];
const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });

function petProfile(id) {
  return { ...findPet(id), ...get('SELECT * FROM animal_detalhes WHERE animal_id = ?', id) };
}

function petEditPage(res, user, id, values, status = 200, message = '') {
  const path = '/animais/' + id;
  const value = key => typeof values.get(key) === 'string' ? esc(values.get(key)) : '';
  const select = (key, options) => `<select name="${key}"><option value="">Não informado</option>${
    options.map(option => `<option${values.get(key) === option ? ' selected' : ''}>${option}</option>`).join('')
  }</select>`;
  const today = localDay.format(new Date());
  const body = `<section class="pet-form">
    <p>Cadastro #${id} · Apenas o nome é obrigatório.</p>
    ${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ''}
    ${status === 409 ? `<p><a href="${path}/editar">Recarregar cadastro atualizado</a></p>` : ''}
    <form class="exam-form" method="post" action="${path}/editar">
      <input type="hidden" name="revisao" value="${value('revisao')}">
      <label>Nome do pet<input name="nome" required maxlength="100" value="${value('nome')}"></label>
      <label>Sexo${select('sexo', sexes)}</label>
      <label>Espécie<input name="especie" maxlength="60" value="${value('especie')}"></label>
      <label>Raça<input name="raca" maxlength="100" value="${value('raca')}"></label>
      <fieldset class="full-width"><legend>Nascimento ou idade aproximada</legend>
        <p class="muted">Informe a data de nascimento ou preencha os três campos da estimativa. Se não souber, deixe todos em branco.</p>
        <div class="quick-registration">
          <label class="full-width">Data de nascimento<input type="date" name="nascimento" max="${today}" value="${value('nascimento')}"></label>
          <label>Idade aproximada<input inputmode="numeric" name="idade" value="${value('idade')}"></label>
          <label>Unidade${select('unidade', ageUnits)}</label>
          <label class="full-width">Data de referência da estimativa<input type="date" name="referencia" max="${today}" value="${value('referencia')}"></label>
        </div>
      </fieldset>
      <div class="pet-actions full-width"><button>Salvar alterações</button>
        <a class="button button-secondary" href="${path}">Cancelar</a></div>
    </form></section>`;
  return send(res, status, page('Editar cadastro do pet', body, user, { active: 'pets' }));
}

function petValues(form) {
  for (const [key, value] of form) {
    if (!['nome', 'revisao', ...petFields].includes(key) || typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
      throw error('Envie apenas os campos do cadastro, com uma linha por valor.');
    }
  }
  const nome = field(form, 'nome', 100, 'Nome do pet');
  if (!nome) throw error('Informe o nome do pet.');
  const especie = field(form, 'especie', 60, 'Espécie') || null;
  const raca = field(form, 'raca', 100, 'Raça') || null;
  const sexo = field(form, 'sexo', 5, 'Sexo') || null;
  if (sexo && !sexes.includes(sexo)) throw error('Selecione um sexo válido.');
  const nascimento = field(form, 'nascimento', 10, 'Nascimento') || null;
  const referencia = field(form, 'referencia', 10, 'Referência') || null;
  const unidade = field(form, 'unidade', 5, 'Unidade') || null;
  const raw = field(form, 'idade', 16, 'Idade aproximada');
  const idade = raw ? Number(raw) : null;
  if (raw || unidade || referencia) {
    if (nascimento) throw error('Informe somente o nascimento ou a idade aproximada.');
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(idade) || !ageUnits.includes(unidade) || !referencia) {
      throw error('Informe a idade em número inteiro não negativo, a unidade e a data de referência.');
    }
  }
  const date = nascimento || referencia;
  if (date && (!validDay(date) || date > localDay.format(new Date()))) throw error('Informe uma data válida até hoje.');
  return { nome, especie, raca, sexo, nascimento, idade, unidade, referencia };
}

async function editPet(req, res, id, user) {
  const form = await formData(req);
  const stale = () => error('Este cadastro mudou. Recarregue os dados antes de salvar novamente.', 409);
  try {
    const data = petValues(form);
    const revision = form.get('revisao');
    if (form.getAll('revisao').length !== 1 || !/^(0|[1-9]\d*)$/.test(revision) ||
        !Number.isSafeInteger(Number(revision))) throw stale();

    db.exec('BEGIN IMMEDIATE');
    const pet = petProfile(id);
    if (pet.cadastro_revisao !== Number(revision)) throw stale();
    if (petFields.some(key => pet[key] != null && !form.has(key))) {
      throw error('Formulário incompleto. Recarregue o cadastro e confira os dados.');
    }
    const detailsChanged = petFields.some(key => (pet[key] ?? null) !== data[key]);
    const changed = detailsChanged || pet.nome !== data.nome;
    if (changed) {
      if (!Number.isSafeInteger(pet.cadastro_revisao + 1)) throw error('Limite de revisões atingido.', 409);
      const updated = run(`UPDATE animais SET nome = ?, cadastro_revisao = cadastro_revisao + 1
        WHERE id = ? AND cadastro_revisao = ?`, data.nome, id, pet.cadastro_revisao);
      if (updated.changes !== 1) throw stale();
      if (detailsChanged) {
        const saved = run(`INSERT INTO animal_detalhes (animal_id, especie, raca, sexo, nascimento, idade, unidade, referencia)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(animal_id) DO UPDATE SET
          especie = excluded.especie, raca = excluded.raca, sexo = excluded.sexo, nascimento = excluded.nascimento,
          idade = excluded.idade, unidade = excluded.unidade, referencia = excluded.referencia`,
          id, ...petFields.map(key => data[key]));
        if (saved.changes !== 1) throw error('Não foi possível salvar os detalhes do pet.', 500);
      }
    }
    db.exec('COMMIT');
    return redirect(res, '/animais/' + id + (changed ? '?edicao=salva' : '?edicao=igual'));
  } catch (failure) {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (failure.status === 404) throw failure;
    return petEditPage(res, user, id, form, failure.status || 500,
      failure.status ? failure.message : 'Não foi possível salvar o cadastro. Tente novamente.');
  }
}

function petDetail(pet) {
  const events = all('SELECT * FROM animal_situacao_historico WHERE animal_id = ? ORDER BY id DESC', pet.id);
  const state = events[0]?.nova ?? 'ativo';
  const age = pet.idade == null ? 'Não informada' :
    `${pet.idade} ${pet.idade === 1 ? ({ dias: 'dia', meses: 'mês', anos: 'ano' })[pet.unidade] : pet.unidade} em ${day(pet.referencia)}`;
  const tutor = get('SELECT * FROM tutores WHERE id = ?', pet.tutor_id);
  return `<p><a href="/animais?situacao=${state}">Voltar aos pets</a></p>
    <section class="pet-card"><div><strong>Cadastro #${pet.id}</strong> ${situationBadge(state)}
    <p>Tutor · ${tutor ? `<a href="/tutores/${tutor.id}">${esc(tutor.nome)}</a>` : 'Vínculo não encontrado'}</p></div>
    <div class="pet-actions"><a class="button button-secondary" href="/animais/${pet.id}/editar">Editar cadastro</a>
    ${state === 'ativo' ? `<a class="button" href="/novo?animal=${pet.id}">Registrar exame</a>` : ''}</div>
    <div class="chart-meta">
      <p>Espécie<br><strong>${esc(pet.especie || 'Não informada')}</strong></p>
      <p>Raça<br><strong>${esc(pet.raca || 'Não informada')}</strong></p>
      <p>Sexo<br><strong>${esc(pet.sexo || 'Não informado')}</strong></p>
      <p>${pet.nascimento ? 'Nascimento' : 'Idade aproximada'}<br><strong>${esc(pet.nascimento ? day(pet.nascimento) : age)}</strong></p>
    </div></section>
    ${situationPanel(pet, events)}
    <h2 class="section-heading">Histórico de exames</h2>
    ${animalHistory(pet.id).map(examCard).join('') || '<article class="empty">Nenhum exame registrado.</article>'}`;
}

// Keep a bounded set of issued forms per session. Expired keys cannot create pets.
function newPetForm(session, tutor) {
  const tutors = tutor ? [] : all('SELECT * FROM tutores ORDER BY nome, id');
  if (!tutor && !tutors.length) return `<section class="empty"><h2>Nenhum tutor cadastrado</h2>
    <p>Cadastre o responsável e use “Adicionar pet” na ficha dele.</p>
    <div class="pet-actions"><a class="button" href="/tutores#novo-tutor">Cadastrar tutor</a>
    <a href="/animais">Voltar aos pets</a></div></section>`;
  const key = randomUUID();
  const forms = session.petForms ??= new Map();
  if (forms.size >= 64) forms.delete(forms.keys().next().value);
  forms.set(key, { tutorId: tutor?.id });
  return petForm(key, tutor, tutors);
}

function petForm(key, tutor, tutors, name = '', selected = '', message = '') {
  return `<section class="pet-form">
    ${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ''}
    <form method="post" action="/animais">
    <input type="hidden" name="operacao" value="${key}">
    ${tutor ? `<p>Tutor responsável · <strong>${esc(tutor.nome)}</strong> · #${tutor.id}</p>
      <input type="hidden" name="tutor_id" value="${tutor.id}">`
    : `<label>Tutor responsável<select name="tutor_id" required>
      <option value="">Selecione um tutor</option>${tutors.map(t =>
        `<option value="${t.id}"${String(t.id) === selected ? ' selected' : ''}>#${t.id} · ${esc(t.nome)} · ${esc(t.telefone)}</option>`).join('')}
      </select></label><p><a href="/tutores#novo-tutor">Cadastrar novo tutor</a></p>`}
    <label>Nome do pet<input name="nome" required maxlength="100" value="${esc(name)}"></label>
    <div class="pet-actions"><button>Salvar pet</button>
    <a href="${tutor ? '/tutores/' + tutor.id : '/animais'}">Cancelar</a></div></form>
    <script>const petForm = document.querySelector('.pet-form form');
      petForm.addEventListener('submit', () => { petForm.querySelector('button').disabled = true; });
      window.addEventListener('pageshow', () => { petForm.querySelector('button').disabled = false; });
    </script></section>`;
}

async function createPet(req, res, session, user) {
  const form = await formData(req);
  const key = field(form, 'operacao', 36, 'operação');
  const operation = session.petForms?.get(key);
  if (!operation) throw error('Formulário expirado. Abra um novo cadastro de pet.', 409);
  const tutor = operation.tutorId ? findTutor(operation.tutorId) : null;
  try {
    if ([...form.keys()].some(k => !['nome', 'tutor_id', 'operacao'].includes(k))) {
      throw error('Envie somente o nome do pet e o tutor selecionado.');
    }
    const name = field(form, 'nome', 100, 'Nome do pet');
    if (!name) throw error('Informe o nome do pet.');
    const id = optionalId(form, 'tutor_id');
    if (!id) throw error('Selecione o tutor responsável.');
    if (tutor && tutor.id !== id) throw error('Confira o tutor da ficha.');
    if (operation.petId) {
      if (operation.owner !== id || operation.name !== name) throw error('Cadastro já enviado. Abra um novo formulário.', 409);
      return redirect(res, '/animais/' + operation.petId);
    }
    const petId = insertPet(name, id);
    Object.assign(operation, { petId, owner: id, name });
    return redirect(res, '/animais/' + petId);
  } catch (failure) {
    if (![400, 404].includes(failure.status) || operation.petId) throw failure;
    const tutors = tutor ? [] : all('SELECT * FROM tutores ORDER BY nome, id');
    return send(res, failure.status, page('Novo pet', petForm(key, tutor, tutors,
      input(form, 'nome', 100), input(form, 'tutor_id', 16), failure.message), user, { active: 'pets' }));
  }
}

function newExam(animalId, tutorId, form = new URLSearchParams(), message = '') {
  const tutor = tutorId ? findTutor(tutorId) : null;
  if (animalId) activePet(animalId, tutorId);
  const selection = `SELECT a.id, a.nome, t.nome AS tutor FROM animais a
    JOIN tutores t ON t.id = a.tutor_id WHERE ${situationSQL} = 'ativo'`;
  const animals = tutor ? all(selection + ' AND t.id = ? ORDER BY a.nome, a.id', tutor.id)
    : all(selection + ' ORDER BY a.nome, a.id');
  const options = animals.map(a =>
    `<option value="${a.id}" ${a.id === animalId ? 'selected' : ''}>#${a.id} · ${esc(a.nome)} · ${esc(a.tutor)}</option>`).join('');
  const requesters = [...accounts].filter(([id]) => id !== 'admin').map(([id, label]) =>
    `<option value="${id}"${form.get('solicitante') === id ? ' selected' : ''}>${esc(optionLabel(id, label))}</option>`).join('');
  return `<section>${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ''}
    <form class="exam-form" method="post" action="/exames">
    ${tutor ? `<input type="hidden" name="tutor_id" value="${tutor.id}"><strong class="full-width">Tutor · ${esc(tutor.nome)} · #${tutor.id}</strong>` : ''}
    <label class="full-width">Animal cadastrado<select name="animal"><option value="">Fazer cadastro rápido</option>${options}</select></label>
    <fieldset class="full-width" id="cadastro"><legend>Cadastro rápido</legend><div class="quick-registration">
    <label>Nome do animal<input name="nome" maxlength="100" value="${esc(input(form, 'nome', 100))}"></label>
    ${tutor ? '' : `<label>Nome do tutor<input name="tutor" maxlength="100" value="${esc(input(form, 'tutor', 100))}"></label>
    <label>Telefone fictício<input name="telefone" inputmode="tel" maxlength="30" value="${esc(input(form, 'telefone', 30))}"></label>`}
    </div></fieldset>
    <label>Tipo de exame<select name="tipo"><option>Ultrassom</option><option${form.get('tipo') === 'Raio-X' ? ' selected' : ''}>Raio-X</option></select></label>
    <label>Conta solicitante<select name="solicitante"><option value="">Tutor direto</option>${requesters}</select></label>
    <label class="full-width">Nome do veterinário solicitante (opcional)<input name="veterinario_solicitante" maxlength="100" value="${esc(input(form, 'veterinario_solicitante', 100))}"></label>
    <label class="full-width">Motivo do pedido<textarea name="motivo" maxlength="1000" required>${esc(input(form, 'motivo', 1000))}</textarea></label>
    <button>Salvar pedido</button>
    </form></section>
    <script>
      const animal = document.querySelector('[name=animal]');
      const cadastro = document.querySelector('#cadastro');
      function atualizarCadastro() {
        cadastro.hidden = cadastro.disabled = Boolean(animal.value);
        cadastro.querySelectorAll('input').forEach(input => input.required = !animal.value);
      }
      animal.addEventListener('change', atualizarCadastro);
      atualizarCadastro();
    </script>`;
}

async function createExam(req, res, user) {
  const form = await formData(req);
  const tutorId = optionalId(form, 'tutor_id');
  const quick = form.getAll('animal').length === 1 && form.get('animal') === '';
  const selected = quick ? null : optionalId(form, 'animal');
  if (tutorId) findTutor(tutorId);
  if (selected) findPet(selected, tutorId);
  if (form.has('animal_id')) throw error('Use um único identificador de animal.');
  let exam;
  try {
    const type = field(form, 'tipo', 30, 'Tipo de exame');
    const reason = field(form, 'motivo', 1000, 'Motivo do pedido');
    const requester = field(form, 'solicitante', 30, 'Conta solicitante');
    const veterinarian = requestingVet(form);
    const name = field(form, 'nome', 100, 'Nome do animal');
    const owner = field(form, 'tutor', 100, 'Nome do tutor');
    const phone = field(form, 'telefone', 30, 'Telefone');
    if (!['Ultrassom', 'Raio-X'].includes(type) || !reason ||
        (requester && (!accounts.has(requester) || requester === 'admin'))) throw error('Confira os dados do exame.');
    if ((selected && name) || ((selected || tutorId) && (owner || phone))) throw error('Não combine cadastros existentes e dados de outro cadastro.');
    if (!selected && (!name || (!tutorId && (!owner || !phone)))) throw error('Selecione um animal ou preencha o cadastro rápido.');

    db.exec('BEGIN IMMEDIATE');
    try {
      if (selected) activePet(selected, tutorId);
      let animal = selected;
      if (!animal) {
        let ownerId = tutorId;
        if (!ownerId) {
          run('INSERT OR IGNORE INTO tutores (nome, telefone) VALUES (?, ?)', owner, phone);
          ownerId = get('SELECT id FROM tutores WHERE nome = ? AND telefone = ?', owner, phone).id;
        }
        animal = insertPet(name, ownerId);
      }
      exam = run('INSERT INTO exames (animal, tipo, motivo, solicitante, veterinario_solicitante) VALUES (?, ?, ?, ?, ?)', animal, type, reason, requester, veterinarian);
      const identity = run(`INSERT INTO exame_identificacao (exame_id, tutor_id, animal_nome, tutor_nome, origem)
        SELECT e.id, t.id, a.nome, t.nome, 'pedido' FROM exames e
        JOIN animais a ON a.id = e.animal JOIN tutores t ON t.id = a.tutor_id
        WHERE e.id = ?`, exam.lastInsertRowid);
      if (identity.changes !== 1) throw error('Não foi possível identificar o pedido.', 409);
      db.exec('COMMIT');
    } catch (failure) {
      db.exec('ROLLBACK');
      throw failure;
    }
  } catch (failure) {
    if (failure.status !== 400) throw failure;
    return send(res, 400, page('Novo exame', newExam(selected, tutorId, form, failure.message), user));
  }
  redirect(res, '/exames/' + exam.lastInsertRowid);
}

function animalHistory(id) {
  return all(examQuery + ' WHERE e.animal = ? ORDER BY e.id DESC', id);
}

const reportFields = {
  nome: ['Pet', 120], tutor: ['Tutor', 120], especie: ['Espécie', 100], raca: ['Raça', 100],
  sexo: ['Sexo', 40], veterinario: ['Veterinário solicitante', 100],
  data: ['Data do exame', 10], idade: ['Idade', 120],
  indicacao: ['Indicação', 1000], achados: ['Achados', 12000], conclusao: ['Conclusão', 4000]
};
const patientConditions = ['Sem preparo', 'Jejum de sólidos', 'Sedado', 'Inquieto', 'Com dor',
  'Abdômen tenso', 'Respiração ofegante', 'Tremor'];
const abdominalFields = {
  vesicula_urinaria: 'Vesícula urinária', rins: 'Rins', baco: 'Baço', estomago: 'Estômago',
  figado: 'Fígado', vesicula_biliar: 'Vesícula biliar', pancreas: 'Pâncreas',
  alcas_intestinais: 'Alças intestinais', adrenais: 'Adrenais', observacoes: 'Observações adicionais'
};
const ultrasoundFields = {
  ...reportFields, clinica: ['Clínica/Hospital', 160],
  ...Object.fromEntries(Object.entries(abdominalFields).map(([key, label]) => [key, [label, 4000]])),
  impressao: ['Impressão diagnóstica', 4000]
};
const maxImages = exam => exam.tipo === 'Ultrassom' ? 16 : 8;

const radiographyFields = {
  ...reportFields, nome: ['Paciente', 120], tutor: ['Proprietário', 120], veterinario: ['Requisitante', 100],
  cidade: ['Cidade', 120], data_laudo: ['Data do laudo', 10], impressao: ['Impressão diagnóstica', 4000]
};
const regionLimit = 32;
const regionFields = { regiao: ['Região examinada', 160], projecoes: ['Projeções realizadas', 500],
  descricao: ['Relatório descritivo', 12000] };

function readRegions(form) {
  const names = Object.keys(regionFields);
  const columns = names.map(key => form.getAll(key));
  const count = columns[0].length;
  if (count > regionLimit || columns.some(values => values.length !== count)) {
    throw error('Confira os campos de cada região e o limite de ' + regionLimit + ' regiões.');
  }
  return Array.from({ length: count }, (_, i) => {
    const region = {};
    names.forEach((key, j) => {
      const [label, max] = regionFields[key];
      const raw = columns[j][i];
      if (typeof raw !== 'string') throw error('Valor inválido para ' + label);
      const value = raw.replace(/\r\n?/g, '\n');
      if (value.length > max || (key !== 'descricao' && value.includes('\n'))) {
        throw error('Região ' + (i + 1) + ' · ' + label + ' aceita até ' + max + ' caracteres.');
      }
      region[key] = value;
    });
    return region;
  }).filter(region => Object.values(region).some(value => value.trim()));
}

function reportData(form, exam, ultrasound) {
  const previous = JSON.parse(exam.dados || '{}');
  const data = { ...previous };
  for (const [key, [label, max]] of Object.entries(ultrasound ? ultrasoundFields : radiographyFields)) {
    if (!form.has(key)) continue;
    const entries = form.getAll(key);
    if (entries.length !== 1 || typeof entries[0] !== 'string') throw error('Valor inválido para ' + label);
    const value = entries[0].replace(/\r\n?/g, '\n');
    // A browser normalizes textarea line endings even when the user changes nothing.
    if (previous[key]?.replace(/\r\n?/g, '\n') === value) continue;
    if (value.length > max || (max < 1000 && value.includes('\n'))) throw error('Confira o campo ' + label + ' (máximo ' + max + ').');
    data[key] = value;
  }
  if (!ultrasound) {
    if (data.data_laudo && (!validDay(data.data_laudo) || data.data_laudo > localDay.format(new Date()))) {
      throw error('Confira a data do laudo.');
    }
    if (Object.keys(regionFields).some(key => form.has(key)) || form.has('editar_regioes')) {
      data.regioes = readRegions(form);
    }
    return data;
  }
  const conditions = form.getAll('condicoes');
  if (conditions.some(item => !patientConditions.includes(item)) || new Set(conditions).size !== conditions.length) {
    throw error('Confira as condições do paciente.');
  }
  data.condicoes = conditions;
  return data;
}

const models = new Map([['Ultrassom', 'Ultrassonografia'], ['Raio-X', 'Radiografia']]);
const imageLimit = 4 * 1024 * 1024;

function reportAge(pet, date) {
  if (pet.idade != null) {
    const unit = pet.idade === 1 ? ({ dias: 'dia', meses: 'mês', anos: 'ano' })[pet.unidade] : pet.unidade;
    return `Aprox. ${pet.idade} ${unit} em ${day(pet.referencia)}`;
  }
  if (!pet.nascimento || !date || pet.nascimento > date) return '';
  const [year, month, d] = date.split('-').map(Number);
  const [y, m, birthDay] = pet.nascimento.split('-').map(Number);
  const months = (year - y) * 12 + month - m - Number(d < birthDay);
  if (!months) {
    const days = (Date.parse(date) - Date.parse(pet.nascimento)) / 86400000;
    return days + (days === 1 ? ' dia' : ' dias');
  }
  const years = Math.floor(months / 12), rest = months % 12;
  return [years && years + (years === 1 ? ' ano' : ' anos'),
    rest && rest + (rest === 1 ? ' mês' : ' meses')].filter(Boolean).join(' e ');
}

function reportDefaults(exam) {
  const pet = petProfile(exam.animal);
  return { nome: exam.animal_nome, tutor: exam.tutor_nome, especie: pet.especie, raca: pet.raca,
    sexo: pet.sexo, veterinario: exam.veterinario_solicitante, data: exam.data_exame,
    idade: reportAge(pet, exam.data_exame), indicacao: exam.motivo };
}

function currentDraft(id, token, expected) {
  const session = sessions.get(token);
  if (session?.account !== 'admin' || session.expiresAt <= performance.now()) throw error('Acesso restrito.', 403);
  const exam = get(`SELECT e.*, i.animal_nome, i.tutor_nome, r.dados, r.salvo_em, coalesce(r.revisao,0) AS revisao
    FROM exames e LEFT JOIN exame_identificacao i ON i.exame_id=e.id
    LEFT JOIN laudo_rascunhos r ON r.exame=e.id WHERE e.id=?`, id);
  if (!exam) throw error('Exame não encontrado.', 404);
  if (exam.publicado || !models.has(exam.tipo)) throw error('Exame indisponível para montagem. Volte ao prontuário.', 409);
  if (expected !== undefined && exam.revisao !== expected) throw error('Outra edição foi salva. Confira a revisão atual antes de continuar.', 409);
  return exam;
}

// Check PNG chunks and bound inflation before passing pixels to PDFKit.
function checkPng(bytes, width, height) {
  const channels = new Map([[0, 1], [2, 3], [4, 2], [6, 4]]).get(bytes[25]);
  if (!channels || bytes[24] !== 8 || bytes.readUIntBE(26, 3) !== 0) return false;
  const chunks = [];
  let offset = 8;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    const tag = bytes.toString('latin1', offset + 4, offset + 8);
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    if (offset === 8 ? tag !== 'IHDR' || length !== 13 : tag === 'IHDR') return false;
    if (tag === 'IDAT') chunks.push(bytes.subarray(offset + 8, end));
    if (tag === 'IEND') {
      if (length || end + 4 !== bytes.length) return false;
      const row = width * channels + 1;
      const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: row * height });
      if (raw.length !== row * height) return false;
      for (let i = 0; i < raw.length; i += row) if (raw[i] > 4) return false;
      return true;
    }
    offset = end + 4;
  }
  return false;
}

async function readImage(file) {
  if (!file.size || file.size > imageLimit) throw error('Cada imagem deve ter até 4 MB e não pode estar vazia.');
  const bytes = Buffer.from(await file.arrayBuffer());
  const png = file.type === 'image/png' && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  const jpg = file.type === 'image/jpeg' && bytes.length > 20 && bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
  const invalid = error('Imagem inválida. Use JPEG ou PNG de 8 bits sem entrelaçamento, até 8 megapixels.');
  if (!png && !jpg) throw invalid;
  const { PDFDocument } = await import('pdfkit');
  try {
    const { width, height, bits, colorSpace } = png ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
      : new PDFDocument({ autoFirstPage: false }).openImage(bytes);
    if (!(width > 0 && height > 0 && width * height <= 8000000) ||
        (png && !checkPng(bytes, width, height)) || (jpg && (bits !== 8 || !colorSpace || !bytes.includes(Buffer.from([255, 218]))))) throw invalid;
    return { bytes, tipo: file.type };
  } catch { throw invalid; }
}

async function saveDraft(req, id, token) {
  const form = await formData(req);
  const rev = field(form, 'revisao', 16, 'Revisão');
  if (!/^(0|[1-9]\d*)$/.test(rev)) throw error('Revisão inválida.');
  const expected = Number(rev);
  const exam = currentDraft(id, token, expected);
  const limit = maxImages(exam);
  const ultrasound = exam.tipo === 'Ultrassom';
  const keys = ultrasound ? [...Object.keys(ultrasoundFields), 'condicoes'] :
    [...Object.keys(radiographyFields), ...Object.keys(regionFields), 'editar_regioes'];
  const allowed = new Set([...keys, 'revisao', 'ordem', 'imagens']);
  for (const key of form.keys()) if (!allowed.has(key)) throw error('Campo não permitido.');
  const data = reportData(form, exam, ultrasound);
  if (data.data && (!validDay(data.data) || data.data > localDay.format(new Date()))) throw error('Confira a data do exame.');
  const order = form.getAll('ordem'), files = form.getAll('imagens');
  const refs = order.filter(ref => ref !== 'nova');
  if (order.length > limit || order.length !== refs.length + files.length || new Set(refs).size !== refs.length ||
      refs.some(ref => typeof ref !== 'string' || !/^[1-9]\d?$/.test(ref) || Number(ref) > limit)) {
    throw error('Confira a ordem e o limite de ' + limit + ' imagens.');
  }
  if (files.reduce((n, file) => n + file.size, 0) > 4 * imageLimit) throw error('O total das imagens excede 16 MB.');
  const added = [];
  for (const file of files) added.push(await readImage(file));

  db.exec('BEGIN IMMEDIATE');
  try {
    currentDraft(id, token, expected);
    const images = order.map(ref => ref === 'nova' ? added.shift() :
      get('SELECT tipo, bytes FROM laudo_rascunho_imagens WHERE exame=? AND ordem=?', id, ref));
    if (images.some(image => !image)) throw error('Imagem ausente nesta revisão.', 409);
    if (images.reduce((sum, image) => sum + image.bytes.length, 0) > 4 * imageLimit) throw error('O total das imagens excede 16 MB.');
    run(`INSERT INTO laudo_rascunhos(exame,revisao,dados,salvo_em) VALUES(?,?,?,?)
      ON CONFLICT(exame) DO UPDATE SET revisao=excluded.revisao,dados=excluded.dados,salvo_em=excluded.salvo_em`,
      id, expected + 1, JSON.stringify(data), recordedNow());
    run('DELETE FROM laudo_rascunho_imagens WHERE exame=?', id);
    images.forEach(({ tipo, bytes }, i) => run('INSERT INTO laudo_rascunho_imagens(exame,ordem,tipo,bytes) VALUES(?,?,?,?)', id, i + 1, tipo, bytes));
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
}

const interpretationNotice = 'A interpretação do resultado deste exame e a conclusão diagnóstica são atos médicos, estes dependem da análise conjunta dos dados clínicos e demais exames do paciente - Consulte o médico veterinário responsável';

function clinicalPdf(doc, exam, data, images) {
  const rx = exam.tipo === 'Raio-X';
  const purple = '#512078', ink = '#282035', muted = '#635771', soft = '#F4EFF9';
  const left = 40, width = doc.page.width - 2 * left, end = 780;
  let y, pageNumber = 0;
  const text = (value, x, top, size, color = ink, font = 'Helvetica') => {
    doc.font(font).fontSize(size).fillColor(color).text(value, x, top, { lineBreak: false });
  };
  const bold = (value, x, top, size, color = purple) => text(value, x, top, size, color, 'Helvetica-Bold');
  const rule = top => doc.rect(left, top, width, 1).fill('#D9C9E5');
  const brand = reportLogo && doc.openImage(reportLogo);
  function page() {
    if (pageNumber++) doc.addPage();
    if (brand) doc.image(brand, left, 8, { fit: [104, 88], align: 'center', valign: 'center' });
    else bold('Animagem', left, 39, 17);
    bold(rx ? 'Laudo radiográfico' : 'Ultrassonografia abdominal', 158, 30, 19);
    text(`Exame ${exam.id}   /   Revisão ${exam.revisao}`, 159, 57, 10, muted);
    rule(94);
    rule(793);
    text('Animagem    /    Diagnóstico por imagem veterinário', left, 804, 9, muted);
    bold('Página ' + pageNumber, 493, 804, 9);
    y = 110;
  }
  const room = height => { if (y + height > end) page(); };
  function heading(title) {
    room(60);
    doc.roundedRect(left, y, width, 26, 4).fill(purple);
    bold(title, left + 11, y + 7, 11, 'white');
    y += 36;
  }
  // Measure every run in its actual font. Split even a token longer than the entire column.
  function lines(value, available, size, font = 'Helvetica') {
    doc.font(font).fontSize(size);
    const result = [];
    for (const paragraph of value.replace(/\r\n?/g, '\n').replaceAll('\t', '    ').split('\n')) {
      let row = '';
      for (const token of paragraph.match(/\S+|\s+/gu) || []) {
        if (doc.widthOfString(row + token) <= available) { row += token; continue; }
        if (row) result.push(row);
        row = '';
        for (const char of token) {
          if (doc.widthOfString(row + char) > available) { result.push(row); row = ''; }
          row += char;
        }
      }
      result.push(row);
    }
    return result;
  }
  function paragraph(label, value) {
    if (!value) return;
    const rows = lines(value, width - 2, 11);
    room(18 + Math.min(2, rows.length) * 15);
    bold(label, left, y, 11);
    y += 18;
    for (const row of rows) {
      if (y + 15 > end) {
        page();
        bold(label + ' (continuação)', left, y, 11);
        y += 18;
      }
      text(row, left, y, 11);
      y += 15;
    }
    y += 10;
  }

  function identification() {
    const identity = ['nome','tutor','especie','raca','sexo','idade','data','veterinario','clinica'].filter(key => data[key]);
    const column = width / 3;
    for (let i = 0; i < identity.length; i += 3) {
      const cells = identity.slice(i, i + 3).map(key => ({
        label: (rx ? radiographyFields : ultrasoundFields)[key][0], rows: lines(key === 'data' ? day(data[key]) : data[key], column - 22, 10)
      }));
      const height = 27 + Math.max(...cells.map(cell => cell.rows.length)) * 13;
      room(height);
      doc.rect(left, y, width, height).fill(soft);
      cells.forEach(({ label, rows }, index) => {
        const x = left + index * column + 10;
        bold(label, x, y + 6, 9);
        rows.forEach((row, j) => text(row, x, y + 20 + j * 13, 10));
      });
      y += height;
    }
    y += 12;
  }

  const professional = [process.env.VET_LAUDO_PROFISSIONAL, process.env.VET_LAUDO_CRMV]
    .filter(value => value?.trim()).flatMap(value => lines(value.trim(), width - 115, 10));
  if (professional.length > 10) throw error('Confira a identificação profissional configurada.');
  const block = 106 + professional.length * 14;
  function professionalBlock() {
    room(block);
    rule(y);
    bold('Identificação profissional', left, y + 12, 10);
    professional.forEach((row, i) => text(row, left, y + 30 + i * 14, 10));
    doc.rect(left, y + block - 25, 246, 1).fill('#B8A4C9');
    text('Espaço reservado para assinatura', left, y + block - 18, 9, muted);
    doc.roundedRect(left + width - 75, y + 12, 74, 74, 4).strokeColor('#B8A4C9').stroke();
    text('QR Code', left + width - 57, y + 45, 9, muted);
  }

  function radiography() {
    paragraph('Achados', data.achados);
    paragraph('Conclusão', data.conclusao);
    for (const [i, region] of (data.regioes ?? []).entries()) {
      room(90);
      const title = 'Região ' + (i + 1);
      const named = region.regiao && title + '   /   ' + region.regiao;
      if (named && doc.font('Helvetica-Bold').fontSize(11).widthOfString(named) <= width - 24) {
        heading(named);
      } else {
        heading(title);
        paragraph('Região examinada', region.regiao);
      }
      paragraph('Projeções realizadas', region.projecoes);
      paragraph('Relatório descritivo', region.descricao);
    }
    paragraph('Impressão diagnóstica', data.impressao);
    const place = [data.cidade, data.data_laudo && day(data.data_laudo)].filter(Boolean).join(', ');
    if (place) {
      const location = lines(place, width - 2, 11);
      room(location.length * 15 + 14 + block);
      for (const row of location) {
        text(row, left, y, 11);
        y += 15;
      }
      y += 14;
    }
    professionalBlock();
    for (const image of images) {
      page();
      identification();
      heading(`Radiografia ${image.ordem} de ${images.length}`);
      // PDFKit scales the placement matrix only. Do not rasterize or resize the source.
      doc.image(Buffer.from(image.bytes), left, y, {
        fit: [width, end - y], align: 'center', valign: 'center'
      });
    }
  }

  page();
  identification();
  paragraph('Indicação', data.indicacao);
  if (rx) return radiography();
  paragraph('Condições do paciente', data.condicoes?.join('  /  '));
  paragraph('Achados', data.achados);
  paragraph('Conclusão', data.conclusao);
  const sections = Object.entries(abdominalFields).filter(([key]) => data[key]);
  if (sections.length) {
    room(90);
    heading('Relatório ultrassonográfico abdominal');
    for (const [key, label] of sections) paragraph(label, data[key]);
  }
  paragraph('Impressão diagnóstica', data.impressao);
  const notice = lines(interpretationNotice, width - 24, 9, 'Helvetica-Oblique');
  const height = 20 + notice.length * 13;
  room(height + (images.length ? 0 : 18 + block));
  doc.roundedRect(left, y, width, height, 4).fill(soft);
  notice.forEach((row, i) => text(row, left + 12, y + 10 + 13 * i, 9, muted, 'Helvetica-Oblique'));
  y += height + 18;

  const cellWidth = (width - 12) / 2;
  for (let i = 0; i < images.length; i += 2) {
    // Keep each pair together, including the professional block after the final pair.
    const rowHeight = 207 + (i + 2 >= images.length ? block : 0);
    if (i === 0 || y + rowHeight > end) {
      room(36 + rowHeight);
      heading('Imagens do exame');
    }
    images.slice(i, i + 2).forEach(({ ordem, bytes }, column) => {
      const x = left + column * (cellWidth + 12);
      doc.image(Buffer.from(bytes), x, y, { fit: [cellWidth, 179], align: 'center', valign: 'center' });
      bold('Imagem ' + ordem, x, y + 185, 9);
    });
    y += 207;
  }
  professionalBlock();
}

async function buildReport(exam, images) {
  const { PDFDocument } = await import('pdfkit');
  const model = models.get(exam.tipo);
  const data = JSON.parse(exam.dados);
  // Freeze PDF metadata (including the file ID) for both representations.
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: {
    Title: model + ' - Exame ' + exam.id, CreationDate: new Date(exam.salvo_em.replace(' ', 'T') + 'Z')
  } });
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    doc.on('error', reject);
    doc.on('data', chunk => {
      size += chunk.length;
      if (size <= 24 * 1024 * 1024) chunks.push(chunk);
    });
    doc.on('end', () => size > 24 * 1024 * 1024
      ? reject(error('PDF muito grande. Reduza as imagens e salve novamente.', 413))
      : resolve(Buffer.concat(chunks)));
    clinicalPdf(doc, exam, data, images);
    doc.end();
  });
}

async function reportRoute(req, res, match, params, token) {
  const id = idValue(match[1]);
  const action = match[2];
  const exam = currentDraft(id, token);
  if (!action && req.method === 'POST') {
    await saveDraft(req, id, token);
    return send(res, 204, '');
  }
  if (req.method !== 'GET') throw error('Método inválido.', 405);
  if (!action) {
    const images = all('SELECT ordem, length(bytes) AS size FROM laudo_rascunho_imagens WHERE exame=? ORDER BY ordem', id);
    res.setHeader('Content-Security-Policy', res.getHeader('Content-Security-Policy') + "; img-src 'self' blob:");
    return send(res, 200, reportPage(exam, images));
  }
  const revision = idValue(field(params, 'revisao', 16, 'Revisão'));
  if (exam.revisao !== revision) throw error('Revisão desatualizada. Recarregue o montador.', 409);
  if (match[3]) {
    const image = get('SELECT tipo, bytes FROM laudo_rascunho_imagens WHERE exame=? AND ordem=?', id, match[3]);
    if (!image) throw error('Imagem não encontrada.', 404);
    return send(res, 200, image.bytes, image.tipo);
  }
  const images = all('SELECT ordem, bytes FROM laudo_rascunho_imagens WHERE exame=? ORDER BY ordem', id);
  const pdf = await buildReport(exam, images);
  currentDraft(id, token, revision);
  const disposition = action === 'baixar' ? 'attachment' : 'inline';
  res.setHeader('Content-Disposition', `${disposition}; filename="laudo-${id}-r${revision}.pdf"`);
  return send(res, 200, pdf, 'application/pdf');
}

function reportEditor(images, limit) {
  const form = document.querySelector('#rascunho');
  const gallery = document.querySelector('#galeria');
  const message = document.querySelector('#aviso');
  const picker = document.querySelector('#incluir');
  let dirty = false;
  function warn(text) {
    message.textContent = text;
    message.className = 'form-error';
    message.scrollIntoView({ block: 'center' });
  }
  function changed() {
    dirty = true;
    document.querySelector('#pdf').hidden = true;
    message.textContent = 'Alterações não salvas. Salve para gerar o PDF atualizado.';
    message.className = 'muted';
    document.querySelector('#estado').textContent = 'Alterações não salvas';
  }
  const regions = form.querySelector('#regioes');
  if (regions) {
    const add = form.querySelector('#adicionar-regiao');
    function refresh() {
      [...regions.children].forEach((card, i) => {
        card.querySelector('legend').textContent = 'Região ' + (i + 1);
        card.querySelector('button').setAttribute('aria-label', 'Remover região ' + (i + 1));
      });
      add.disabled = regions.childElementCount >= Number(add.dataset.limit);
    }
    refresh();
    add.onclick = () => {
      regions.append(form.querySelector('#nova-regiao').content.cloneNode(true));
      refresh();
      regions.lastElementChild.querySelector('input').focus();
      changed();
    };
    regions.onclick = event => {
      const card = event.target.closest('button')?.closest('fieldset');
      if (!card) return;
      if ([...card.elements].some(field => field.value) && !confirm('Remover esta região e seu conteúdo do rascunho?')) return;
      card.remove();
      refresh();
      add.focus();
      changed();
    };
  }
  window.addEventListener('beforeunload', event => {
    if (dirty) { event.preventDefault(); event.returnValue = true; }
  });
  form.addEventListener('input', event => {
    if (event.target !== picker) changed();
  });
  form.elements.data.addEventListener('change', () => {
    form.elements.idade.value = '';
    form.elements.idade.placeholder = 'Confira a idade na nova data';
  });
  function draw() {
    gallery.replaceChildren();
    images.forEach((item, i) => {
      const card = document.createElement('article');
      const image = document.createElement('img');
      image.alt = 'Imagem ' + (i + 1);
      image.src = item.url || location.pathname + '/imagem/' + item.ordem + '?revisao=' + form.elements.revisao.value;
      const link = document.createElement('a');
      link.href = image.src;
      link.target = '_blank';
      link.rel = 'noopener';
      link.append(image);
      const controls = document.createElement('div');
      controls.className = 'pet-actions';
      controls.append('Imagem ' + (i + 1));
      for (const [label, offset] of [['Subir', -1], ['Descer', 1], ['Remover', 0]]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button-secondary';
        button.textContent = label;
        button.setAttribute('aria-label', label + ' imagem ' + (i + 1));
        button.disabled = !images[i + offset];
        button.onclick = () => {
          images.splice(i, 1);
          if (offset) images.splice(i + offset, 0, item);
          else if (item.url) URL.revokeObjectURL(item.url);
          changed();
          draw();
          (gallery.children[i + offset]?.querySelector('a') || picker).focus();
        };
        controls.append(button);
      }
      card.append(link, controls);
      gallery.append(card);
    });
  }
  draw();
  picker.onchange = () => {
    const files = [...picker.files];
    picker.value = '';
    if (!files.length) return;
    if (files.some(file => !['image/png', 'image/jpeg'].includes(file.type) || !file.size || file.size > 4194304) ||
        images.length + files.length > limit || [...images, ...files].reduce((n, file) => n + file.size, 0) > 16777216) {
      return warn('Seleção recusada. Confira o formato, a quantidade e o tamanho das imagens.');
    }
    for (const file of files) images.push({ file, size: file.size, url: URL.createObjectURL(file) });
    changed();
    draw();
  };
  form.querySelector('[type=submit]').disabled = false;
  form.onsubmit = async event => {
    event.preventDefault();
    const body = new FormData(form);
    for (const image of images) {
      body.append('ordem', image.file ? 'nova' : image.ordem);
      if (image.file) body.append('imagens', image.file);
    }
    form.inert = true;
    try {
      const response = await fetch(location.pathname, { method: 'POST', body });
      if (response.status === 204) {
        dirty = false;
        location.replace(location.pathname);
        return;
      }
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      warn(page.querySelector('[role=alert]')?.textContent || 'Não foi possível salvar o rascunho.');
      if (response.status === 409) document.querySelector('#recarregar').hidden = false;
    } catch {
      warn('Falha de comunicação. Confira a conexão e tente novamente.');
    } finally {
      form.inert = false;
    }
  };
}

function reportInputs(exam, values) {
  const ultrasound = exam.tipo === 'Ultrassom';
  const fields = ultrasound ? ultrasoundFields : radiographyFields;
  function input(key) {
    const [label, max] = fields[key];
    const value = esc(values[key] ?? '');
    return max >= 1000
      ? `<label class="full-width">${label}<textarea name="${key}" maxlength="${max}">${value.startsWith('\n') ? '\n' : ''}${value}</textarea></label>`
      : `<label>${label}<input type="${key === 'data' || key === 'data_laudo' ? 'date' : 'text'}" name="${key}" maxlength="${max}" value="${value}"></label>`;
  }
  if (!ultrasound) {
    const regionCard = (item, index) => `<fieldset class="exam-form">
      <legend>Região ${index + 1}</legend>
      ${Object.entries(regionFields).map(([key, [label, max]]) => key === 'descricao'
        ? `<label class="full-width">${label}<textarea name="${key}" maxlength="${max}">
${esc(item[key] ?? '')}</textarea></label>`
        : `<label>${label}<input name="${key}" maxlength="${max}" value="${esc(item[key] ?? '')}"></label>`).join('')}
      <button type="button" class="button-secondary">Remover região</button>
    </fieldset>`;
    const regions = values.regioes?.length ? values.regioes : [{}];
    const legacy = ['achados', 'conclusao'].filter(key => values[key]);
    return `${['nome','tutor','especie','raca','sexo','idade','veterinario','data','indicacao'].map(input).join('')}
      ${legacy.length ? `<h3 class="full-width report-heading">Texto do rascunho anterior</h3>${legacy.map(input).join('')}` : ''}
      <h3 class="full-width report-heading">Regiões e projeções</h3>
      <input type="hidden" name="editar_regioes" value="1">
      <div class="full-width" id="regioes">${regions.map(regionCard).join('')}</div>
      <template id="nova-regiao">${regionCard({}, 0)}</template>
      <button type="button" class="full-width button-secondary" id="adicionar-regiao" data-limit="${regionLimit}">Adicionar região</button>
      ${input('impressao')}${input('cidade')}${input('data_laudo')}`;
  }
  const legacy = ['achados', 'conclusao'].filter(key => values[key]);
  return `${['nome','tutor','especie','raca','sexo','veterinario','data','idade','clinica','indicacao'].map(input).join('')}
    <fieldset class="full-width"><legend>Condições do paciente</legend>
      <div class="conditions">${patientConditions.map(label =>
        `<label><input type="checkbox" name="condicoes" value="${label}"${values.condicoes?.includes(label) ? ' checked' : ''}>${label}</label>`).join('')}</div>
    </fieldset>
    ${legacy.length ? `<h3 class="full-width report-heading">Texto do rascunho anterior</h3>${legacy.map(input).join('')}` : ''}
    <h3 class="full-width report-heading">Relatório ultrassonográfico abdominal</h3>
    ${Object.keys(abdominalFields).map(input).join('')}
    ${input('impressao')}`;
}

function reportPage(exam, images) {
  const values = exam.dados ? JSON.parse(exam.dados) : reportDefaults(exam);
  if (!exam.dados && exam.tipo === 'Ultrassom' && clinicIds.has(exam.solicitante)) {
    values.clinica = accounts.get(exam.solicitante);
  }
  const path = '/exames/' + exam.id;
  const rev = exam.revisao;
  return page('Montar laudo', `<section class="pet-form">
    <div class="chart-heading"><h2>${models.get(exam.tipo)}</h2><strong id="estado">${rev ? 'Revisão ' + rev + ' salva' : 'Novo rascunho'}</strong></div>
    <p><a href="${path}">Prontuário Nº ${exam.id}</a> · ${exam.tipo === 'Ultrassom' ? 'Relatório abdominal · A4' : 'Laudo radiográfico · A4'}</p>
    <p id="pdf">${rev ? `<a class="button" href="${path}/montador/previa?revisao=${rev}" target="_blank" rel="noopener">Pré-visualizar PDF</a>
      <a class="button button-secondary" href="${path}/montador/baixar?revisao=${rev}">Baixar PDF</a>` : 'Salve o rascunho para gerar a prévia e baixar o PDF.'}</p>
    <h3>Identificação do exame</h3>
    <p class="muted">Confira os dados. As alterações valem somente para o laudo. Deixe em branco o que desconhecer.</p>
    <noscript>Ative o JavaScript para editar e salvar as imagens do laudo.</noscript>
    <form class="exam-form" id="rascunho" method="post" enctype="multipart/form-data">
      <input type="hidden" name="revisao" value="${rev}">
      ${reportInputs(exam, values)}
      <div class="full-width">
        <h3>Imagens do laudo</h3>
        <p class="muted">Até ${maxImages(exam)} imagens JPEG ou PNG de 8 bits sem entrelaçamento. Máximo de 8 megapixels e 4 MB por imagem, 16 MB no total. Selecione uma miniatura para ampliar.</p>
        <label>Adicionar imagens<input id="incluir" type="file" multiple accept="image/jpeg,image/png"></label>
        <div id="galeria"></div>
        <p role="status" id="aviso">${rev ? 'Rascunho salvo em ' + formatDate(exam.salvo_em) + '.' : 'Nenhuma revisão salva.'}</p>
        <p hidden id="recarregar"><a href="${path}/montador">Recarregar versão salva e descartar alterações locais</a></p>
        <div class="pet-actions"><button type="submit" disabled>Salvar rascunho</button><a class="button button-secondary" href="${path}">Voltar ao prontuário</a></div>
      </div>
    </form>
    <p class="muted">Salvar ou baixar não publica o laudo. Para publicar, <a href="${path}/laudo">anexe o PDF conferido</a> no fluxo de publicação.</p>
    </section><script>(${reportEditor.toString()})(${JSON.stringify(images)}, ${maxImages(exam)})</script>`, 'admin');
}

function chart(exam, user) {
  const previous = animalHistory(exam.animal).filter(item => item.id < exam.id && allowed(user, item));
  return `<section><div class="chart-heading"><h2>${esc(exam.tipo)}</h2>${examStatus(exam)}</div>
    <div class="chart-meta">
      <p>Tutor · ${esc(exam.tutor)}</p>
      <p>Conta solicitante · ${esc(accounts.get(exam.solicitante) ?? 'Tutor direto')}</p>
      <p>Veterinário solicitante · <strong>${esc(exam.veterinario_solicitante || 'Não cadastrado')}</strong></p>
      <p>Pedido em ${formatDate(exam.criado)}</p>
    </div>
    <h3>Motivo do exame</h3><p>${esc(exam.motivo)}</p>
    ${user === 'admin' && !exam.publicado ? `<a class="button button-secondary" href="/exames/${exam.id}/montador">Montar laudo</a>` : ''}
    <a class="button" href="/exames/${exam.id}/laudo">${exam.publicado ? 'Abrir laudo' : 'Anexar e publicar laudo'}</a>
    ${user === 'admin' ? `<p><a href="/animais/${exam.animal}">Ver histórico completo do animal</a></p>` : ''}</section>
    ${user === 'admin' ? `<section><h2>Editar veterinário solicitante</h2>
    <form id="veterinario-solicitante" method="post" action="/exames/${exam.id}/veterinario-solicitante">
    <label>Nome do veterinário solicitante (opcional)<input name="veterinario_solicitante" maxlength="100" value="${esc(exam.veterinario_solicitante ?? '')}"></label>
    <p>Deixe vazio para limpar o nome cadastrado.</p>
    <button>Salvar veterinário solicitante</button></form></section>` : ''}
    ${user === 'admin' ? financialSection(exam) : ''}
    <h2>Exames anteriores</h2>
    ${previous.map(item => examCard(item)).join('') || '<p>Nenhum exame anterior disponível.</p>'}`;
}

function tutorList(params, form = new URLSearchParams(), message = '') {
  const { query, condition, args } = registrySearch(params);
  const tutors = all(`SELECT t.id, t.nome, t.telefone FROM tutores t WHERE ${condition} ORDER BY t.nome, t.id`, ...args);
  const results = tutors.map(tutor => `<article class="tutor-row"><a href="/tutores/${tutor.id}">${esc(tutor.nome)}</a> · ${esc(tutor.telefone)}</article>`).join('')
    || '<article class="empty">Nenhum tutor encontrado.</article>';
  return `${searchForm(query)}${query ? results : ''}
    <section id="novo-tutor"><h2>Novo tutor</h2>${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ''}<form method="post" action="/tutores">
    <label>Nome<input name="nome" maxlength="100" value="${esc(input(form, 'nome', 100))}" required></label>
    <label>Telefone fictício<input name="telefone" type="tel" maxlength="30" value="${esc(input(form, 'telefone', 30))}" required></label>
    <button>Cadastrar tutor</button></form></section>
    ${query ? '' : results}`;
}

function tutorEditPage(res, user, id, values, status = 200, message = '') {
  const path = '/tutores/' + id;
  const value = key => typeof values.get(key) === 'string' ? esc(values.get(key)) : '';
  const body = `<section class="pet-form">
    <p>Cadastro #${id}</p>
    ${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ''}
    ${status === 409 ? `<p><a href="${path}/editar">Recarregar cadastro atualizado</a></p>` : ''}
    <form method="post" action="${path}/editar">
      <input type="hidden" name="revisao" value="${value('revisao')}">
      <label>Nome<input name="nome" maxlength="100" required value="${value('nome')}"></label>
      <label>Telefone<input type="tel" name="telefone" maxlength="30" required value="${value('telefone')}"></label>
      <div class="pet-actions"><button>Salvar alterações</button>
        <a class="button button-secondary" href="${path}">Cancelar</a></div>
    </form></section>`;
  return send(res, status, page('Editar cadastro do tutor', body, user, { active: 'tutors' }));
}

async function editTutor(req, res, id, user) {
  const form = await formData(req);
  const stale = () => error('Este cadastro mudou. Recarregue os dados antes de salvar novamente.', 409);
  try {
    if ([...form.keys()].some(key => !['nome', 'telefone', 'revisao'].includes(key))) {
      throw error('Envie somente os dados do formulário de edição.');
    }
    const name = field(form, 'nome', 100, 'Nome do tutor');
    const phone = field(form, 'telefone', 30, 'Telefone');
    if (!name || !phone) throw error('Informe o nome e o telefone do tutor.');
    if (/[\u0000-\u001f\u007f]/.test(name + phone)) throw error('Use uma única linha para cada campo.');
    const revision = form.get('revisao');
    if (form.getAll('revisao').length !== 1 || !/^(0|[1-9]\d*)$/.test(revision) ||
        !Number.isSafeInteger(Number(revision))) throw stale();

    db.exec('BEGIN IMMEDIATE');
    const tutor = findTutor(id);
    if (tutor.cadastro_revisao !== Number(revision)) throw stale();
    const changed = tutor.nome !== name || tutor.telefone !== phone;
    if (changed) {
      if (get('SELECT 1 FROM tutores WHERE nome = ? AND telefone = ? AND id <> ?', name, phone, id)) {
        throw error('Outro tutor já tem esse nome e telefone. Confira os dados antes de salvar.', 409);
      }
      if (!Number.isSafeInteger(tutor.cadastro_revisao + 1)) throw error('Limite de revisões atingido.', 409);
      const updated = run(`UPDATE tutores SET nome = ?, telefone = ?, cadastro_revisao = cadastro_revisao + 1
        WHERE id = ? AND cadastro_revisao = ?`, name, phone, id, tutor.cadastro_revisao);
      if (updated.changes !== 1) throw stale();
      run('UPDATE animais SET tutor = ?, telefone = ? WHERE tutor_id = ?', name, phone, id);
      if (get('SELECT 1 FROM animais WHERE tutor_id = ? AND (tutor IS NOT ? OR telefone IS NOT ?)', id, name, phone)) {
        throw error('Não foi possível atualizar os pets vinculados. Nenhuma alteração foi salva.', 500);
      }
    }
    db.exec('COMMIT');
    return redirect(res, '/tutores/' + id + (changed ? '?edicao=salva' : '?edicao=igual'));
  } catch (failure) {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (failure.status === 404) throw failure;
    return tutorEditPage(res, user, id, form, failure.status || 500,
      failure.status ? failure.message : 'Não foi possível salvar o cadastro. Tente novamente.');
  }
}

function tutorDetail(tutor) {
  const animals = all(`SELECT a.*, ${situationSQL} AS situacao FROM animais a WHERE tutor_id = ? ORDER BY nome, id`, tutor.id);
  return `<p><a href="/tutores">Voltar aos tutores</a></p>
    <p>Telefone · ${esc(tutor.telefone)}</p>
    <div class="pet-actions"><a class="button button-secondary" href="/tutores/${tutor.id}/editar">Editar cadastro</a>
    <a class="button" href="/animais/novo?tutor=${tutor.id}">Adicionar pet</a>
    <a class="button button-secondary" href="/novo?tutor=${tutor.id}">Registrar exame</a></div>
    <h2 class="section-heading">Animais do tutor</h2>${animals.map(animal => `<section>
    <div class="pet-card"><h3><a href="/animais/${animal.id}">${petLabel(animal)}</a></h3>
    ${situationBadge(animal.situacao)}
    ${animal.situacao === 'ativo' ? `<a class="button button-secondary" href="/novo?animal=${animal.id}&amp;tutor=${tutor.id}">Registrar exame</a>` : ''}</div>
    ${animalHistory(animal.id).map(examCard).join('') || '<p>Nenhum exame registrado.</p>'}</section>`).join('') || '<p>Nenhum animal cadastrado.</p>'}`;
}

function examDetail(exam, user) {
  const assets = all('SELECT id, tipo FROM arquivos WHERE exame = ? ORDER BY id', exam.id);
  const pdf = assets.find(file => file.tipo === 'application/pdf');
  const images = assets.filter(file => file.tipo !== 'application/pdf');
  return `<section><p><strong>Tutor</strong> · ${esc(exam.tutor)}</p>
    <p><strong>Conta solicitante</strong> · ${esc(accounts.get(exam.solicitante) ?? 'Tutor direto')}</p>
    <p><strong>Veterinário solicitante</strong> · ${esc(exam.veterinario_solicitante || 'Não cadastrado')}</p>
    <p><strong>Motivo</strong> · ${esc(exam.motivo)}</p>
    ${user === 'admin' ? `<a href="/animais/${exam.animal}">Histórico do animal</a>` : ''}</section>
    ${pdf ? `<section><h2>Laudo publicado</h2><a class="button" href="/arquivos/${pdf.id}">Abrir PDF</a>
      ${images.length ? `<div class="images">${images.map((img, i) =>
        `<a href="/arquivos/${img.id}"><img loading="lazy" src="/arquivos/${img.id}" alt="Ampliar imagem ${i + 1}"></a>`).join('')}</div>` : ''}</section>` : ''}
    ${user === 'admin' && exam.publicado && pdf ? `<section><h2>Substituir PDF</h2>
    <form method="post" enctype="multipart/form-data" action="/exames/${exam.id}/substituir-pdf">
    <label>PDF corrigido<input type="file" name="pdf" accept="application/pdf,.pdf" required></label>
    <p>As imagens anexadas serão mantidas. O PDF atual será substituído após a validação do envio, sem guardar versões anteriores.</p>
    <p class="muted">Use arquivos fictícios. Limite de 25 MB por envio.</p><button>Substituir PDF</button></form></section>` : ''}
    ${user === 'admin' && !exam.publicado ? `<section><h2>Publicar laudo</h2>
    <form method="post" enctype="multipart/form-data" action="/exames/${exam.id}/publicar">
    <label>Laudo em PDF<input type="file" name="pdf" accept="application/pdf,.pdf" required></label>
    <label>Imagens separadas<input type="file" name="imagens" accept="image/jpeg,image/png,image/webp" multiple></label>
    <p class="muted">Use arquivos fictícios. Limite de 25 MB por envio.</p><button>Publicar</button></form></section>` : ''}`;
}

async function validatedPdfBytes(form) {
  const file = form.get('pdf');
  if (form.getAll('pdf').length !== 1 || !(file instanceof File) ||
      file.type !== 'application/pdf' || !file.size) {
    throw error('Anexe um único PDF com conteúdo.');
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  // Check both ends; the MIME type alone also accepts renamed or truncated files.
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.subarray(0, 16).toString('latin1')) ||
      !/%%EOF[\t\n\f\r ]*$/.test(bytes.subarray(-1024).toString('latin1'))) {
    throw error('O arquivo não contém um PDF completo.');
  }
  return bytes;
}

async function replacePdf(req, res, exam) {
  const pdf = get('SELECT id FROM arquivos WHERE exame = ? AND tipo = ? ORDER BY id LIMIT 1', exam.id, 'application/pdf');
  if (!exam.publicado || !pdf) throw error('Este exame ainda não tem um PDF publicado para substituir.', 409);
  const form = await formData(req);
  const bytes = await validatedPdfBytes(form);
  db.exec('BEGIN');
  try {
    if (!run('UPDATE arquivos SET bytes = ? WHERE id = ? AND exame = ? AND tipo = ?',
      bytes, pdf.id, exam.id, 'application/pdf').changes) {
      throw error('O PDF publicado não foi encontrado para substituição.', 409);
    }
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + exam.id + '/laudo?pdf=substituido');
}

async function publish(req, res, id) {
  const form = await formData(req);
  const pdf = await validatedPdfBytes(form);
  const images = form.getAll('imagens').filter(item => item.size !== 0);
  if (images.some(item => !(item instanceof File) || !imageTypes.has(item.type))) {
    throw error('Use imagens JPG, PNG ou WebP.');
  }
  const assets = [{ type: 'application/pdf', bytes: pdf }];
  for (const file of images) assets.push({ type: file.type, bytes: Buffer.from(await file.arrayBuffer()) });
  db.exec('BEGIN');
  try {
    if (!run('UPDATE exames SET publicado = 1 WHERE id = ? AND publicado = 0', id).changes) {
      throw error('Este laudo já foi publicado.', 409);
    }
    for (const asset of assets) run('INSERT INTO arquivos (exame, tipo, bytes) VALUES (?, ?, ?)', id, asset.type, asset.bytes);
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + id + '/laudo');
}

const financialColumns = [
  ['data_exame', 'TEXT'],
  ['valor_centavos', "INTEGER CHECK (valor_centavos IS NULL OR (typeof(valor_centavos) = 'integer' AND valor_centavos BETWEEN 0 AND 99999999999))"],
  ['financeiro_situacao', "TEXT NOT NULL DEFAULT 'a_conferir' CHECK (financeiro_situacao IN ('a_conferir', 'em_aberto', 'recebido'))"],
  ['baixado_em', 'TEXT'],
  ['baixa_id', 'TEXT'],
  ['financeiro_revisao', "INTEGER NOT NULL DEFAULT 0 CHECK (typeof(financeiro_revisao) = 'integer' AND financeiro_revisao >= 0)"]
];

class MigrationError extends Error {}

const revisionColumn = `cadastro_revisao INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(cadastro_revisao) = 'integer' AND cadastro_revisao >= 0)`;
const identitySchema = `CREATE TABLE exame_identificacao (
  exame_id INTEGER PRIMARY KEY REFERENCES exames(id),
  tutor_id INTEGER NOT NULL REFERENCES tutores(id),
  animal_nome TEXT NOT NULL CHECK (length(trim(animal_nome)) > 0),
  tutor_nome TEXT NOT NULL CHECK (length(trim(tutor_nome)) > 0),
  capturado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  origem TEXT NOT NULL CHECK (origem IN ('pedido', 'legado'))
)`;

// The first column must cover the lookup even if a wider index already exists.
function ensureLookup(table, column) {
  const covered = get(`SELECT 1 FROM pragma_index_list(?) AS idx
    JOIN pragma_index_info(idx.name) AS col
    WHERE idx.partial = 0 AND col.seqno = 0 AND col.name = ?`, table, column);
  if (!covered) db.exec(`CREATE INDEX idx_${table}_${column} ON ${table}(${column})`);
}

// Compare the declarations produced by this application, preserving literals and
// token boundaries. SQLite may retain comments and spacing from earlier releases.
function sqlTokens(sql) {
  return (sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|\w+|>=|<=|\S/g) ?? [])
    .filter(token => !token.startsWith('--') && !token.startsWith('/*'))
    .map(token => token.startsWith("'") ? token : token.toLowerCase())
    .join(' ');
}

const petColumns = 'id INTEGER PRIMARY KEY, nome TEXT NOT NULL, tutor TEXT NOT NULL, telefone TEXT NOT NULL';
const ownerColumn = 'tutor_id INTEGER REFERENCES tutores(id)';
const tutorColumns = 'id INTEGER PRIMARY KEY, nome TEXT NOT NULL, telefone TEXT NOT NULL';
const examColumns = `id INTEGER PRIMARY KEY, animal INTEGER NOT NULL REFERENCES animais(id),
  tipo TEXT NOT NULL, motivo TEXT NOT NULL, solicitante TEXT NOT NULL,
  criado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, publicado INTEGER NOT NULL DEFAULT 0`;
const vetColumn = `veterinario_solicitante TEXT
  CHECK (veterinario_solicitante IS NULL OR length(veterinario_solicitante) <= 100)`;
const fileColumns = `id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id),
  tipo TEXT NOT NULL, bytes BLOB NOT NULL`;
const correctionColumns = `id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id),
  baixa_id TEXT NOT NULL UNIQUE, motivo TEXT NOT NULL,
  corrigido_em TEXT NOT NULL, responsavel TEXT NOT NULL, baixado_em_anterior TEXT NOT NULL,
  data_exame TEXT NOT NULL, valor_centavos INTEGER NOT NULL, solicitante TEXT NOT NULL, revisao_anterior INTEGER NOT NULL`;

const reservedAccounts = new Set(['admin', 'ekovet', 'outra-clinica', 'vet-autonomo']);
const validLogin = login => /^[a-z0-9][a-z0-9._-]{2,39}$/.test(login) &&
  !reservedAccounts.has(login) && !login.startsWith('cli_');
const clinicSchema = `CREATE TABLE clinicas (
  id TEXT PRIMARY KEY NOT NULL,
  nome TEXT NOT NULL CHECK (length(nome) BETWEEN 1 AND 100),
  login TEXT NOT NULL COLLATE NOCASE UNIQUE,
  senha_hash TEXT NOT NULL,
  ambiente TEXT NOT NULL CHECK (ambiente IN ('demo','piloto')),
  criado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`;

function registerClinic(id, name, login) {
  clinicLogins.set(id, login);
  accounts.set(id, name);
  clinicIds.add(id);
}

function loadClinics() {
  for (const row of all('SELECT id, nome, login, senha_hash, ambiente FROM clinicas')) {
    if (row.ambiente !== mode || !/^cli_[a-f0-9]{24}$/.test(row.id) || !validLogin(row.login) ||
        !row.nome.trim() || /[\u0000-\u001f\u007f]/.test(row.nome)) {
      throw new MigrationError('Estrutura ou ambiente incompatível no cadastro de clínicas.');
    }
    try { parsePasswordHash(row.senha_hash); }
    catch { throw new MigrationError('Estrutura de credencial inválida em clínicas.'); }
    registerClinic(row.id, row.nome, row.login);
  }
}

function clinicPage(user, message = '', saved = false) {
  const clinics = all('SELECT nome, login FROM clinicas ORDER BY nome, id');
  const body = `<section class="pet-form"><h2>Nova clínica</h2>
    <p>Uma conta compartilhada por clínica. O acesso libera apenas os exames publicados para essa conta.</p>
    ${message ? `<p class="form-error" role="alert">${esc(message)}</p>` : ''}
    ${saved ? '<p role="status">Clínica cadastrada. O acesso já está disponível.</p>' : ''}
    <form class="exam-form" method="post" action="/clinicas">
      <label>Nome da clínica<input name="nome" maxlength="100" required></label>
      <label>Login<input name="login" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="40" required aria-describedby="login-info"></label>
      <span class="full-width muted" id="login-info">Login de 3 a 40 caracteres. Comece com letra ou número. Use letras sem acento, números, ponto, hífen ou sublinhado.</span>
      <label>Senha<input type="password" name="senha" minlength="12" maxlength="256" autocomplete="new-password" required aria-describedby="password-info"></label>
      <label>Confirmar senha<input type="password" name="confirmacao" minlength="12" maxlength="256" autocomplete="new-password" required></label>
      <span class="full-width muted" id="password-info">Use de 12 a 256 caracteres e uma senha exclusiva para esta clínica.</span>
      <button class="full-width">Cadastrar clínica</button>
    </form></section>
    <h2 class="section-heading">Clínicas cadastradas</h2>
    ${clinics.map(c => `<article class="tutor-row"><strong>${esc(c.nome)}</strong> · Login · ${esc(c.login)}</article>`).join('') ||
      '<article class="empty">Nenhuma clínica cadastrada pelo portal.</article>'}
    <h2 class="section-heading">Clínicas preexistentes</h2>
    ${[...builtins].filter(([id]) => clinicIds.has(id)).map(([, name]) =>
      `<article class="tutor-row">${esc(name)} · Acesso pelo seletor de contas</article>`).join('')}`;
  return page('Clínicas', body, user, { active: 'clinics' });
}

async function createClinic(req, res, user) {
  const form = await formData(req);
  try {
    if ([...form].some(([key, value]) => !['nome', 'login', 'senha', 'confirmacao'].includes(key) ||
        typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value))) throw error('Confira os campos da clínica.');
    const name = field(form, 'nome', 100, 'Nome da clínica');
    const login = field(form, 'login', 40, 'Login').toLowerCase();
    if (!name || !validLogin(login)) throw error('Informe o nome e um login válido e não reservado.');
    const password = form.get('senha');
    if (form.getAll('senha').length !== 1 || form.getAll('confirmacao').length !== 1 ||
        password.trim().length < 12 || password.length > 256 || password === 'teste-vet-2027' ||
        password !== form.get('confirmacao') || password === name || password === login) {
      throw error('Confira a senha e a confirmação. Não use a senha de demonstração.');
    }
    const id = 'cli_' + randomUUID().replaceAll('-', '').slice(0, 24);
    const encoded = await hashPassword(password);
    db.exec('BEGIN IMMEDIATE');
    if (accounts.has(id) || get('SELECT 1 FROM clinicas WHERE login = ? OR id = ?', login, id) ||
        get('SELECT 1 FROM exames WHERE solicitante = ? LIMIT 1', id) ||
        get('SELECT 1 FROM correcoes_baixa WHERE solicitante = ? LIMIT 1', id)) {
      throw error('Login ou identificador indisponível. Confira o cadastro.', 409);
    }
    const result = run('INSERT INTO clinicas (id, nome, login, senha_hash, ambiente) VALUES (?, ?, ?, ?, ?)',
      id, name, login, encoded, mode);
    if (result.changes !== 1) throw error('Não foi possível cadastrar a clínica.', 500);
    db.exec('COMMIT');
    registerClinic(id, name, login);
  } catch (failure) {
    if (db.isTransaction) db.exec('ROLLBACK');
    return send(res, failure.status || 500, clinicPage(user,
      failure.status ? failure.message : 'Não foi possível cadastrar a clínica. Tente novamente.'));
  }
  return redirect(res, '/clinicas?cadastro=salvo');
}

const situationSchema = `CREATE TABLE animal_situacao_historico (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  animal_id INTEGER NOT NULL REFERENCES animais(id),
  anterior TEXT NOT NULL, nova TEXT NOT NULL, acao TEXT NOT NULL,
  responsavel TEXT NOT NULL, registrado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  data_falecimento TEXT, observacao TEXT CHECK (length(observacao) <= 500),
  justificativa TEXT CHECK (length(trim(justificativa)) BETWEEN 1 AND 500),
  CHECK ((acao = 'arquivar' AND anterior = 'ativo' AND nova = 'arquivado')
    OR (acao = 'reativar' AND anterior = 'arquivado' AND nova = 'ativo')
    OR (acao = 'falecimento' AND anterior IN ('ativo','arquivado') AND nova = 'falecido')
    OR (acao = 'corrigir' AND anterior = 'falecido' AND nova IN ('ativo','arquivado'))),
  CHECK (acao = 'falecimento' OR (data_falecimento IS NULL AND observacao IS NULL)),
  CHECK ((acao = 'corrigir') = (justificativa IS NOT NULL))
)`;
const situationObjects = {
  idx_situacao_animal: 'CREATE INDEX idx_situacao_animal ON animal_situacao_historico(animal_id, id DESC)',
  preservar_evento_update: `CREATE TRIGGER preservar_evento_update BEFORE UPDATE ON animal_situacao_historico
    BEGIN SELECT RAISE(ABORT, 'Histórico somente para inclusão'); END`,
  preservar_evento_delete: `CREATE TRIGGER preservar_evento_delete BEFORE DELETE ON animal_situacao_historico
    BEGIN SELECT RAISE(ABORT, 'Histórico somente para inclusão'); END`
};

function migrateSituations(version) {
  if (version < 3) {
    for (const name of ['animal_situacao_historico', ...Object.keys(situationObjects)]) {
      if (get('SELECT 1 FROM sqlite_schema WHERE name = ? COLLATE NOCASE', name)) {
        throw new MigrationError('Estrutura parcial de situação cadastral.');
      }
    }
    db.exec(situationSchema);
    for (const sql of Object.values(situationObjects)) db.exec(sql);
    db.exec('PRAGMA user_version = 3');
  }
  for (const [name, sql] of Object.entries(situationObjects)) {
    const object = get('SELECT sql FROM sqlite_schema WHERE name = ?', name);
    if (!object || sqlTokens(object.sql) !== sqlTokens(sql)) {
      throw new MigrationError('Estrutura incompatível no histórico de situações.');
    }
  }
}

const detailsSchema = `CREATE TABLE animal_detalhes (
  animal_id INTEGER PRIMARY KEY REFERENCES animais(id),
  especie TEXT CHECK (length(especie) BETWEEN 1 AND 60),
  raca TEXT CHECK (length(raca) BETWEEN 1 AND 100),
  sexo TEXT CHECK (sexo IN ('Macho', 'Fêmea')),
  nascimento TEXT,
  idade INTEGER CHECK (idade IS NULL OR (typeof(idade) = 'integer' AND idade BETWEEN 0 AND 9007199254740991)),
  unidade TEXT CHECK (unidade IN ('dias', 'meses', 'anos')),
  referencia TEXT,
  CHECK ((idade IS NULL AND unidade IS NULL AND referencia IS NULL)
    OR (nascimento IS NULL AND idade IS NOT NULL AND unidade IS NOT NULL AND referencia IS NOT NULL))
)`;

const draftSchema = `CREATE TABLE laudo_rascunhos (
  exame INTEGER PRIMARY KEY REFERENCES exames(id),
  revisao INTEGER NOT NULL CHECK (typeof(revisao) = 'integer' AND revisao > 0),
  dados TEXT NOT NULL CHECK (json_valid(dados)),
  salvo_em TEXT NOT NULL
)`;
const draftImageSchemaV6 = `CREATE TABLE laudo_rascunho_imagens (
  exame INTEGER NOT NULL REFERENCES laudo_rascunhos(exame),
  ordem INTEGER NOT NULL CHECK (ordem BETWEEN 1 AND 8),
  tipo TEXT NOT NULL CHECK (tipo IN ('image/png','image/jpeg')),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 4194304),
  PRIMARY KEY (exame, ordem)
)`;

const draftImageSchema = draftImageSchemaV6.replace('BETWEEN 1 AND 8', 'BETWEEN 1 AND 16');

function upgradeDraftImages(version) {
  if (version >= 7) return;
  if (version === 6) {
    const table = get("SELECT sql FROM sqlite_schema WHERE type='table' AND name='laudo_rascunho_imagens'");
    if (!table || sqlTokens(table.sql) !== sqlTokens(draftImageSchemaV6) ||
        get("SELECT 1 FROM sqlite_schema WHERE tbl_name='laudo_rascunho_imagens' AND type IN ('trigger','index') AND sql IS NOT NULL")) {
      throw new MigrationError('Estrutura incompatível na tabela laudo_rascunho_imagens.');
    }
    db.exec('ALTER TABLE laudo_rascunho_imagens RENAME TO imagens_v6');
    db.exec(draftImageSchema);
    db.exec(`INSERT INTO laudo_rascunho_imagens(exame, ordem, tipo, bytes)
      SELECT exame, ordem, tipo, bytes FROM imagens_v6;
      DROP TABLE imagens_v6`);
  }
  db.exec('PRAGMA user_version = 7');
}

function migrateDrafts(version) {
  if (version >= 6) return;
  if (get("SELECT 1 FROM sqlite_schema WHERE lower(name) IN ('laudo_rascunhos','laudo_rascunho_imagens')")) {
    throw new MigrationError('Estrutura parcial de rascunhos.');
  }
  db.exec(draftSchema);
  db.exec(draftImageSchema);
}

function validateStructure() {
  const tables = new Map(all("SELECT name, sql FROM sqlite_schema WHERE type='table'")
    .map(({ name, sql }) => [name.toLowerCase(), sqlTokens(sql)]));
  function requireTable(name, ...definitions) {
    if (!definitions.some(sql => tables.get(name) === sqlTokens(sql))) {
      throw new MigrationError('Estrutura incompatível na tabela ' + name + '.');
    }
  }
  requireTable('animais', `CREATE TABLE animais (${petColumns}, ${ownerColumn}, ${revisionColumn})`);
  requireTable('tutores', `CREATE TABLE tutores (${tutorColumns}, ${revisionColumn}, UNIQUE(nome, telefone))`);
  requireTable('arquivos', `CREATE TABLE arquivos (${fileColumns})`);
  requireTable('correcoes_baixa', `CREATE TABLE correcoes_baixa (${correctionColumns})`);
  requireTable('exame_identificacao', identitySchema);
  requireTable('animal_detalhes', detailsSchema);
  requireTable('clinicas', clinicSchema);
  requireTable('recebimentos', receiptsSchema);
  requireTable('estornos', reversalsSchema);
  requireTable('laudo_rascunhos', draftSchema);
  requireTable('laudo_rascunho_imagens', draftImageSchema);
  requireTable('animal_situacao_historico', situationSchema);

  // Some installations already had financial columns when the requesting vet
  // was introduced. Only the early four-column layout lacked both CHECKs.
  const finance = financialColumns.map(([name, spec]) => name + ' ' + spec);
  const early = ['data_exame TEXT', 'valor_centavos INTEGER',
    "financeiro_situacao TEXT NOT NULL DEFAULT 'a_conferir'", 'baixado_em TEXT'];
  const examTable = fields => `CREATE TABLE exames (${examColumns}, ${fields.join(', ')})`;
  requireTable('exames', examTable([vetColumn, ...finance]),
    examTable([...early, vetColumn, ...finance.slice(4)]),
    examTable([...finance.slice(0, 4), vetColumn, ...finance.slice(4)]),
    examTable([...finance, vetColumn]));

  const uniqueReceipt = all('PRAGMA index_list(exames)').some(idx =>
    idx.unique && !idx.partial && all('SELECT name FROM pragma_index_info(?)', idx.name)
      .map(col => col.name).join(',') === 'baixa_id');
  if (!uniqueReceipt) throw new MigrationError('Unicidade da baixa ausente.');
}

function validateOwners() {
  // A nullable FK passes foreign_key_check. Check current owner copies separately.
  if (get(`SELECT 1 FROM animais a LEFT JOIN tutores t ON t.id = a.tutor_id
    WHERE t.id IS NULL OR t.id <= 0 OR t.nome IS NOT a.tutor OR t.telefone IS NOT a.telefone
      OR trim(a.nome) = '' OR trim(t.nome) = '' OR trim(t.telefone) = '' LIMIT 1`)) {
    throw new MigrationError('Vínculo ausente ou dados divergentes em animais.');
  }
}

function validateLinks() {
  if (get('PRAGMA foreign_key_check')) throw new MigrationError('Referências inválidas no banco.');
  for (const table of ['animais', 'tutores']) {
    if (get(`SELECT 1 FROM ${table} WHERE typeof(cadastro_revisao) <> 'integer' OR cadastro_revisao < 0 LIMIT 1`)) {
      throw new MigrationError('Revisão cadastral inválida em ' + table + '.');
    }
  }
  // Start from existing identities: gaps remain visible and are never backfilled.
  if (get(`SELECT 1 FROM exame_identificacao i JOIN exames e ON e.id = i.exame_id
    JOIN animais a ON a.id = e.animal
    WHERE i.tutor_id IS NOT a.tutor_id OR i.origem NOT IN ('pedido','legado')
       OR trim(i.animal_nome) = '' OR trim(i.tutor_nome) = '' OR trim(i.capturado_em) = '' LIMIT 1`)) {
    throw new MigrationError('Identificação histórica inconsistente.');
  }
}

const receiptsSchema = `CREATE TABLE recebimentos (
  id TEXT PRIMARY KEY NOT NULL, exame INTEGER NOT NULL REFERENCES exames(id),
  valor_centavos INTEGER NOT NULL CHECK (typeof(valor_centavos) = 'integer' AND valor_centavos >= 0),
  forma TEXT CHECK (forma IN ('pix','credito','debito')), registrado_em TEXT,
  data_exame TEXT NOT NULL, responsavel TEXT, operacao TEXT, pedido TEXT,
  CHECK ((operacao IS NULL AND pedido IS NULL AND forma IS NULL AND responsavel IS NULL) OR
    (operacao IS NOT NULL AND pedido IS NOT NULL AND responsavel IS NOT NULL AND registrado_em IS NOT NULL
      AND (forma IS NOT NULL OR valor_centavos = 0))),
  UNIQUE(operacao, exame, forma)
)`;
const reversalsSchema = `CREATE TABLE estornos (
  recebimento TEXT PRIMARY KEY NOT NULL REFERENCES recebimentos(id),
  correcao INTEGER NOT NULL UNIQUE REFERENCES correcoes_baixa(id)
)`;

function migrateReceipts(version) {
  if (version < 5) {
    if (get("SELECT 1 FROM sqlite_schema WHERE lower(name) IN ('recebimentos','estornos','idx_recebimentos_exame')")) {
      throw new MigrationError('Estrutura parcial de recebimentos.');
    }
    db.exec(receiptsSchema);
    db.exec(reversalsSchema);
    // Both active and previously reversed settlements have an original receipt ID.
    db.exec(`CREATE INDEX idx_recebimentos_exame ON recebimentos(exame);
      INSERT INTO recebimentos(id, exame, valor_centavos, registrado_em, data_exame)
        SELECT baixa_id, id, valor_centavos, baixado_em, data_exame FROM exames WHERE financeiro_situacao='recebido';
      INSERT INTO recebimentos(id, exame, valor_centavos, registrado_em, data_exame)
        SELECT baixa_id, exame, valor_centavos, baixado_em_anterior, data_exame FROM correcoes_baixa;
      INSERT INTO estornos SELECT baixa_id, id FROM correcoes_baixa;
      PRAGMA user_version = 5`);
  }
}

function validateReceipts() {
  if (get(`SELECT 1 FROM correcoes_baixa c LEFT JOIN estornos s ON s.correcao=c.id
    LEFT JOIN recebimentos r ON r.id=s.recebimento
    WHERE r.id IS NOT c.baixa_id OR r.exame IS NOT c.exame OR r.valor_centavos IS NOT c.valor_centavos
      OR r.registrado_em IS NOT c.baixado_em_anterior OR r.data_exame IS NOT c.data_exame LIMIT 1`)) {
    throw new MigrationError('Estrutura inconsistente nos estornos.');
  }
  for (const exam of all("SELECT * FROM exames WHERE financeiro_situacao <> 'a_conferir' OR EXISTS (SELECT 1 FROM recebimentos WHERE exame=exames.id)")) {
    const summary = balance(exam);
    const last = summary.active.at(-1);
    const closed = summary.state === 'recebido';
    if ((closed ? last.id : null) !== exam.baixa_id || (closed ? last.registrado_em : null) !== exam.baixado_em ||
        closed !== (exam.financeiro_situacao === 'recebido')) {
      throw new MigrationError('Estrutura inconsistente nos recebimentos.');
    }
  }
}

function migrateIdentities(version) {
  if ([1, 2, 3, 4, 5, 6, 7].includes(version)) return;
  const tables = ['tutores', 'animais'];
  const existing = get("SELECT 1 FROM sqlite_schema WHERE name = 'exame_identificacao' COLLATE NOCASE");
  const revisions = tables.map(table => all(`PRAGMA table_info(${table})`)
    .some(column => column.name === 'cadastro_revisao'));
  if (version !== 0 || existing || revisions.some(Boolean)) {
    throw new MigrationError('Versão desconhecida ou estrutura cadastral parcial.');
  }
  validateOwners();
  if (get('SELECT 1 FROM tutores GROUP BY nome, telefone HAVING count(*) > 1 LIMIT 1')) {
    throw new MigrationError('Identificação de tutor ambígua.');
  }
  if (!all("PRAGMA index_list(tutores)").some(idx => idx.unique && !idx.partial &&
      all('SELECT name FROM pragma_index_info(?) ORDER BY seqno', idx.name).map(c => c.name).join(',') === 'nome,telefone')) {
    throw new MigrationError('Restrições cadastrais incompatíveis.');
  }
  for (const table of tables) db.exec(`ALTER TABLE ${table} ADD COLUMN ${revisionColumn}`);
  db.exec(identitySchema);
  db.exec(`INSERT INTO exame_identificacao (exame_id, tutor_id, animal_nome, tutor_nome, origem)
    SELECT e.id, a.tutor_id, a.nome, a.tutor, 'legado'
    FROM exames e JOIN animais a ON a.id = e.animal`);
  if (get(`SELECT 1 FROM exames e LEFT JOIN exame_identificacao i ON i.exame_id = e.id
           WHERE i.exame_id IS NULL LIMIT 1`)) {
    throw new MigrationError('Referências inválidas na implantação cadastral.');
  }
  db.exec('PRAGMA user_version = 1');
}

function initializePreviousSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS animais (${petColumns});
    CREATE TABLE IF NOT EXISTS exames (${examColumns});
    CREATE TABLE IF NOT EXISTS arquivos (${fileColumns});
    CREATE TABLE IF NOT EXISTS tutores (${tutorColumns}, UNIQUE(nome, telefone));
  `);
  if (!all('PRAGMA table_info(animais)').some(column => column.name === 'tutor_id')) {
    if (get('SELECT 1 FROM tutores LIMIT 1') && get('SELECT 1 FROM animais LIMIT 1')) {
      throw new MigrationError('Animais sem vínculo em base com tutores existentes.');
    }
    db.exec(`
      ALTER TABLE animais ADD COLUMN ${ownerColumn};
      INSERT OR IGNORE INTO tutores (nome, telefone) SELECT tutor, telefone FROM animais;
      UPDATE animais SET tutor_id = (SELECT id FROM tutores WHERE nome = animais.tutor AND telefone = animais.telefone);
    `);
  }

  if (!all('PRAGMA table_info(exames)').some(column => column.name === 'veterinario_solicitante')) {
    db.exec('ALTER TABLE exames ADD COLUMN ' + vetColumn);
  }
  const existingExamColumns = new Set(all('PRAGMA table_info(exames)').map(column => column.name));
  for (const [name, definition] of financialColumns) {
    if (!existingExamColumns.has(name)) db.exec('ALTER TABLE exames ADD COLUMN ' + name + ' ' + definition);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS exames_baixa_id_unico ON exames(baixa_id);
    CREATE TABLE IF NOT EXISTS correcoes_baixa (${correctionColumns});
  `);
  for (const exam of all("SELECT id FROM exames WHERE financeiro_situacao = 'recebido' AND baixa_id IS NULL")) {
    run('UPDATE exames SET baixa_id = ? WHERE id = ?', randomUUID(), exam.id);
  }
}

// Keep earlier upgrades and this migration atomic, before accepting requests.
db.exec('BEGIN IMMEDIATE');
try {
  const { user_version: version } = get('PRAGMA user_version');
  if (version === 0) initializePreviousSchema();
  migrateIdentities(version);
  if (version < 2) {
    if (get("SELECT 1 FROM sqlite_schema WHERE name = 'animal_detalhes' COLLATE NOCASE")) {
      throw new MigrationError('Estrutura cadastral parcial em animal_detalhes.');
    }
    db.exec(detailsSchema);
    db.exec('PRAGMA user_version = 2');
  }
  migrateSituations(version);
  if (version < 4) {
    if (get("SELECT 1 FROM sqlite_schema WHERE name = 'clinicas' COLLATE NOCASE")) {
      throw new MigrationError('Estrutura parcial de clínicas.');
    }
    db.exec(clinicSchema);
    db.exec('PRAGMA user_version = 4');
  }
  migrateReceipts(version);
  migrateDrafts(version);
  upgradeDraftImages(version);
  validateStructure();
  loadClinics();
  if (version >= 1) validateOwners();
  validateLinks();
  validateReceipts();
  if (get(`WITH cadeia AS (
      SELECT anterior, nova, acao, lag(nova, 1, 'ativo') OVER eventos AS vigente,
        lag(anterior) OVER eventos AS restaurar
      FROM animal_situacao_historico WINDOW eventos AS (PARTITION BY animal_id ORDER BY id)
    ) SELECT 1 FROM cadeia WHERE anterior <> vigente OR (acao = 'corrigir' AND nova IS NOT restaurar) LIMIT 1`)) {
    throw new MigrationError('Estrutura inconsistente no histórico de situações.');
  }
  ensureLookup('animais', 'tutor_id');
  ensureLookup('exames', 'animal');
  db.exec('COMMIT');
} catch (failure) {
  if (db.isTransaction) db.exec('ROLLBACK');
  db.close();
  if (failure instanceof MigrationError) throw failure;
  throw new MigrationError('Falha na migração SQLite. Verifique a estrutura e as restrições (' + (failure.errcode ?? 'erro') + ').');
}

// Only the local demo may display the private artwork. Keep a single snapshot
// so the login and its image request agree even if the file becomes unavailable.
function localLogo() {
  try {
    const path = fileURLToPath(new URL('./.local/branding/animagem.jpeg', import.meta.url));
    if (realpathSync(path) !== path) return null;
    const bytes = readFileSync(path);
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
        bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return bytes;
  } catch {
    // Branding is optional in a clean checkout.
  }
  return null;
}

function loginPage(message = '', typed = false) {
  return page('Entrar', `<header><small>${pilot ? 'Piloto' : 'Ambiente de teste'}</small>
    <h1>Portal de Exames</h1><p>Use somente dados fictícios.</p></header>
    ${message ? `<p role="alert">${esc(message)}</p>` : ''}
    <form method="post" action="${typed ? '/entrar/clinica' : '/entrar'}">
    ${typed ? '<label>Login da clínica<input name="login" autocomplete="username" autocapitalize="none" maxlength="40" required></label>'
      : `<label>Conta<select name="conta">
      ${[...builtins].map(([id, label]) => `<option value="${id}">${esc(label)}</option>`).join('')}
      </select></label>`}
    <label>Senha<input type="password" name="senha" autocomplete="current-password" required></label>
    <button>Entrar <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15m-6-6 6 6-6 6"/></svg></button></form>
    <p>${typed ? '<a href="/">Voltar ao seletor de contas</a>' : '<a href="/entrar/clinica">Entrar com login de clínica</a>'}</p>`, null, { access: true });
}

const host = pilot ? '0.0.0.0' : process.env.VET_TEST_HOST || '127.0.0.1';
const port = Number(pilot ? process.env.PORT || 10000 : process.env.VET_TEST_PORT || 4177);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Porta inválida.');
const reportLogo = localLogo();
const logo = !pilot && host === '127.0.0.1' ? reportLogo : null;
createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  if (pilot) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const token = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const session = sessions.get(token);
  if (session && session.expiresAt <= performance.now()) sessions.delete(token);
  const user = sessions.get(token)?.account;
  try {
    const url = new URL(req.url, 'http://local');
    const path = url.pathname;
    if (req.method === 'GET' && path === '/marca/animagem.jpeg') {
      return logo ? send(res, 200, logo, 'image/jpeg') : send(res, 404, '');
    }
    if (req.method === 'POST' && (pilot
      ? req.headers.origin !== publicOrigin
      : req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
      throw error('Origem inválida.', 403);
    }
    const typed = path === '/entrar/clinica';
    if (typed && req.method === 'GET') return send(res, 200, loginPage('', true));
    if ((path === '/entrar' || typed) && req.method === 'POST') {
      const form = await formData(req);
      const key = typed ? 'login' : 'conta';
      const account = !url.search && form.getAll(key).length === 1 && form.getAll('senha').length === 1 &&
        [...form.keys()].length === 2 && await authenticate(form.get(key), form.get('senha'), typed);
      if (!account) throw error('Conta ou senha inválida.', 401);
      sessions.delete(token);
      const sessionToken = randomUUID();
      for (const [key, value] of sessions) if (value.expiresAt <= performance.now()) sessions.delete(key);
      sessions.set(sessionToken, { account, expiresAt: pilot ? performance.now() + sessionLifetime : Infinity });
      return redirect(res, '/', cookieName + '=' + sessionToken + (pilot ? '; Max-Age=28800' : '') + cookieFlags);
    }
    if (!user) {
      if (path !== '/' || req.method !== 'GET') throw error('Entre para acessar esta página.', 401);
      return send(res, 200, loginPage());
    }
    if (path === '/clinicas' && user === 'admin') {
      if (req.method === 'GET') return send(res, 200, clinicPage(user, '', url.searchParams.get('cadastro') === 'salvo'));
      if (req.method === 'POST') {
        if (url.search) throw error('Envie apenas o formulário.');
        return await createClinic(req, res, user);
      }
    }
    if (path === '/sair' && req.method === 'POST') {
      sessions.delete(token);
      return redirect(res, '/', cookieName + '=; Max-Age=0' + cookieFlags);
    }
    if (path === '/' && req.method === 'GET') {
      return send(res, 200, page('Exames', examDashboard(user, url.searchParams), user, {
        active: 'exams',
        action: user === 'admin' ? '<a class="button" href="/novo">Novo exame</a>' : ''
      }));
    }
    if (path === '/financeiro' || path === '/financeiro/baixar' || path === '/financeiro/pdf') {
      if (user !== 'admin') throw error('Página não encontrada.', 404);
      if (path === '/financeiro' && req.method === 'GET') return send(res, 200, page('Financeiro', financePage(url.searchParams), user, { active: 'finance' }));
      if (path === '/financeiro/pdf' && req.method === 'GET') {
        const report = monthlyFinance(url.searchParams);
        const bytes = await financePdf(report);
        res.setHeader('Content-Disposition', 'attachment; filename="fechamento-' + report.clinic + '-' + (report.from ? report.from + '-' + report.until : report.month) + '.pdf"');
        return send(res, 200, bytes, 'application/pdf');
      }
      if (path === '/financeiro/baixar' && req.method === 'POST') return await settleSelected(req, res, user);
      throw error('Página não encontrada.', 404);
    }
    if (path === '/novo' && req.method === 'GET' && user === 'admin') {
      const params = url.searchParams;
      if (params.has('tutor_id') || params.has('animal_id')) throw error('Use os parâmetros tutor e animal no endereço.');
      return send(res, 200, page('Novo exame', newExam(optionalId(params, 'animal'), optionalId(params, 'tutor')), user));
    }
    if (path === '/exames' && req.method === 'POST' && user === 'admin') {
      if (url.search) throw error('Envie os dados do exame somente pelo formulário.');
      return await createExam(req, res, user);
    }
    const draft = path.match(/^\/exames\/(\d+)\/montador(?:\/(previa|baixar|imagem\/([1-9]|1[0-6])))?$/);
    if (draft) return await reportRoute(req, res, draft, url.searchParams, token);
    const examPath = path.match(/^\/exames\/(\d+)(\/publicar|\/laudo|\/substituir-pdf|\/conferir-financeiro|\/desfazer-baixa|\/receber|\/veterinario-solicitante)?$/);
    if (examPath) {
      const exam = get(examQuery + ' WHERE e.id = ?', examPath[1]);
      if (!allowed(user, exam)) throw error('Exame não encontrado.', 404);
      if (examPath[2] === '/veterinario-solicitante' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await saveRequestingVet(req, res, exam.id);
      }
      if (examPath[2] === '/receber' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await receivePayment(req, res, exam.id, user);
      }
      if (examPath[2] === '/desfazer-baixa' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await undoSettlement(req, res, exam.id, user);
      }
      if (examPath[2] === '/conferir-financeiro' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await confirmFinancial(req, res, exam.id, user);
      }
      if (examPath[2] === '/substituir-pdf' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await replacePdf(req, res, exam);
      }
      if (examPath[2] === '/publicar' && req.method === 'POST' && user === 'admin') return await publish(req, res, exam.id);
      if (!examPath[2] && req.method === 'GET') return send(res, 200, page('Prontuário de ' + exam.nome, chart(exam, user), user));
      if (examPath[2] === '/laudo' && req.method === 'GET') {
        const notice = user === 'admin' && url.searchParams.get('pdf') === 'substituido'
          ? '<p role="status">PDF substituído. As imagens anexadas foram mantidas.</p>' : '';
        return send(res, 200, page('Laudo · ' + exam.nome, `<p><a href="/exames/${exam.id}">Voltar ao prontuário</a></p>` + notice + examDetail(exam, user), user));
      }
    }
    const tutorPath = path.match(/^\/tutores\/(\d+)$/);
    if (user === 'admin' && path === '/tutores' && req.method === 'POST') {
      const form = await formData(req);
      let name, phone;
      try {
        name = field(form, 'nome', 100, 'Nome do tutor');
        phone = field(form, 'telefone', 30, 'Telefone');
        if (!name || !phone) throw error('Informe nome e telefone.');
      } catch (failure) {
        if (failure.status !== 400) throw failure;
        return send(res, 400, page('Tutores', tutorList(url.searchParams, form, failure.message), user, { active: 'tutors' }));
      }
      run('INSERT OR IGNORE INTO tutores (nome, telefone) VALUES (?, ?)', name, phone);
      return redirect(res, '/tutores/' + get('SELECT id FROM tutores WHERE nome = ? AND telefone = ?', name, phone).id);
    }
    if (user === 'admin' && path === '/tutores' && req.method === 'GET') {
      return send(res, 200, page('Tutores', tutorList(url.searchParams), user, { active: 'tutors' }));
    }
    const editPath = path.match(/^\/tutores\/(\d+)\/editar$/);
    if (user === 'admin' && editPath) {
      const id = idValue(editPath[1]);
      if (req.method === 'POST') {
        if (url.search) throw error('Envie os dados somente pelo formulário.');
        return await editTutor(req, res, id, user);
      }
      if (req.method === 'GET') {
        const tutor = findTutor(id);
        return tutorEditPage(res, user, id, new URLSearchParams({
          nome: tutor.nome, telefone: tutor.telefone, revisao: String(tutor.cadastro_revisao)
        }));
      }
    }
    if (user === 'admin' && tutorPath && req.method === 'GET') {
      const tutor = findTutor(idValue(tutorPath[1]));
      const result = url.searchParams.get('edicao');
      const notice = result === 'salva' ? '<p role="status">Cadastro atualizado com sucesso.</p>'
        : result === 'igual' ? '<p role="status">Nenhuma alteração necessária.</p>' : '';
      return send(res, 200, page(tutor.nome, notice + tutorDetail(tutor), user, { active: 'tutors' }));
    }
    if (user === 'admin' && path === '/animais' && req.method === 'GET') {
      return send(res, 200, page('Pets', petList(url.searchParams), user, {
        active: 'pets', action: '<a class="button" href="/animais/novo">Novo pet</a>'
      }));
    }
    if (user === 'admin' && path === '/animais/novo' && req.method === 'GET') {
      if ([...url.searchParams.keys()].some(key => key !== 'tutor')) throw error('Parâmetros de cadastro inválidos.');
      const id = optionalId(url.searchParams, 'tutor');
      return send(res, 200, page('Novo pet', newPetForm(session, id ? findTutor(id) : null), user, { active: 'pets' }));
    }
    if (user === 'admin' && path === '/animais' && req.method === 'POST') {
      if (url.search) throw error('Envie os dados do pet somente pelo formulário.');
      return await createPet(req, res, session, user);
    }
    const situationPath = path.match(/^\/animais\/(\d+)\/situacao$/);
    if (user === 'admin' && situationPath) {
      const id = idValue(situationPath[1]);
      if (req.method === 'POST') {
        if (url.search) throw error('Envie os dados somente pelo formulário.');
        return await changeSituation(req, res, id, user);
      }
      if (req.method === 'GET') {
        return situationPage(res, user, findPet(id), latestSituation(id), field(url.searchParams, 'acao', 20, 'Ação'));
      }
    }
    const petEditPath = path.match(/^\/animais\/(\d+)\/editar$/);
    if (user === 'admin' && petEditPath) {
      const id = idValue(petEditPath[1]);
      if (req.method === 'POST') {
        if (url.search) throw error('Envie os dados somente pelo formulário.');
        return await editPet(req, res, id, user);
      }
      if (req.method === 'GET') {
        const pet = petProfile(id);
        const values = new URLSearchParams({ nome: pet.nome, revisao: String(pet.cadastro_revisao) });
        for (const key of petFields) values.set(key, pet[key] ?? '');
        return petEditPage(res, user, id, values);
      }
    }
    const animalPath = path.match(/^\/animais\/(\d+)$/);
    if (animalPath && user === 'admin' && req.method === 'GET') {
      const pet = petProfile(idValue(animalPath[1]));
      const result = url.searchParams.get('edicao');
      const notice = url.searchParams.get('situacao') === 'salva' ? '<p role="status">Situação cadastral atualizada.</p>'
        : result === 'salva' ? '<p role="status">Cadastro atualizado com sucesso.</p>'
        : result === 'igual' ? '<p role="status">Nenhuma alteração necessária.</p>' : '';
      return send(res, 200, page(pet.nome, notice + petDetail(pet), user, { active: 'pets' }));
    }
    const filePath = path.match(/^\/arquivos\/(\d+)$/);
    if (filePath && req.method === 'GET') {
      const file = get('SELECT f.*, e.solicitante, e.publicado FROM arquivos f JOIN exames e ON e.id = f.exame WHERE f.id = ?', filePath[1]);
      if (!allowed(user, file)) throw error('Arquivo não encontrado.', 404);
      return send(res, 200, file.bytes, file.tipo);
    }
    throw error('Página não encontrada.', 404);
  } catch (failure) {
    if (req.method === 'POST' && ['/entrar', '/entrar/clinica'].includes(req.url) && [401, 429].includes(failure.status)) {
      return send(res, failure.status, loginPage(failure.message, req.url === '/entrar/clinica'));
    }
    if (!failure.status && !/^\/(entrar|clinicas)/.test(req.url)) console.error(failure);
    send(res, failure.status || 500, page('Não foi possível concluir', `<p class="form-error" role="alert">${esc(failure.status ? failure.message : 'Erro interno.')}</p><a href="/">Voltar aos exames</a>`, user));
  }
}).listen(port, host, () => console.log(pilot ? `Portal piloto disponível em ${publicOrigin}` : `Portal de teste disponível em http://${host}:${port}`));
