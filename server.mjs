import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePasswordHash, verifyPassword } from './scripts/piloto.mjs';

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
db.exec(`
  CREATE TABLE IF NOT EXISTS animais (
    id INTEGER PRIMARY KEY, nome TEXT NOT NULL, tutor TEXT NOT NULL, telefone TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS exames (
    id INTEGER PRIMARY KEY, animal INTEGER NOT NULL REFERENCES animais(id),
    tipo TEXT NOT NULL, motivo TEXT NOT NULL, solicitante TEXT NOT NULL,
    criado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, publicado INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS arquivos (
    id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id),
    tipo TEXT NOT NULL, bytes BLOB NOT NULL
  );
`);

const accounts = new Map(pilot ? [['admin', 'Veterinária'], ['ekovet', clinicName]] : [
  ['admin', 'Veterinária'],
  ['ekovet', 'Ekovet · teste'],
  ['outra-clinica', 'Outra clínica · teste'],
  ['vet-autonomo', 'Veterinário autônomo · teste']
]);
const sessions = new Map();
const sessionLifetime = 8 * 60 * 60 * 1000;
const cookieName = pilot ? '__Host-vet_piloto' : 'vet_teste';
const cookieFlags = '; HttpOnly; SameSite=Strict; Path=/' + (pilot ? '; Secure' : '');
const loginAttempts = new Map();
let checkingPassword = false;

async function authenticate(account, password) {
  if (!pilot) return accounts.has(account) && password === 'teste-vet-2027';
  const now = performance.now();
  for (const [key, entry] of loginAttempts) if (entry.until <= now) loginAttempts.delete(key);
  const key = accounts.has(account) ? account : 'desconhecida';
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
    const valid = typeof password === 'string' && password.length <= 256 &&
      await verifyPassword(password, passwordHashes.get(account) ?? passwordHashes.get('admin'));
    if (!accounts.has(account) || password === 'teste-vet-2027' || !valid) return false;
    loginAttempts.delete(key);
    return true;
  } finally {
    checkingPassword = false;
  }
}
const mime = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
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

function page(title, body, user) {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} | Portal de Exames</title>
  <style>
    *{box-sizing:border-box}body{margin:0;background:#f1f6f5;color:#152e32;font:16px/1.5 system-ui,sans-serif}
    header{background:#103638;color:white;padding:16px max(20px, calc((100% - 880px)/2));display:flex;gap:16px;align-items:center;justify-content:space-between}
    header a{color:white;text-decoration:none;font-weight:750}header form{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
    main{max-width:920px;margin:auto;padding:32px 20px}h1{line-height:1.15;margin:0 0 20px}h2{font-size:20px}
    section,article{background:white;border:1px solid #cfdfdc;border-radius:14px;padding:20px;margin:14px 0}
    .row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
    label{display:grid;gap:4px;font-weight:600;margin:12px 0}input,select,textarea,button,.button{font:inherit;padding:10px 12px;border-radius:8px}
    input,select,textarea{width:100%;min-width:0;border:1px solid #809a97;background:white;color:inherit}
    button,.button{display:inline-block;border:0;background:#116352;color:white;text-decoration:none;cursor:pointer;font-weight:650}
    header button{background:#daeae7;color:#103638}a{color:#075748}img{max-width:100%;height:auto}
    .table-scroll{overflow-x:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;padding:10px;border-bottom:1px solid #cfdfdc}
    input[type=checkbox]{width:24px;height:24px;flex-shrink:0}td label{display:flex;align-items:center;gap:8px;font-weight:400}
    .status{background:#e5f3ee;padding:4px 10px;border-radius:20px;font-weight:600}.muted{color:#425e62}p{overflow-wrap:anywhere}
  </style>
  <header><a href="/">Portal de Exames</a>${user ? `<form method="post" action="/sair"><span>${esc(accounts.get(user))}</span><button>Sair</button></form>` : ''}</header>
  <main><h1>${esc(title)}</h1>${body}</main></html>`;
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
const money = cents => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
const day = value => value.split('-').reverse().join('/');
const financialLabels = { a_conferir: 'A conferir', em_aberto: 'Em aberto', recebido: 'Recebido' };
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

function financialSection(exam) {
  if (!clinicIds.has(exam.solicitante)) return '';
  const received = exam.financeiro_situacao === 'recebido';
  const corrections = all('SELECT * FROM correcoes_baixa WHERE exame = ? ORDER BY id DESC', exam.id);
  return `<section id="financeiro"><h2>Financeiro do exame</h2>
    <p>Situação: <strong>${esc(financialLabels[exam.financeiro_situacao])}</strong></p>
    ${received ? `<p>Realizado em ${day(exam.data_exame)} · ${money(exam.valor_centavos)}</p>
    <p>Baixa registrada em ${formatDate(exam.baixado_em)}.</p>
    <form method="post" action="/exames/${exam.id}/desfazer-baixa">
    <input type="hidden" name="baixa_id" value="${esc(exam.baixa_id)}">
    <label>Motivo da correção<textarea name="motivo" maxlength="1000" required></textarea></label>
    <p>O exame voltará a Em aberto, mantendo a data de realização e o valor acordado. A correção ficará no histórico.</p>
    <button>Desfazer baixa deste exame</button></form>` : `<form method="post" action="/exames/${exam.id}/conferir-financeiro">
    <input type="hidden" name="revisao" value="${exam.financeiro_revisao}">
    <label>Data de realização<input type="date" name="data_exame" value="${esc(exam.data_exame ?? '')}" required></label>
    <label>Valor acordado (R$)<input name="valor" inputmode="decimal" maxlength="12" placeholder="150,00" value="${exam.valor_centavos == null ? '' : (exam.valor_centavos / 100).toFixed(2).replace('.', ',')}" required></label>
    <label>Situação confirmada<select name="situacao"><option value="em_aberto">Em aberto</option><option value="recebido">Já recebido</option></select></label>
    <p>Confira os dados antes de salvar. Valores e datas desconhecidos não entram nos totais.</p>
    <button>Confirmar dados financeiros</button></form>`}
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
  if (form.getAll('baixa_id').length !== 1 || form.getAll('motivo').length !== 1) {
    throw error('Informe a baixa e o motivo da correção.');
  }
  const receipt = String(form.get('baixa_id'));
  const reason = String(form.get('motivo')).trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(receipt) ||
      !reason || reason.length > 1000) throw error('Informe uma baixa válida e um motivo de até 1000 caracteres.');
  db.exec('BEGIN IMMEDIATE');
  try {
    // A replay refers to the original receipt, even if this exam has since been paid again.
    if (!get('SELECT id FROM correcoes_baixa WHERE exame = ? AND baixa_id = ?', id, receipt)) {
      const exam = get('SELECT * FROM exames WHERE id = ?', id);
      if (!exam || !clinicIds.has(exam.solicitante) || exam.financeiro_situacao !== 'recebido' ||
          exam.baixa_id !== receipt || !exam.baixado_em || !validDay(exam.data_exame ?? '') ||
          !Number.isSafeInteger(exam.valor_centavos) || exam.valor_centavos < 0 ||
          !Number.isSafeInteger(exam.financeiro_revisao) || exam.financeiro_revisao >= Number.MAX_SAFE_INTEGER) {
        throw error('Esta baixa não é o recebimento atual do exame. Nenhuma alteração foi feita.', 409);
      }
      run(`INSERT INTO correcoes_baixa
        (exame, baixa_id, motivo, corrigido_em, responsavel, baixado_em_anterior, data_exame, valor_centavos, solicitante, revisao_anterior)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, receipt, reason, recordedNow(), user, exam.baixado_em, exam.data_exame, exam.valor_centavos, exam.solicitante, exam.financeiro_revisao);
      if (!run(`UPDATE exames SET financeiro_situacao = 'em_aberto', baixado_em = NULL, baixa_id = NULL,
        financeiro_revisao = financeiro_revisao + 1
        WHERE id = ? AND financeiro_situacao = 'recebido' AND baixa_id = ?`, id, receipt).changes) {
        throw error('A baixa mudou durante a correção. Nenhuma alteração foi feita.', 409);
      }
    }
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + id + '#financeiro');
}

async function confirmFinancial(req, res, id) {
  const form = await formData(req);
  if (['data_exame', 'valor', 'situacao'].some(name => form.getAll(name).length !== 1)) {
    throw error('Confira a data, o valor e a situação do exame.');
  }
  const revision = expectedFinancialRevision(form);
  const date = String(form.get('data_exame')).trim();
  const status = String(form.get('situacao'));
  if (!validDay(date) || !['em_aberto', 'recebido'].includes(status)) throw error('Confira a data e a situação do exame.');
  const cents = valueInCents(String(form.get('valor')).trim());
  db.exec('BEGIN IMMEDIATE');
  try {
    const exam = get('SELECT * FROM exames WHERE id = ?', id);
    if (!exam || !clinicIds.has(exam.solicitante)) throw error('Exame de clínica não encontrado.', 404);
    if (exam.financeiro_revisao !== revision) throw error('Os dados financeiros mudaram. Reabra o prontuário antes de confirmar.', 409);
    if (exam.financeiro_situacao === 'recebido') {
      if (exam.data_exame !== date || exam.valor_centavos !== cents || status !== 'recebido') {
        throw error('Os dados de um exame recebido não podem ser alterados nesta etapa.', 409);
      }
    } else {
      const changed = exam.data_exame !== date || exam.valor_centavos !== cents;
      const nextRevision = revision + Number(changed);
      if (!Number.isSafeInteger(nextRevision)) throw error('Não foi possível atualizar os dados financeiros deste exame.', 409);
      run('UPDATE exames SET data_exame = ?, valor_centavos = ?, financeiro_situacao = ?, baixado_em = ?, baixa_id = ?, financeiro_revisao = ? WHERE id = ?',
        date, cents, status, status === 'recebido' ? recordedNow() : null, status === 'recebido' ? randomUUID() : null, nextRevision, id);
    }
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + id + '#financeiro');
}

function monthlyFinance(params, defaults = false) {
  const { clinic, month } = financialFilter(params, defaults);
  const exams = all(`SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal
    WHERE e.solicitante = ? AND substr(e.data_exame, 1, 7) = ? AND e.valor_centavos IS NOT NULL
    AND e.financeiro_situacao IN ('em_aberto', 'recebido') ORDER BY e.data_exame, e.id`, clinic, month);
  const totals = exams.reduce((sums, exam) => {
    sums.total += exam.valor_centavos;
    sums[exam.financeiro_situacao] += exam.valor_centavos;
    return sums;
  }, { total: 0, recebido: 0, em_aberto: 0 });
  return { clinic, month, exams, totals };
}

async function financePdf({ clinic, month, exams, totals }) {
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
          .text('Fechamento mensal', left, 40, { width });
        doc.font('Helvetica').fontSize(11).text(accounts.get(clinic), left, 67, { width });
        doc.fontSize(9).fillColor('#415563').text(
          'Mês de realização: ' + month.slice(5) + '/' + month.slice(0, 4) + ' | Gerado em: ' + generatedAt,
          left, 87, { width });
        doc.fontSize(8).text('Página ' + pageNumber, left, doc.page.height - 52, { width, align: 'right', lineBreak: false });
        y = 115;
        if (pageNumber === 1) {
          doc.font('Helvetica-Bold').fontSize(10).fillColor('#172c3b')
            .text('Totais dos exames do mês selecionado', left, y, { width });
          y += 20;
          for (const [label, value] of [['Total conferido', totals.total], ['Recebido', totals.recebido], ['Em aberto', totals.em_aberto]]) {
            doc.font('Helvetica').text(label + ': ' + money(value), left, y, { width });
            y += 16;
          }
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
          .text('Nenhum exame conferido neste mês.', left + 8, y + 14, { width: width - 16 });
      }
      for (const [index, exam] of exams.entries()) {
        const cells = [day(exam.data_exame), exam.tutor, exam.veterinario_solicitante || 'Não cadastrado',
          money(exam.valor_centavos), financialLabels[exam.financeiro_situacao]];
        doc.font('Helvetica').fontSize(9);
        const height = Math.max(30, ...cells.map((value, i) =>
          doc.heightOfString(value, { width: columns[i].width - 16, lineGap: 2 }) + 16));
        if (y + height > bottom) startPage();
        if (index % 2 === 0) doc.rect(left, y, width, height).fill('#f5f8fa');
        doc.font('Helvetica').fontSize(9).fillColor('#172c3b');
        let x = left;
        cells.forEach((value, i) => {
          doc.text(value, x + 8, y + 8, { width: columns[i].width - 16, align: columns[i].align ?? 'left', lineGap: 2 });
          x += columns[i].width;
        });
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
  const { clinic, month, exams, totals } = monthlyFinance(params, true);
  const unconfirmed = all(`SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal
    WHERE e.solicitante = ? AND e.financeiro_situacao = 'a_conferir' ORDER BY e.id DESC`, clinic);
  const options = [...accounts].filter(([id]) => clinicIds.has(id)).map(([id, label]) =>
    `<option value="${id}" ${id === clinic ? 'selected' : ''}>${esc(label)}</option>`).join('');
  const rows = exams.map(exam => `<tr><td>${exam.financeiro_situacao === 'em_aberto'
    ? `<input type="hidden" name="revisao_${exam.id}" value="${exam.financeiro_revisao}"><label><input type="checkbox" name="exames" value="${exam.id}">Selecionar exame ${exam.id}</label>` : '—'}</td>
    <td>${day(exam.data_exame)}</td><td><a href="/exames/${exam.id}">${esc(exam.nome)}</a></td>
    <td>${esc(exam.tutor)}</td><td>${esc(exam.tipo)}</td><td>${money(exam.valor_centavos)}</td>
    <td>${esc(financialLabels[exam.financeiro_situacao])}${exam.baixado_em ? '<br>Baixa em ' + formatDate(exam.baixado_em) : ''}</td></tr>`).join('');
  return `<p><a href="/">Voltar aos exames</a></p><section><form action="/financeiro">
    <label>Clínica<select name="clinica">${options}</select></label>
    <label>Mês de realização<input type="month" name="mes" value="${month}" required></label><button>Consultar</button><button formaction="/financeiro/pdf">Exportar PDF</button></form></section>
    <section><h2>Totais dos exames do mês selecionado</h2><p>Mês de realização: ${month.slice(5)}/${month.slice(0, 4)} · ${esc(accounts.get(clinic))}</p>
    <p><strong>Total conferido:</strong> ${money(totals.total)}</p>
    <p><strong>Recebido:</strong> ${money(totals.recebido)}</p>
    <p><strong>Em aberto:</strong> ${money(totals.em_aberto)}</p>
    <p>Os totais seguem a data de realização do exame, mesmo quando a baixa foi registrada em outro mês.</p></section>
    <section><h2>Exames do mês selecionado</h2>${exams.length ? `<form method="post" action="/financeiro/baixar">
    <input type="hidden" name="clinica" value="${clinic}"><input type="hidden" name="mes" value="${month}">
    <div class="table-scroll"><table><thead><tr><th>Baixa</th><th>Realização</th><th>Animal</th><th>Tutor</th><th>Tipo</th><th>Valor</th><th>Situação</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p>Confira os exames selecionados. A baixa quita o valor integral de cada exame marcado.</p>
    <button ${exams.some(exam => exam.financeiro_situacao === 'em_aberto') ? '' : 'disabled'}>Dar baixa nos selecionados</button></form>`
    : '<p>Nenhum exame conferido neste mês.</p>'}</section>
    <section><h2>A conferir nesta clínica (${unconfirmed.length})</h2>
    <p>Esta lista inclui todos os meses. Os exames a conferir ficam fora dos totais e bloqueados para baixa.</p>
    ${unconfirmed.map(exam => `<article>${esc(exam.nome)} · ${esc(exam.tutor)} · ${esc(exam.tipo)}
    <a href="/exames/${exam.id}#financeiro">Conferir dados do exame ${exam.id}</a></article>`).join('') || '<p>Nenhum exame a conferir.</p>'}</section>`;
}

async function settleSelected(req, res) {
  const form = await formData(req);
  const { clinic, month } = financialFilter(form);
  const selected = form.getAll('exames').map(String);
  if (!selected.length || selected.length > 5000 || new Set(selected).size !== selected.length ||
      selected.some(id => !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw error('Selecione exames válidos, sem repetições.');
  }
  const revisions = selected.map(id => expectedFinancialRevision(form, 'revisao_' + id));
  db.exec('BEGIN IMMEDIATE');
  try {
    // Validate the complete selection under the same transaction before any write.
    const exams = selected.map(id => get('SELECT * FROM exames WHERE id = ?', id));
    if (exams.some((exam, index) => !exam || exam.financeiro_revisao !== revisions[index] ||
        exam.solicitante !== clinic || !exam.data_exame ||
        exam.data_exame.slice(0, 7) !== month || !validDay(exam.data_exame) ||
        !Number.isSafeInteger(exam.valor_centavos) || exam.valor_centavos < 0 ||
        !['em_aberto', 'recebido'].includes(exam.financeiro_situacao) ||
        (exam.financeiro_situacao === 'recebido' && !exam.baixado_em))) {
      throw error('A seleção contém exame de outra clínica, mês, situação ou revisão desatualizada. Nenhuma baixa foi aplicada.', 409);
    }
    const open = exams.filter(exam => exam.financeiro_situacao === 'em_aberto');
    const timestamp = open.length ? recordedNow() : null;
    for (const exam of open) {
      if (!run("UPDATE exames SET financeiro_situacao = 'recebido', baixado_em = ?, baixa_id = ? WHERE id = ? AND financeiro_situacao = 'em_aberto'",
        timestamp, randomUUID(), exam.id).changes) throw error('A situação de um exame mudou. Nenhuma baixa foi aplicada.', 409);
    }
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, financeUrl(clinic, month));
}

function examCard(exam) {
  return `<article class="row"><div><strong>${esc(exam.tipo)} · ${esc(exam.nome)}</strong>
    <div class="muted">${esc(exam.tutor)} · Pedido em ${formatDate(exam.criado)}</div></div>
    <span class="status">${exam.publicado ? 'Publicado' : 'Aguardando laudo'}</span>
    <a href="/exames/${exam.id}">Abrir prontuário</a></article>`;
}

function newExam(animalId, tutorId) {
  const tutor = get('SELECT * FROM tutores WHERE id = ?', tutorId);
  const animals = tutor ? all('SELECT * FROM animais WHERE tutor_id = ? ORDER BY nome, id', tutor.id) : all('SELECT * FROM animais ORDER BY nome, id');
  const options = animals.map(a =>
    `<option value="${a.id}" ${a.id === animalId ? 'selected' : ''}>${esc(a.nome)} · ${esc(a.tutor)}</option>`).join('');
  const requesters = [...accounts].filter(([id]) => id !== 'admin').map(([id, label]) =>
    `<option value="${id}">${esc(label)}</option>`).join('');
  return `<section><form method="post" action="/exames">
    <label>Animal cadastrado<select name="animal"><option value="">Fazer cadastro rápido</option>${options}</select></label>
    <fieldset id="cadastro"><legend>Cadastro rápido</legend>
    <label>Nome do animal<input name="nome" maxlength="100"></label>
    <label>Nome do tutor<input name="tutor" maxlength="100" value="${esc(tutor?.nome ?? '')}" ${tutor ? 'readonly' : ''}></label>
    <label>Telefone fictício<input name="telefone" inputmode="tel" maxlength="30" value="${esc(tutor?.telefone ?? '')}" ${tutor ? 'readonly' : ''}></label></fieldset>
    <label>Tipo de exame<select name="tipo"><option>Ultrassom</option><option>Raio-X</option></select></label>
    <label>Conta solicitante<select name="solicitante"><option value="">Tutor direto</option>${requesters}</select></label>
    <label>Nome do veterinário solicitante (opcional)<input name="veterinario_solicitante" maxlength="100"></label>
    <label>Motivo do pedido<textarea name="motivo" maxlength="1000" required></textarea></label>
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

async function createExam(req, res) {
  const form = await formData(req);
  const type = input(form, 'tipo', 30);
  const reason = input(form, 'motivo', 1000);
  const requester = input(form, 'solicitante', 30);
  const veterinarian = requestingVet(form);
  const selected = input(form, 'animal', 20);
  const name = input(form, 'nome', 100);
  const owner = input(form, 'tutor', 100);
  const phone = input(form, 'telefone', 30);
  if (!['Ultrassom', 'Raio-X'].includes(type) || !reason ||
      (requester && (!accounts.has(requester) || requester === 'admin'))) throw error('Confira os dados do exame.');
  if (selected ? !get('SELECT id FROM animais WHERE id = ?', selected) : !name || !owner || !phone) {
    throw error('Selecione um animal ou preencha o cadastro rápido.');
  }
  db.exec('BEGIN');
  let exam;
  try {
    let animal = selected;
    if (!animal) {
      run('INSERT OR IGNORE INTO tutores (nome, telefone) VALUES (?, ?)', owner, phone);
      const tutor = get('SELECT id FROM tutores WHERE nome = ? AND telefone = ?', owner, phone);
      animal = run('INSERT INTO animais (nome, tutor, telefone, tutor_id) VALUES (?, ?, ?, ?)', name, owner, phone, tutor.id).lastInsertRowid;
    }
    exam = run('INSERT INTO exames (animal, tipo, motivo, solicitante, veterinario_solicitante) VALUES (?, ?, ?, ?, ?)', animal, type, reason, requester, veterinarian);
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + exam.lastInsertRowid);
}

function animalHistory(id) {
  return all('SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal WHERE e.animal = ? ORDER BY e.id DESC', id);
}

function chart(exam, user) {
  const previous = animalHistory(exam.animal).filter(item => item.id < exam.id && allowed(user, item));
  return `<section><h2>${esc(exam.tipo)}</h2>
    <p>Tutor · ${esc(exam.tutor)}</p>
    <p>Conta solicitante · ${esc(accounts.get(exam.solicitante) ?? 'Tutor direto')}</p>
    <p>Veterinário solicitante · <strong>${esc(exam.veterinario_solicitante || 'Não cadastrado')}</strong></p>
    ${user === 'admin' ? `<form id="veterinario-solicitante" method="post" action="/exames/${exam.id}/veterinario-solicitante">
    <label>Nome do veterinário solicitante (opcional)<input name="veterinario_solicitante" maxlength="100" value="${esc(exam.veterinario_solicitante ?? '')}"></label>
    <p>Deixe vazio para limpar o nome cadastrado.</p>
    <button>Salvar veterinário solicitante</button></form>` : ''}
    <p>Pedido em ${formatDate(exam.criado)}</p>
    <h3>Motivo do exame</h3><p>${esc(exam.motivo)}</p>
    <a class="button" href="/exames/${exam.id}/laudo">${exam.publicado ? 'Abrir laudo' : 'Anexar e publicar laudo'}</a>
    ${user === 'admin' ? `<p><a href="/animais/${exam.animal}">Ver histórico completo do animal</a></p>` : ''}</section>
    ${user === 'admin' ? financialSection(exam) : ''}
    <h2>Exames anteriores</h2>
    ${previous.map(item => examCard(item)).join('') || '<p>Nenhum exame anterior disponível.</p>'}`;
}

function tutorList(params) {
  const query = input(params, 'busca', 100).toLowerCase();
  const tutors = all('SELECT * FROM tutores ORDER BY nome, id').filter(tutor =>
    tutor.nome.toLowerCase().includes(query) || tutor.telefone.includes(query));
  return `<section><form action="/tutores"><label>Buscar por nome ou telefone
    <input name="busca" value="${esc(query)}"></label><button>Buscar</button></form></section>
    <section><h2>Novo tutor</h2><form method="post" action="/tutores">
    <label>Nome<input name="nome" maxlength="100" required></label>
    <label>Telefone fictício<input name="telefone" type="tel" maxlength="30" required></label>
    <button>Cadastrar tutor</button></form></section>
    ${tutors.map(tutor => `<article><a href="/tutores/${tutor.id}">${esc(tutor.nome)}</a> · ${esc(tutor.telefone)}</article>`).join('') || '<p>Nenhum tutor encontrado.</p>'}`;
}

function tutorDetail(tutor) {
  const animals = all('SELECT * FROM animais WHERE tutor_id = ? ORDER BY nome, id', tutor.id);
  return `<p><a href="/tutores">Voltar aos tutores</a></p>
    <p>Telefone · ${esc(tutor.telefone)}</p>
    <a class="button" href="/novo?tutor=${tutor.id}">Registrar exame</a>
    <h2>Animais do tutor</h2>${animals.map(animal => `<section>
    <h3><a href="/animais/${animal.id}">${esc(animal.nome)}</a></h3>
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
      ${images.map((img, i) => `<p><a href="/arquivos/${img.id}"><img loading="lazy" src="/arquivos/${img.id}" alt="Ampliar imagem ${i + 1}"></a></p>`).join('')}</section>` : ''}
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

async function replacePdf(req, res, exam) {
  const pdf = get('SELECT id FROM arquivos WHERE exame = ? AND tipo = ? ORDER BY id LIMIT 1', exam.id, 'application/pdf');
  if (!exam.publicado || !pdf) throw error('Este exame ainda não tem um PDF publicado para substituir.', 409);
  const form = await formData(req);
  const file = form.get('pdf');
  if (form.getAll('pdf').length !== 1 || !(file instanceof File) ||
      file.type !== 'application/pdf' || !file.size) {
    throw error('Anexe um único PDF corrigido, com conteúdo.');
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  // Check both ends; the MIME type alone also accepts renamed or truncated files.
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.subarray(0, 16).toString('latin1')) ||
      !/%%EOF[\t\n\f\r ]*$/.test(bytes.subarray(-1024).toString('latin1'))) {
    throw error('O arquivo não contém um PDF completo.');
  }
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
  const pdf = form.get('pdf');
  const images = form.getAll('imagens').filter(item => item.size !== 0);
  if (!(pdf instanceof File) || pdf.type !== 'application/pdf' || !pdf.size ||
      images.some(item => !(item instanceof File) || !mime.has(item.type) || item.type === 'application/pdf')) {
    throw error('Anexe um PDF e use imagens JPG, PNG ou WebP.');
  }
  const assets = await Promise.all([pdf, ...images].map(async file => ({
    type: file.type, bytes: Buffer.from(await file.arrayBuffer())
  })));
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

db.exec('CREATE TABLE IF NOT EXISTS tutores (id INTEGER PRIMARY KEY, nome TEXT NOT NULL, telefone TEXT NOT NULL, UNIQUE(nome, telefone))');
if (!all('PRAGMA table_info(animais)').some(column => column.name === 'tutor_id')) {
  db.exec(`
    BEGIN;
    ALTER TABLE animais ADD COLUMN tutor_id INTEGER REFERENCES tutores(id);
    INSERT OR IGNORE INTO tutores (nome, telefone) SELECT tutor, telefone FROM animais;
    UPDATE animais SET tutor_id = (SELECT id FROM tutores WHERE nome = animais.tutor AND telefone = animais.telefone);
    COMMIT;
  `);
}

if (!all('PRAGMA table_info(exames)').some(column => column.name === 'veterinario_solicitante')) {
  db.exec('ALTER TABLE exames ADD COLUMN veterinario_solicitante TEXT CHECK (veterinario_solicitante IS NULL OR length(veterinario_solicitante) <= 100)');
}

const financialColumns = [
  ['data_exame', 'TEXT'],
  ['valor_centavos', "INTEGER CHECK (valor_centavos IS NULL OR (typeof(valor_centavos) = 'integer' AND valor_centavos BETWEEN 0 AND 99999999999))"],
  ['financeiro_situacao', "TEXT NOT NULL DEFAULT 'a_conferir' CHECK (financeiro_situacao IN ('a_conferir', 'em_aberto', 'recebido'))"],
  ['baixado_em', 'TEXT'],
  ['baixa_id', 'TEXT'],
  ['financeiro_revisao', "INTEGER NOT NULL DEFAULT 0 CHECK (typeof(financeiro_revisao) = 'integer' AND financeiro_revisao >= 0)"]
];
const existingExamColumns = new Set(all('PRAGMA table_info(exames)').map(column => column.name));
if (financialColumns.some(([name]) => !existingExamColumns.has(name))) {
  db.exec('BEGIN');
  try {
    for (const [name, definition] of financialColumns) {
      if (!existingExamColumns.has(name)) db.exec('ALTER TABLE exames ADD COLUMN ' + name + ' ' + definition);
    }
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
}

db.exec('BEGIN IMMEDIATE');
try {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS exames_baixa_id_unico ON exames(baixa_id);
    CREATE TABLE IF NOT EXISTS correcoes_baixa (
      id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id),
      baixa_id TEXT NOT NULL UNIQUE, motivo TEXT NOT NULL,
      corrigido_em TEXT NOT NULL, responsavel TEXT NOT NULL, baixado_em_anterior TEXT NOT NULL,
      data_exame TEXT NOT NULL, valor_centavos INTEGER NOT NULL, solicitante TEXT NOT NULL, revisao_anterior INTEGER NOT NULL
    );
  `);
  for (const exam of all("SELECT id FROM exames WHERE financeiro_situacao = 'recebido' AND baixa_id IS NULL")) {
    run('UPDATE exames SET baixa_id = ? WHERE id = ?', randomUUID(), exam.id);
  }
  db.exec('COMMIT');
} catch (failure) {
  db.exec('ROLLBACK');
  throw failure;
}

const host = pilot ? '0.0.0.0' : process.env.VET_TEST_HOST || '127.0.0.1';
const port = Number(pilot ? process.env.PORT || 10000 : process.env.VET_TEST_PORT || 4177);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Porta inválida.');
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
    if (req.method === 'POST' && (pilot
      ? req.headers.origin !== publicOrigin
      : req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
      throw error('Origem inválida.', 403);
    }
    if (path === '/entrar' && req.method === 'POST') {
      const form = await formData(req);
      const account = form.get('conta');
      if (form.getAll('conta').length !== 1 || form.getAll('senha').length !== 1 ||
          !await authenticate(account, form.get('senha'))) throw error('Conta ou senha inválida.', 401);
      sessions.delete(token);
      const sessionToken = randomUUID();
      for (const [key, value] of sessions) if (value.expiresAt <= performance.now()) sessions.delete(key);
      sessions.set(sessionToken, { account, expiresAt: pilot ? performance.now() + sessionLifetime : Infinity });
      return redirect(res, '/', cookieName + '=' + sessionToken + (pilot ? '; Max-Age=28800' : '') + cookieFlags);
    }
    if (!user) {
      if (path !== '/' || req.method !== 'GET') throw error('Entre para acessar esta página.', 401);
      return send(res, 200, page(pilot ? 'Entrar no piloto' : 'Entrar no ambiente de teste', `<section><p>Use somente dados fictícios.</p>
        <form method="post" action="/entrar"><label>Conta<select name="conta">
        ${[...accounts].map(([id, label]) => `<option value="${id}">${esc(label)}</option>`).join('')}
        </select></label><label>Senha<input type="password" name="senha" required></label><button>Entrar</button></form></section>`));
    }
    if (path === '/sair' && req.method === 'POST') {
      sessions.delete(token);
      return redirect(res, '/', cookieName + '=; Max-Age=0' + cookieFlags);
    }
    if (path === '/' && req.method === 'GET') {
      const query = 'SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal';
      const exams = user === 'admin'
        ? all(query + ' ORDER BY e.publicado ASC, e.id DESC')
        : all(query + ' WHERE e.publicado = 1 AND e.solicitante = ? ORDER BY e.id DESC', user);
      return send(res, 200, page('Exames', `${user === 'admin' ? '<a class="button" href="/novo">Novo exame</a> <a href="/tutores">Tutores</a> <a href="/financeiro">Financeiro</a>' : ''}
        ${exams.map(examCard).join('') || '<section>Nenhum exame disponível.</section>'}`, user));
    }
    if (path === '/financeiro' || path === '/financeiro/baixar' || path === '/financeiro/pdf') {
      if (user !== 'admin') throw error('Página não encontrada.', 404);
      if (path === '/financeiro' && req.method === 'GET') return send(res, 200, page('Financeiro', financePage(url.searchParams), user));
      if (path === '/financeiro/pdf' && req.method === 'GET') {
        const report = monthlyFinance(url.searchParams);
        const bytes = await financePdf(report);
        res.setHeader('Content-Disposition', 'attachment; filename="fechamento-' + report.clinic + '-' + report.month + '.pdf"');
        return send(res, 200, bytes, 'application/pdf');
      }
      if (path === '/financeiro/baixar' && req.method === 'POST') return await settleSelected(req, res);
      throw error('Página não encontrada.', 404);
    }
    if (path === '/novo' && req.method === 'GET' && user === 'admin') {
      return send(res, 200, page('Novo exame', newExam(Number(url.searchParams.get('animal')), Number(url.searchParams.get('tutor'))), user));
    }
    if (path === '/exames' && req.method === 'POST' && user === 'admin') return await createExam(req, res);
    const examPath = path.match(/^\/exames\/(\d+)(\/publicar|\/laudo|\/substituir-pdf|\/conferir-financeiro|\/desfazer-baixa|\/veterinario-solicitante)?$/);
    if (examPath) {
      const exam = get('SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal WHERE e.id = ?', examPath[1]);
      if (!allowed(user, exam)) throw error('Exame não encontrado.', 404);
      if (examPath[2] === '/veterinario-solicitante' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await saveRequestingVet(req, res, exam.id);
      }
      if (examPath[2] === '/desfazer-baixa' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await undoSettlement(req, res, exam.id, user);
      }
      if (examPath[2] === '/conferir-financeiro' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await confirmFinancial(req, res, exam.id);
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
      const name = input(form, 'nome', 100);
      const phone = input(form, 'telefone', 30);
      if (!name || !phone) throw error('Informe nome e telefone.');
      run('INSERT OR IGNORE INTO tutores (nome, telefone) VALUES (?, ?)', name, phone);
      return redirect(res, '/tutores/' + get('SELECT id FROM tutores WHERE nome = ? AND telefone = ?', name, phone).id);
    }
    if (user === 'admin' && path === '/tutores' && req.method === 'GET') {
      return send(res, 200, page('Tutores', tutorList(url.searchParams), user));
    }
    if (user === 'admin' && tutorPath && req.method === 'GET') {
      const tutor = get('SELECT * FROM tutores WHERE id = ?', tutorPath[1]);
      if (!tutor) throw error('Tutor não encontrado.', 404);
      return send(res, 200, page(tutor.nome, tutorDetail(tutor), user));
    }
    const animalPath = path.match(/^\/animais\/(\d+)$/);
    if (animalPath && user === 'admin' && req.method === 'GET') {
      const animal = get('SELECT * FROM animais WHERE id = ?', animalPath[1]);
      if (!animal) throw error('Animal não encontrado.', 404);
      const exams = all('SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal WHERE a.id = ? ORDER BY e.id DESC', animal.id);
      return send(res, 200, page('Histórico de ' + animal.nome,
        `<a class="button" href="/novo?animal=${animal.id}">Registrar outro exame</a>${exams.map(examCard).join('')}`, user));
    }
    const filePath = path.match(/^\/arquivos\/(\d+)$/);
    if (filePath && req.method === 'GET') {
      const file = get('SELECT f.*, e.solicitante, e.publicado FROM arquivos f JOIN exames e ON e.id = f.exame WHERE f.id = ?', filePath[1]);
      if (!allowed(user, file)) throw error('Arquivo não encontrado.', 404);
      return send(res, 200, file.bytes, file.tipo);
    }
    throw error('Página não encontrada.', 404);
  } catch (failure) {
    if (!failure.status) console.error(failure);
    send(res, failure.status || 500, page('Não foi possível concluir', `<p>${esc(failure.status ? failure.message : 'Erro interno.')}</p><a href="/">Voltar aos exames</a>`, user));
  }
}).listen(port, host, () => console.log(pilot ? `Portal piloto disponível em ${publicOrigin}` : `Portal de teste disponível em http://${host}:${port}`));
