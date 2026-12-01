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
  // This is the schema before Financeiro. No new financial field is prefilled.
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
  seed.close();

  // Only the copied child server sees this clock. It advances so a timestamp rewrite is detectable.
  const clockPath = join(sandbox, 'relogio-ficticio.mjs');
  await writeFile(clockPath, [
    'const ActualDate = Date;',
    'let ticks = 0;',
    "const january = ActualDate.parse('2031-01-10T15:00:00.000Z');",
    'globalThis.Date = class extends ActualDate {',
    '  constructor(...args) { super(...(args.length ? args : [january + ticks++ * 1000])); }',
    '  static now() { return january + ticks++ * 1000; }',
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
      body: new URLSearchParams({ data_exame: '2030-12-10', valor: '100,00', situacao: 'em_aberto', ...fields })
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
  async function settle(ids, { clinicId = 'ekovet', month = '2030-12', cookie = admin } = {}) {
    const form = new URLSearchParams({ clinica: clinicId, mes: month });
    for (const id of ids) form.append('exames', String(id));
    return call('/financeiro/baixar', { cookie, method: 'POST', body: form });
  }

  await t.test('migra exames antigos sem inferir data, valor ou dívida e mantém arquivos', async () => {
    const migrated = row(1);
    for (const [key, value] of Object.entries(oldExam)) assert.equal(migrated[key], value);
    assert.equal(migrated.data_exame, null);
    assert.equal(migrated.valor_centavos, null);
    assert.equal(migrated.financeiro_situacao, 'a_conferir');
    assert.equal(migrated.baixado_em, null);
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
});
