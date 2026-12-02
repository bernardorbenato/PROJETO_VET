import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join, resolve, dirname, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as reservePort } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const receiptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('Financeiro mensal por HTTP com migração e banco temporário', { timeout: 60000 }, async t => {
  const sandbox = await mkdtemp(join(tmpdir(), 'portal-vet-financeiro-'));
  let child;
  let database;
  let stderr = '';
  t.after(async () => {
    database?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'close');
      child.kill();
      await stopped;
    }
    const target = resolve(sandbox);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith('portal-vet-financeiro-'));
    await rm(target, { recursive: true, force: true });
  });
  await mkdir(join(sandbox, 'data'));
  await copyFile(new URL('../server.mjs', import.meta.url), join(sandbox, 'server.mjs'));
  const pdf = await readFile(new URL('../amostras/laudo-ficticio.pdf', import.meta.url));
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const databasePath = join(sandbox, 'data', 'teste.sqlite');
  const seed = new DatabaseSync(databasePath);
  // Legacy exam plus received records from the version before receipt IDs and correction history.
  seed.exec(`
    CREATE TABLE animais (id INTEGER PRIMARY KEY, nome TEXT NOT NULL, tutor TEXT NOT NULL, telefone TEXT NOT NULL);
    CREATE TABLE exames (
      id INTEGER PRIMARY KEY, animal INTEGER NOT NULL REFERENCES animais(id),
      tipo TEXT NOT NULL, motivo TEXT NOT NULL, solicitante TEXT NOT NULL,
      criado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, publicado INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE arquivos (
      id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id), tipo TEXT NOT NULL, bytes BLOB NOT NULL
    );
    INSERT INTO animais VALUES (1, 'Animal Fictício Antigo', 'Tutor Fictício', '00000000000');
    INSERT INTO exames VALUES (1, 1, 'Ultrassom', 'Exame fictício anterior à migração', 'ekovet', '2030-11-20 15:00:00', 1);
  `);
  seed.prepare('INSERT INTO arquivos VALUES (1, 1, ?, ?)').run('application/pdf', pdf);
  seed.prepare('INSERT INTO arquivos VALUES (2, 1, ?, ?)').run('image/png', image);
  const oldExam = seed.prepare('SELECT * FROM exames WHERE id = 1').get();
  const oldFiles = seed.prepare('SELECT * FROM arquivos ORDER BY id').all();
  seed.exec(`
    ALTER TABLE exames ADD COLUMN data_exame TEXT;
    ALTER TABLE exames ADD COLUMN valor_centavos INTEGER;
    ALTER TABLE exames ADD COLUMN financeiro_situacao TEXT NOT NULL DEFAULT 'a_conferir';
    ALTER TABLE exames ADD COLUMN baixado_em TEXT;
    INSERT INTO exames (id, animal, tipo, motivo, solicitante, publicado, data_exame, valor_centavos, financeiro_situacao, baixado_em)
      VALUES (2, 1, 'Ultrassom', 'Recebimento fictício anterior A', 'ekovet', 0, '2030-09-01', 12000, 'recebido', '2030-10-03 12:00:00'),
             (3, 1, 'Raio-X', 'Recebimento fictício anterior B', 'ekovet', 0, '2030-09-02', 8000, 'recebido', '2030-10-03 12:00:00');
  `);
  const oldReceipts = seed.prepare('SELECT * FROM exames WHERE id IN (2, 3) ORDER BY id').all();
  seed.close();


  // Clock changes are limited to the copied child; freeze it to exercise two receipts in one second.
  const clockConfig = join(sandbox, 'relogio-config.json');
  await writeFile(clockConfig, JSON.stringify({ fixed: null }));
  const clockPath = join(sandbox, 'relogio-ficticio.mjs');
  await writeFile(clockPath, [
    "import { readFileSync } from 'node:fs';",
    'const ActualDate = Date;',
    'let ticks = 0;',
    "const january = ActualDate.parse('2031-01-10T15:00:00.000Z');",
    'function tick() {',
    "  const config = JSON.parse(readFileSync(new URL('./relogio-config.json', import.meta.url), 'utf8'));",
    '  return config.fixed ? ActualDate.parse(config.fixed) : january + ticks++ * 1000;',
    '}',
    'globalThis.Date = class extends ActualDate {',
    '  constructor(...args) { super(...(args.length ? args : [tick()])); }',
    '  static now() { return tick(); }',
    '};'
  ].join('\n') + '\n');
  const reservation = reservePort();
  await new Promise((ready, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', ready);
  });
  const port = reservation.address().port;
  await new Promise(ready => reservation.close(ready));
  const base = 'http://127.0.0.1:' + port;
  async function startServer() {
    stderr = '';
    child = spawn(process.execPath, ['--import', pathToFileURL(clockPath).href, join(sandbox, 'server.mjs')], {
      cwd: sandbox,
      env: { ...process.env, VET_TEST_HOST: '127.0.0.1', VET_TEST_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    await new Promise((ready, reject) => {
      const timer = setTimeout(() => reject(new Error('Servidor não iniciou: ' + stderr)), 10000);
      let stdout = '';
      child.once('error', failure => { clearTimeout(timer); reject(failure); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error('Servidor encerrou: ' + code + '\n' + stderr)); });
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.includes('Portal de teste disponível em ' + base)) { clearTimeout(timer); ready(); }
      });
    });
  }
  await startServer();
  database = new DatabaseSync(databasePath);
  t.diagnostic('Migração em cópia temporária; relógio fictício de janeiro de 2031 somente no processo de teste.');

  let admin;
  async function call(path, { cookie = admin, headers = {}, ...options } = {}) {
    const requestHeaders = new Headers(headers);
    if (cookie) requestHeaders.set('Cookie', cookie);
    const response = await fetch(base + path, {
      ...options, headers: requestHeaders, redirect: 'manual', signal: AbortSignal.timeout(7000)
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, bytes, text: bytes.toString('utf8') };
  }
  async function login(account) {
    const response = await call('/entrar', {
      cookie: '', method: 'POST', body: new URLSearchParams({ conta: account, senha: 'teste-vet-2027' })
    });
    assert.equal(response.status, 303, response.text);
    return response.headers.get('set-cookie').split(';')[0];
  }
  admin = await login('admin');
  const clinic = await login('ekovet');
  const otherClinic = await login('outra-clinica');
  const autonomous = await login('vet-autonomo');
  const december = '/financeiro?clinica=ekovet&mes=2030-12';
  const january = '/financeiro?clinica=ekovet&mes=2031-01';
  const state = () => database.prepare('SELECT * FROM exames ORDER BY id').all();
  const row = id => database.prepare('SELECT * FROM exames WHERE id = ?').get(id);
  const monthlyRows = html => html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? '';
  function assertTotals(response, total, received, open) {
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /Totais dos exames do mês selecionado/);
    for (const [label, value] of [['Total conferido', total], ['Recebido', received], ['Em aberto', open]]) {
      const formatted = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value / 100);
      assert.ok(response.text.includes('<strong>' + label + ':</strong> ' + formatted), label + ' deve ser ' + formatted);
    }
  }
  async function confirm(id, fields, cookie = admin) {
    return call('/exames/' + id + '/conferir-financeiro', {
      cookie, method: 'POST',
      body: new URLSearchParams({ data_exame: '2030-12-10', valor: '100,00', situacao: 'em_aberto', revisao: String(row(id)?.financeiro_revisao ?? 0), ...fields })
    });
  }
  async function createExam(clinicId, name) {
    const response = await call('/exames', {
      method: 'POST', body: new URLSearchParams({
        animal: '1', tipo: 'Ultrassom', motivo: name, solicitante: clinicId
      })
    });
    assert.equal(response.status, 303, response.text);
    return Number(response.headers.get('location').split('/').at(-1));
  }
  async function preparedExam(clinicId, date, value, name) {
    const id = await createExam(clinicId, name);
    assert.equal(row(id).financeiro_situacao, 'a_conferir');
    const response = await confirm(id, { data_exame: date, valor: value });
    assert.equal(response.status, 303, response.text);
    return id;
  }
  function settlementForm(ids, { clinicId = 'ekovet', month = '2030-12', revisions = {} } = {}) {
    const form = new URLSearchParams({ clinica: clinicId, mes: month });
    for (const id of ids) {
      form.append('exames', String(id));
      form.append('revisao_' + id, String(revisions[id] ?? row(id)?.financeiro_revisao ?? 0));
    }
    return form;
  }
  async function settle(ids, options = {}) {
    return call('/financeiro/baixar', { cookie: options.cookie ?? admin, method: 'POST', body: settlementForm(ids, options) });
  }
  function correctionRows() {
    return database.prepare('SELECT * FROM correcoes_baixa ORDER BY id').all();
  }
  async function undo(id, receipt, reason = 'Correção fictícia', cookie = admin, extra = {}) {
    return call('/exames/' + id + '/desfazer-baixa', {
      cookie, method: 'POST', body: new URLSearchParams({ baixa_id: receipt, motivo: reason, ...extra })
    });
  }

  await t.test('migra exames antigos sem inferir data, valor ou dívida e mantém arquivos', async () => {
    const migrated = row(1);
    for (const [key, value] of Object.entries(oldExam)) assert.equal(migrated[key], value);
    assert.equal(migrated.data_exame, null);
    assert.equal(migrated.valor_centavos, null);
    assert.equal(migrated.financeiro_situacao, 'a_conferir');
    assert.equal(migrated.baixado_em, null);
    assert.equal(migrated.baixa_id, null);
    assert.equal(migrated.financeiro_revisao, 0);
    assert.equal(correctionRows().length, 0, 'A migração não deve fabricar correções retroativas.');
    const receiptIds = [];
    for (const oldReceipt of oldReceipts) {
      const migratedReceipt = row(oldReceipt.id);
      for (const [key, value] of Object.entries(oldReceipt)) assert.equal(migratedReceipt[key], value);
      assert.match(migratedReceipt.baixa_id, receiptIdPattern);
      receiptIds.push(migratedReceipt.baixa_id);
    }
    assert.equal(new Set(receiptIds).size, oldReceipts.length);
    assert.deepEqual(database.prepare('SELECT * FROM arquivos ORDER BY id').all(), oldFiles);
    const page = await call(december);
    assertTotals(page, 0, 0, 0);
    assert.ok(page.text.includes('A conferir nesta clínica (1)'));
    assert.ok(page.text.includes('/exames/1#financeiro'));
    assert.ok(!page.text.includes('name="exames" value="1"'));
    const before = state();
    const attempt = await settle([1]);
    assert.equal(attempt.status, 409);
    assert.deepEqual(state(), before);
    const chart = await call('/exames/1');
    assert.match(chart.text, /value="" required/);
    assert.match(chart.text, /A conferir/);
  });

  await t.test('bloqueia consulta, conferência e baixa para todas as contas sem permissão', async () => {
    const before = state();
    for (const cookie of [clinic, otherClinic, autonomous]) {
      assert.equal((await call(december, { cookie })).status, 404);
      assert.equal((await settle([1], { cookie })).status, 404);
      assert.equal((await confirm(1, {}, cookie)).status, 404);
    }
    assert.deepEqual(state(), before);
    const clinicChart = await call('/exames/1', { cookie: clinic });
    assert.equal(clinicChart.status, 200);
    assert.ok(!clinicChart.text.includes('Financeiro do exame'));
    for (const path of ['/exames/1', '/exames/1/laudo', '/arquivos/1', '/arquivos/2']) {
      assert.equal((await call(path, { cookie: otherClinic })).status, 404);
    }
  });

  await t.test('recusa datas e valores inválidos sem alterar a conferência nem os filtros', async () => {
    const before = state();
    for (const fields of [
      { data_exame: '' }, { data_exame: '2030-02-30' }, { data_exame: '31/12/2030' },
      { valor: '' }, { valor: '-10' }, { valor: '1,234' }, { valor: '1e3' },
      { valor: '1000000000,00' }, { situacao: 'a_conferir' }
    ]) {
      assert.equal((await confirm(1, fields)).status, 400);
      assert.deepEqual(state(), before);
    }
    for (const path of [
      '/financeiro?clinica=vet-autonomo&mes=2030-12',
      '/financeiro?clinica=ekovet&mes=2030-13',
      '/financeiro?clinica=ekovet&mes=2030-12&mes=2031-01'
    ]) assert.equal((await call(path)).status, 400);
    assert.deepEqual(state(), before);
  });

  const a = await preparedExam('ekovet', '2030-12-02', '100,00', 'Fictício dezembro A');
  const b = await preparedExam('ekovet', '2030-12-10', '150.00', 'Fictício dezembro B');
  const c = await preparedExam('ekovet', '2030-12-31', '200,00', 'Fictício dezembro C');
  const november = await preparedExam('ekovet', '2030-11-30', '80,29', 'Fictício novembro');
  const januaryExam = await preparedExam('ekovet', '2031-01-01', '90,29', 'Fictício janeiro');
  const otherYear = await preparedExam('ekovet', '2029-12-31', '40,00', 'Fictício outro ano');
  const other = await preparedExam('outra-clinica', '2030-12-15', '70,00', 'Fictício outra clínica');

  await t.test('filtra pela realização, separa ano e clínica e armazena centavos inteiros', async () => {
    assert.equal(row(a).valor_centavos, 10000);
    assert.equal(row(november).valor_centavos, 8029);
    assert.equal(database.prepare('SELECT typeof(valor_centavos) AS tipo FROM exames WHERE id = ?').get(november).tipo, 'integer');
    const page = await call(december);
    assertTotals(page, 45000, 0, 45000);
    const rows = monthlyRows(page.text);
    for (const id of [a, b, c]) assert.ok(rows.includes('href="/exames/' + id + '"'));
    for (const id of [1, november, januaryExam, otherYear, other]) assert.ok(!rows.includes('href="/exames/' + id + '"'));
    assertTotals(await call(january), 9029, 0, 9029);
    assertTotals(await call('/financeiro?clinica=ekovet&mes=2030-11'), 8029, 0, 8029);
    const empty = await call('/financeiro?clinica=ekovet&mes=2030-10');
    assertTotals(empty, 0, 0, 0);
    assert.match(empty.text, /Nenhum exame conferido neste mês/);
  });

  await t.test('baixa apenas parte do mês e mantém dezembro recebido em janeiro no fechamento de dezembro', async () => {
    const before = state();
    const response = await settle([a, b]);
    assert.equal(response.status, 303, response.text);
    assert.equal(response.headers.get('location'), december);
    for (const id of [a, b]) {
      assert.equal(row(id).financeiro_situacao, 'recebido');
      assert.match(row(id).baixado_em, /^2031-01-10 /);
      assert.match(row(id).data_exame, /^2030-12-/);
    }
    assert.equal(row(c).financeiro_situacao, 'em_aberto');
    assert.equal(row(c).baixado_em, null);
    for (const exam of before.filter(exam => ![a, b].includes(exam.id))) assert.deepEqual(row(exam.id), exam);
    assertTotals(await call(december), 45000, 25000, 20000);
    const januaryPage = await call(january);
    assertTotals(januaryPage, 9029, 0, 9029);
    const januaryRows = monthlyRows(januaryPage.text);
    assert.ok(!januaryRows.includes('href="/exames/' + a + '"'));
    assert.ok(!januaryRows.includes('href="/exames/' + b + '"'));
  });

  await t.test('repetir a mesma baixa preserva integralmente as situações e datas originais', async () => {
    const before = state();
    assert.equal((await settle([a, b])).status, 303);
    assert.deepEqual(state(), before);
    assertTotals(await call(december), 45000, 25000, 20000);
    const forbiddenEdit = await confirm(a, { data_exame: '2030-12-02', valor: '100,00', situacao: 'em_aberto' });
    assert.equal(forbiddenEdit.status, 409);
    assert.deepEqual(state(), before);
    const repeatConfirmation = await confirm(a, { data_exame: '2030-12-02', valor: '100,00', situacao: 'recebido' });
    assert.equal(repeatConfirmation.status, 303);
    assert.deepEqual(state(), before);
  });

  await t.test('um ID de outra clínica, mês, ano, desconhecido ou a conferir preserva todo o lote', async () => {
    for (const invalidId of [other, november, januaryExam, otherYear, 1, 999999]) {
      const before = state();
      const response = await settle([c, a, invalidId]);
      assert.equal(response.status, 409, response.text);
      assert.deepEqual(state(), before);
    }
    for (const ids of [[], [c, c], [c, 'abc'], [c, '1 OR 1=1']]) {
      const before = state();
      assert.equal((await settle(ids)).status, 400);
      assert.deepEqual(state(), before);
    }
    const before = state();
    assert.equal((await settle([c], { month: '2030-13' })).status, 400);
    assert.equal((await settle([c], { clinicId: 'vet-autonomo' })).status, 400);
    assert.deepEqual(state(), before);
  });

  await t.test('repetição mista preserva recebimentos anteriores e baixa só o restante válido', async () => {
    const paidA = row(a);
    const paidB = row(b);
    assert.equal((await settle([a, b, c])).status, 303);
    assert.deepEqual(row(a), paidA);
    assert.deepEqual(row(b), paidB);
    assert.equal(row(c).financeiro_situacao, 'recebido');
    assert.ok(row(c).baixado_em > paidB.baixado_em);
    assertTotals(await call(december), 45000, 45000, 0);
  });

  const otherSecond = await preparedExam('outra-clinica', '2030-12-16', '30,00', 'Fictício para testar rollback');
  await t.test('falha no segundo UPDATE reverte todos os recebimentos do lote', async () => {
    const before = state();
    database.exec('CREATE TRIGGER falha_baixa_ficticia AFTER UPDATE OF financeiro_situacao ON exames WHEN OLD.id = ' +
      otherSecond + " BEGIN SELECT RAISE(FAIL, 'falha ficticia na baixa'); END;");
    try {
      const response = await settle([other, otherSecond], { clinicId: 'outra-clinica' });
      assert.equal(response.status, 500);
      assert.deepEqual(state(), before);
    } finally {
      database.exec('DROP TRIGGER falha_baixa_ficticia');
    }
    assert.equal((await settle([other, otherSecond], { clinicId: 'outra-clinica' })).status, 303);
    assert.equal(row(other).financeiro_situacao, 'recebido');
    assert.equal(row(otherSecond).financeiro_situacao, 'recebido');
  });

  await t.test('conferência explícita aceita zero e recebimento antigo sem inventar a data histórica', async () => {
    const response = await confirm(1, { data_exame: '2030-11-20', valor: '0,00', situacao: 'recebido' });
    assert.equal(response.status, 303);
    assert.equal(row(1).valor_centavos, 0);
    assert.equal(row(1).financeiro_situacao, 'recebido');
    assert.match(row(1).baixado_em, /^2031-01-10 /);
    assert.equal(row(1).criado, oldExam.criado);
    const snapshot = row(1);
    assert.equal((await confirm(1, { data_exame: '2030-11-20', valor: '0,00', situacao: 'recebido' })).status, 303);
    assert.deepEqual(row(1), snapshot);
  });

  await t.test('mantém prontuário, histórico, PDF e imagem após conferências e baixas', async () => {
    assert.deepEqual(database.prepare('SELECT * FROM arquivos ORDER BY id').all(), oldFiles);
    const originalPdf = await call('/arquivos/1', { cookie: clinic });
    assert.equal(originalPdf.status, 200);
    assert.deepEqual(originalPdf.bytes, pdf);
    const originalImage = await call('/arquivos/2', { cookie: clinic });
    assert.equal(originalImage.status, 200);
    assert.deepEqual(originalImage.bytes, image);
    const chart = await call('/exames/' + c);
    assert.equal(chart.status, 200);
    assert.ok(chart.text.includes('href="/exames/1"'));
    for (const [key, value] of Object.entries(oldExam)) assert.equal(row(1)[key], value);
    for (const path of ['/exames/1', '/exames/1/laudo', '/arquivos/1', '/arquivos/2']) {
      assert.equal((await call(path, { cookie: otherClinic })).status, 404);
    }
  });
  function batchFromPage(page, selected) {
    assert.equal(page.status, 200);
    const markup = page.text.match(/<form method="post" action="\/financeiro\/baixar">([\s\S]*?)<\/form>/)?.[1];
    assert.ok(markup, 'A tela deve apresentar o formulário de baixa.');
    const form = new URLSearchParams();
    for (const input of markup.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
      form.append(input[1], input[2]);
    }
    for (const id of selected) {
      assert.ok(markup.includes('type="checkbox" name="exames" value="' + id + '"'), 'O exame deve estar disponível para seleção na tela.');
      form.append('exames', String(id));
    }
    return form.toString();
  }

  await t.test('valor alterado em outra requisição rejeita o formulário antigo inteiro e permite baixar após recarregar', async () => {
    const changed = await preparedExam('ekovet', '2030-07-20', '100,00', 'Fictício com preço alterado em outra requisição');
    const unchanged = await preparedExam('ekovet', '2030-07-10', '200,00', 'Fictício preservado no mesmo lote');
    const path = '/financeiro?clinica=ekovet&mes=2030-07';
    const opened = await call(path);
    assertTotals(opened, 30000, 0, 30000);
    const originalBody = batchFromPage(opened, [unchanged, changed]);

    const sameData = row(unchanged);
    assert.equal((await confirm(unchanged, { data_exame: sameData.data_exame, valor: '200,00' })).status, 303);
    assert.deepEqual(row(unchanged), sameData, 'Salvar dados idênticos não deve invalidar o formulário.');

    const edit = await confirm(changed, { data_exame: '2030-07-20', valor: '125,00' });
    assert.equal(edit.status, 303);
    assert.equal(row(changed).valor_centavos, 12500);
    assert.equal(row(changed).data_exame, '2030-07-20');
    const afterEdit = state();
    const rejected = await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: originalBody
    });
    assert.equal(rejected.status, 409);
    assert.deepEqual(state(), afterEdit, 'Nem o exame inalterado pode ser baixado pelo formulário antigo.');
    for (const id of [unchanged, changed]) {
      assert.equal(row(id).financeiro_situacao, 'em_aberto');
      assert.equal(row(id).baixado_em, null);
      assert.equal(row(id).baixa_id, null);
    }

    const reloaded = await call(path);
    assertTotals(reloaded, 32500, 0, 32500);
    const currentBody = batchFromPage(reloaded, [unchanged, changed]);
    assert.notEqual(currentBody, originalBody);
    const applied = await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: currentBody
    });
    assert.equal(applied.status, 303, applied.text);
    assertTotals(await call(path), 32500, 32500, 0);
    const received = state();
    const repeated = await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: currentBody
    });
    assert.equal(repeated.status, 303);
    assert.deepEqual(state(), received, 'O mesmo POST aplicado deve preservar data, UUID e estado dos recebimentos.');
  });

  await t.test('data de realização alterada dentro do mesmo mês também invalida o lote antigo', async () => {
    const changed = await preparedExam('ekovet', '2030-06-20', '40,00', 'Fictício com realização alterada');
    const unchanged = await preparedExam('ekovet', '2030-06-10', '60,00', 'Fictício sem alteração de realização');
    const path = '/financeiro?clinica=ekovet&mes=2030-06';
    const originalBody = batchFromPage(await call(path), [unchanged, changed]);
    const edit = await confirm(changed, { data_exame: '2030-06-25', valor: '40,00' });
    assert.equal(edit.status, 303);
    assert.equal(row(changed).valor_centavos, 4000);
    assert.equal(row(changed).data_exame, '2030-06-25');
    const afterEdit = state();
    const rejected = await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: originalBody
    });
    assert.equal(rejected.status, 409);
    assert.deepEqual(state(), afterEdit);
    for (const id of [unchanged, changed]) assert.equal(row(id).financeiro_situacao, 'em_aberto');

    const reloaded = await call(path);
    assert.ok(reloaded.text.includes('25/06/2030'));
    const currentBody = batchFromPage(reloaded, [unchanged, changed]);
    assert.notEqual(currentBody, originalBody);
    assert.equal((await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: currentBody
    })).status, 303);
    assertTotals(await call(path), 10000, 10000, 0);
    const received = state();
    assert.equal((await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: currentBody
    })).status, 303);
    assert.deepEqual(state(), received);
  });

  const beforeUndoA = row(a);
  const originalBulkA = settlementForm([a]).toString();
  const originalConferenceA = new URLSearchParams({
    data_exame: beforeUndoA.data_exame, valor: '100,00', situacao: 'recebido',
    revisao: String(beforeUndoA.financeiro_revisao)
  }).toString();
  const correctionReason = 'Correção fictícia <b>conferência do recebimento</b>';
  const originalUndoA = new URLSearchParams({ baixa_id: beforeUndoA.baixa_id, motivo: correctionReason }).toString();

  await t.test('somente a veterinária pode desfazer uma baixa por URL direta', async () => {
    const before = state();
    const historyBefore = correctionRows();
    for (const cookie of [clinic, otherClinic, autonomous]) {
      assert.equal((await undo(1, row(1).baixa_id, 'Correção fictícia sem permissão', cookie)).status, 404);
    }
    assert.deepEqual(state(), before);
    assert.deepEqual(correctionRows(), historyBefore);
    const page = await call('/exames/1', { cookie: clinic });
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes('/desfazer-baixa'));
    assert.ok(!page.text.includes('Correções de baixa'));
  });

  await t.test('motivo ou baixa inválidos não alteram o exame nem geram correção', async () => {
    const before = state();
    const historyBefore = correctionRows();
    for (const reason of ['', '   ', 'x'.repeat(1001)]) {
      assert.equal((await undo(a, beforeUndoA.baixa_id, reason)).status, 400);
    }
    assert.equal((await undo(a, 'identificador-invalido')).status, 400);
    assert.equal((await undo(a, randomUUID())).status, 409);
    const unconfirmed = await createExam('ekovet', 'Fictício ainda a conferir para correção');
    const afterCreation = state();
    assert.equal((await undo(unconfirmed, randomUUID())).status, 409);
    assert.deepEqual(state(), afterCreation);
    assert.deepEqual(state().filter(exam => exam.id !== unconfirmed), before);
    assert.deepEqual(correctionRows(), historyBefore);
  });

  await t.test('reabre só o exame selecionado e audita os dados originais na mesma transação', async () => {
    const before = state();
    const page = await call('/exames/' + a);
    assert.ok(page.text.includes('value="' + beforeUndoA.baixa_id + '"'));
    const response = await undo(a, beforeUndoA.baixa_id, correctionReason, admin, {
      responsavel: 'outra-clinica', valor_centavos: '1', data_exame: '1900-01-01', baixado_em_anterior: '1900-01-01'
    });
    assert.equal(response.status, 303, response.text);
    const changed = row(a);
    assert.equal(changed.financeiro_situacao, 'em_aberto');
    assert.equal(changed.baixado_em, null);
    assert.equal(changed.baixa_id, null);
    assert.equal(changed.financeiro_revisao, beforeUndoA.financeiro_revisao + 1);
    for (const [key, value] of Object.entries(beforeUndoA)) {
      if (!['financeiro_situacao', 'baixado_em', 'baixa_id', 'financeiro_revisao'].includes(key)) assert.equal(changed[key], value);
    }
    for (const exam of before.filter(exam => exam.id !== a)) assert.deepEqual(row(exam.id), exam);
    const correction = correctionRows().find(item => item.baixa_id === beforeUndoA.baixa_id);
    assert.equal(correction.exame, a);
    assert.equal(correction.motivo, correctionReason);
    assert.equal(correction.responsavel, 'admin');
    assert.equal(correction.baixado_em_anterior, beforeUndoA.baixado_em);
    assert.equal(correction.data_exame, beforeUndoA.data_exame);
    assert.equal(correction.valor_centavos, beforeUndoA.valor_centavos);
    assert.equal(correction.solicitante, beforeUndoA.solicitante);
    assert.equal(correction.revisao_anterior, beforeUndoA.financeiro_revisao);
    assert.match(correction.corrigido_em, /^2031-01-10 /);
    assertTotals(await call(december), 45000, 35000, 10000);
    assertTotals(await call(january), 9029, 0, 9029);
    const correctedPage = await call('/exames/' + a);
    assert.match(correctedPage.text, /Correção fictícia &lt;b&gt;conferência do recebimento&lt;\/b&gt;/);
    assert.ok(!correctedPage.text.includes('Correção fictícia <b>'));
  });

  await t.test('repetir a correção preserva motivo e data da primeira execução', async () => {
    const before = state();
    const historyBefore = correctionRows();
    assert.equal((await call('/exames/' + a + '/desfazer-baixa', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: originalUndoA
    })).status, 303);
    assert.equal((await undo(a, beforeUndoA.baixa_id, 'Outro motivo fictício que não deve sobrescrever o primeiro')).status, 303);
    assert.deepEqual(state(), before);
    assert.deepEqual(correctionRows(), historyBefore);
  });

  await t.test('falha após registrar a correção e atualizar o exame reverte ambas as gravações', async () => {
    const before = state();
    const historyBefore = correctionRows();
    const receivedB = row(b);
    database.exec("CREATE TRIGGER falha_correcao_ficticia AFTER UPDATE OF financeiro_situacao ON exames WHEN OLD.id = " +
      b + " AND NEW.financeiro_situacao = 'em_aberto' BEGIN SELECT RAISE(FAIL, 'falha ficticia de correcao'); END;");
    try {
      assert.equal((await undo(b, receivedB.baixa_id)).status, 500);
      assert.deepEqual(state(), before);
      assert.deepEqual(correctionRows(), historyBefore);
    } finally {
      database.exec('DROP TRIGGER falha_correcao_ficticia');
    }
  });

  await t.test('reenvios antigos do lote e da conferência não recebem de novo um exame reaberto', async () => {
    const before = state();
    const historyBefore = correctionRows();
    assert.equal((await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: originalBulkA
    })).status, 409);
    assert.equal((await call('/exames/' + a + '/conferir-financeiro', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: originalConferenceA
    })).status, 409);
    const missingRevision = new URLSearchParams({ clinica: 'ekovet', mes: '2030-12', exames: String(a) });
    assert.equal((await call('/financeiro/baixar', { method: 'POST', body: missingRevision })).status, 409);
    assert.deepEqual(state(), before);
    assert.deepEqual(correctionRows(), historyBefore);
    assert.equal(row(a).financeiro_situacao, 'em_aberto');
    assertTotals(await call(december), 45000, 35000, 10000);
  });

  await t.test('uma revisão antiga em seleção mista preserva o lote inteiro', async () => {
    const extra = await preparedExam('ekovet', '2030-12-12', '20,00', 'Fictício para lote com revisão antiga');
    const before = state();
    const response = await settle([extra, a], { revisions: { [a]: beforeUndoA.financeiro_revisao } });
    assert.equal(response.status, 409);
    assert.deepEqual(state(), before);
    const currentPage = await call(december);
    assert.ok(currentPage.text.includes('name="revisao_' + a + '" value="' + row(a).financeiro_revisao + '"'));
    assert.ok((await call('/exames/' + a)).text.includes('name="revisao" value="' + row(a).financeiro_revisao + '"'));
  });

  await t.test('duas baixas no mesmo segundo têm UUIDs diferentes e a correção antiga preserva o novo recebimento', async () => {
    await writeFile(clockConfig, JSON.stringify({ fixed: '2031-02-20T12:34:56.000Z' }));
    const id = await preparedExam('outra-clinica', '2030-08-05', '65,00', 'Fictício para duas baixas no mesmo segundo');
    const options = { clinicId: 'outra-clinica', month: '2030-08' };
    const firstBulk = settlementForm([id], options).toString();
    assert.equal((await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: firstBulk
    })).status, 303);
    const first = row(id);
    assert.match(first.baixa_id, receiptIdPattern);
    assert.equal((await undo(id, first.baixa_id, 'Primeira correção fictícia do ciclo')).status, 303);
    const beforeReplay = state();
    assert.equal((await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: firstBulk
    })).status, 409);
    assert.deepEqual(state(), beforeReplay);
    assert.equal((await settle([id], options)).status, 303);
    const second = row(id);
    assert.equal(second.baixado_em, first.baixado_em, 'As duas baixas devem estar no mesmo segundo.');
    assert.notEqual(second.baixa_id, first.baixa_id, 'A identidade não pode depender da data.');
    const beforeOldUndo = state();
    const historyBefore = correctionRows();
    assert.equal((await undo(id, first.baixa_id, 'Motivo diferente em requisição antiga')).status, 303);
    assert.deepEqual(state(), beforeOldUndo);
    assert.deepEqual(correctionRows(), historyBefore);
    assert.equal(row(id).financeiro_situacao, 'recebido');
    assert.equal(row(id).baixa_id, second.baixa_id);
    assert.equal((await call('/financeiro/baixar', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: firstBulk
    })).status, 409);
    assert.deepEqual(state(), beforeOldUndo);
  });

  await t.test('corrigir exame publicado mantém PDF e imagem disponíveis à clínica sem expor o histórico financeiro', async () => {
    assert.equal((await undo(1, row(1).baixa_id, 'Correção fictícia do exame publicado')).status, 303);
    const page = await call('/exames/1', { cookie: clinic });
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes('Correção fictícia do exame publicado'));
    assert.ok(!page.text.includes('Correções de baixa'));
    const report = await call('/arquivos/1', { cookie: clinic });
    const attachedImage = await call('/arquivos/2', { cookie: clinic });
    assert.equal(report.status, 200);
    assert.equal(attachedImage.status, 200);
    assert.deepEqual(report.bytes, pdf);
    assert.deepEqual(attachedImage.bytes, image);
    assert.deepEqual(database.prepare('SELECT * FROM arquivos ORDER BY id').all(), oldFiles);
    for (const path of ['/exames/1', '/exames/1/laudo', '/arquivos/1', '/arquivos/2']) {
      assert.equal((await call(path, { cookie: otherClinic })).status, 404);
    }
  });

  await t.test('reiniciar a migração preserva IDs, recebimentos e correções sem criar histórico retroativo', async () => {
    const before = state();
    const historyBefore = correctionRows();
    const closed = once(child, 'close');
    child.kill();
    await closed;
    await startServer();
    admin = await login('admin');
    assert.deepEqual(state(), before);
    assert.deepEqual(correctionRows(), historyBefore);
    assert.equal((await call('/financeiro')).status, 200);
    assert.deepEqual(database.prepare('SELECT * FROM arquivos ORDER BY id').all(), oldFiles);
  });

});
