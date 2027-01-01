import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm, realpath, access } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { hashPassword, verifyPassword } from '../scripts/piloto.mjs';

const execute = promisify(execFile);
const cleanEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(VET_|RENDER|NODE_ENV$|PORT$)/i.test(key)));
const origin = 'https://piloto-ficticio.example';
const passwords = { admin: 'Veterinaria-Ficticia-2034!', ekovet: 'Clinica-Ficticia-2034!' };

test('Piloto restrito por HTTP, persistência e restauração isolada', { timeout: 120000 }, async t => {
  const project = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const cache = join(project, '.cache');
  await mkdir(cache, { recursive: true });
  assert.equal(await realpath(cache), cache);
  const sandbox = await mkdtemp(join(cache, 'portal-vet-piloto-'));
  let child;
  let database;
  const disk = join(sandbox, 'disco-persistente');
  const databasePath = join(disk, 'piloto.sqlite');
  const server = join(sandbox, 'server.mjs');
  const script = join(sandbox, 'scripts', 'piloto.mjs');
  const clock = join(sandbox, 'relogio.json');
  const preload = join(sandbox, 'relogio.mjs');
  let ticks = 0;
  const tick = async value => { ticks += value; await writeFile(clock, String(ticks)); };
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'close');
      child.kill();
      await stopped;
    }
    child = undefined;
  }
  t.after(async () => {
    database?.close();
    await stop();
    const target = resolve(sandbox);
    assert.equal(dirname(target), cache);
    assert.ok(basename(target).startsWith('portal-vet-piloto-'));
    assert.equal(await realpath(target), target);
    await rm(target, { recursive: true, force: true });
  });
  await mkdir(disk);
  await mkdir(dirname(script));
  await copyFile(new URL('../server.mjs', import.meta.url), server);
  await copyFile(new URL('../scripts/piloto.mjs', import.meta.url), script);
  await writeFile(clock, '0');
  // Advance monotonic time only in this copied process; no test clock setting exists in the server.
  await writeFile(preload, "import { readFileSync } from 'node:fs';\n" +
    "globalThis.performance = { now: () => Number(readFileSync(new URL('./relogio.json', import.meta.url), 'utf8')) };\n");
  const reservation = createServer();
  await new Promise(ready => reservation.listen(0, '127.0.0.1', ready));
  const port = reservation.address().port;
  await new Promise(ready => reservation.close(ready));
  const base = 'http://127.0.0.1:' + port;
  const hashes = { admin: await hashPassword(passwords.admin), ekovet: await hashPassword(passwords.ekovet) };
  const environment = {
    ...cleanEnvironment, VET_MODE: 'piloto', NODE_ENV: 'production', PORT: String(port),
    VET_PUBLIC_ORIGIN: origin, VET_PERSISTENT_DIR: disk, VET_DB_PATH: databasePath,
    VET_CLINIC_NAME: 'Clínica Piloto Fictícia',
    VET_ADMIN_PASSWORD_HASH: hashes.admin, VET_CLINIC_PASSWORD_HASH: hashes.ekovet
  };
  async function command(args, env = environment) {
    try {
      return { code: 0, ...await execute(process.execPath, args, {
        cwd: sandbox, env, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024
      }) };
    } catch (failure) {
      return { code: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
    }
  }
  async function start(overrides = {}) {
    let output = '';
    let errors = '';
    child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, server], {
      cwd: sandbox, env: { ...environment, ...overrides }, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stderr.on('data', chunk => { errors += chunk; });
    await new Promise((ready, reject) => {
      const timer = setTimeout(() => reject(new Error('Servidor não iniciou: ' + errors)), 10000);
      child.once('error', failure => { clearTimeout(timer); reject(failure); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error('Servidor encerrou: ' + code + errors)); });
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('Portal piloto disponível em ' + origin)) { clearTimeout(timer); ready(); }
      });
    });
    assert.ok(!output.includes(hashes.admin) && !errors.includes(passwords.admin));
  }
  let admin;
  let clinic;
  async function call(path, { cookie = admin, originHeader = origin, headers = {}, ...options } = {}) {
    const requestHeaders = new Headers(headers);
    if (cookie) requestHeaders.set('Cookie', cookie);
    if (options.method === 'POST' && originHeader !== null) requestHeaders.set('Origin', originHeader);
    const response = await fetch(base + path, {
      ...options, headers: requestHeaders, redirect: 'manual', signal: AbortSignal.timeout(10000)
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, bytes, text: bytes.toString('utf8') };
  }
  async function login(account, password = passwords[account]) {
    return call('/entrar', { cookie: '', method: 'POST', body: new URLSearchParams({ conta: account, senha: password }) });
  }
  async function session(account) {
    const response = await login(account);
    assert.equal(response.status, 303, response.text);
    return response.headers.get('set-cookie').split(';')[0];
  }
  const snapshot = connection => Object.fromEntries(['tutores', 'animais', 'exames', 'correcoes_baixa', 'arquivos'].map(table =>
    [table, connection.prepare(table === 'arquivos'
      ? 'SELECT id, exame, tipo, hex(bytes) AS bytes FROM arquivos ORDER BY id'
      : `SELECT * FROM ${table} ORDER BY id`).all()]));
  const pdf = await readFile(new URL('../amostras/laudo-ficticio.pdf', import.meta.url));
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  let examId;
  let unpublishedId;
  let otherId;
  let files;

  await t.test('recusa configuração ausente, modo remoto de demonstração e configurações inseguras antes de criar o banco', async () => {
    for (const variable of ['VET_PUBLIC_ORIGIN', 'VET_PERSISTENT_DIR', 'VET_DB_PATH', 'VET_CLINIC_NAME', 'VET_ADMIN_PASSWORD_HASH', 'VET_CLINIC_PASSWORD_HASH']) {
      const env = { ...environment };
      delete env[variable];
      const result = await command([server], env);
      assert.notEqual(result.code, 0, variable);
      assert.ok(result.stderr.includes(variable), result.stderr);
      assert.ok(!result.stderr.includes(hashes.admin) && !result.stderr.includes(passwords.admin));
    }
    const oldHash = await hashPassword('teste-vet-2027');
    for (const override of [
      { VET_MODE: 'demo' }, { VET_MODE: 'invalido' }, { VET_PUBLIC_ORIGIN: 'http://piloto-ficticio.example' },
      { VET_PUBLIC_ORIGIN: origin + '/' }, { VET_PUBLIC_ORIGIN: origin + '/caminho' },
      { VET_ADMIN_PASSWORD_HASH: 'invalido' }, { VET_CLINIC_PASSWORD_HASH: oldHash },
      { VET_CLINIC_PASSWORD_HASH: hashes.admin },
      { VET_PERSISTENT_DIR: join(sandbox, 'disco-ausente') },
      { VET_DB_PATH: join(sandbox, 'fora-do-disco.sqlite') }
    ]) assert.notEqual((await command([server], { ...environment, ...override })).code, 0);
    const unsetMode = { ...environment };
    delete unsetMode.VET_MODE;
    assert.notEqual((await command([server], unsetMode)).code, 0);
    assert.notEqual((await command([server], { ...cleanEnvironment, RENDER: 'true' })).code, 0);
    await assert.rejects(access(databasePath));
    await assert.rejects(access(join(sandbox, 'data')));
  });

  await start();
  database = new DatabaseSync(databasePath);
  await t.test('somente duas contas; senha antiga e contas extras recusadas; cookies protegidos', async () => {
    const page = await call('/', { cookie: '' });
    assert.equal(page.status, 200);
    assert.equal((page.text.match(/<option /g) ?? []).length, 2);
    assert.ok(!page.text.includes('outra-clinica') && !page.text.includes('vet-autonomo'));
    for (const account of ['admin', 'ekovet']) assert.equal((await login(account, 'teste-vet-2027')).status, 401);
    for (const account of ['outra-clinica', 'vet-autonomo']) assert.equal((await login(account, passwords.ekovet)).status, 401);
    assert.equal((await login('admin', passwords.ekovet)).status, 401);
    const logged = await login('admin');
    assert.equal(logged.status, 303, logged.text);
    const cookie = logged.headers.get('set-cookie');
    for (const flag of ['__Host-vet_piloto=', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=28800']) assert.ok(cookie.includes(flag));
    assert.ok(!cookie.includes('Domain='));
    admin = cookie.split(';')[0];
    clinic = await session('ekovet');
    assert.notEqual(admin, clinic);
    assert.equal((await call('/novo', { cookie: 'vet_teste=qualquer-token' })).status, 401);
    assert.equal((await call('/financeiro', { cookie: '' })).status, 401);
  });

  await t.test('POST usa a origem HTTPS configurada e rejeita origem ausente, HTTP, null ou forjada', async () => {
    for (const value of [null, 'null', base, 'https://outro-ficticio.example', origin + '/']) {
      const response = await call('/tutores', {
        method: 'POST', originHeader: value,
        headers: { 'X-Forwarded-Host': 'piloto-ficticio.example', 'X-Forwarded-Proto': 'https' },
        body: new URLSearchParams({ nome: 'Tutor Indevido Fictício', telefone: '00000000000' })
      });
      assert.equal(response.status, 403);
    }
    assert.equal(database.prepare('SELECT count(*) AS n FROM tutores').get().n, 0);
    assert.equal((await call('/sair', { method: 'POST', originHeader: null })).status, 403);
    assert.equal((await call('/novo')).status, 200);
  });

  await t.test('cadastro, publicação de PDF e imagem, Financeiro e exportação com nomes fictícios', async () => {
    const create = await call('/exames', { method: 'POST', body: new URLSearchParams({
      nome: 'Luna Fictícia', tutor: 'Tutor Fictício Ávila', telefone: '00000000000',
      tipo: 'Ultrassom', motivo: 'Piloto fictício', solicitante: 'ekovet', veterinario_solicitante: 'Dra. Lívia Fictícia'
    }) });
    assert.equal(create.status, 303, create.text);
    examId = Number(create.headers.get('location').split('/').at(-1));
    const form = new FormData();
    form.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'laudo-ficticio.pdf');
    form.append('imagens', new Blob([image], { type: 'image/png' }), 'imagem-ficticia.png');
    assert.equal((await call(`/exames/${examId}/publicar`, { method: 'POST', body: form })).status, 303);
    files = database.prepare('SELECT id, tipo FROM arquivos WHERE exame = ? ORDER BY id').all(examId);
    assert.equal(files.length, 2);
    for (const file of files) {
      const response = await call('/arquivos/' + file.id, { cookie: clinic });
      assert.equal(response.status, 200);
      assert.deepEqual(response.bytes, file.tipo === 'application/pdf' ? pdf : image);
    }
    const confirmed = await call(`/exames/${examId}/conferir-financeiro`, {
      method: 'POST', body: new URLSearchParams({ revisao: '0', data_exame: '2034-05-10', valor: '25,00', situacao: 'em_aberto' })
    });
    assert.equal(confirmed.status, 303, confirmed.text);
    const finance = await call('/financeiro?clinica=ekovet&mes=2034-05');
    assert.equal(finance.status, 200);
    assert.match(finance.text, /Total conferido:<\/strong> R\$\s25,00/);
    assert.ok(!finance.text.includes('outra-clinica'));
    const exported = await call('/financeiro/pdf?clinica=ekovet&mes=2034-05');
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.headers.get('content-type'), 'application/pdf');
    const loading = getDocument({ data: new Uint8Array(exported.bytes), useSystemFonts: true });
    const document = await loading.promise;
    try {
      const text = (await (await document.getPage(1)).getTextContent()).items.map(item => item.str).join(' ');
      for (const value of ['Clínica Piloto Fictícia', 'Tutor Fictício Ávila', 'Dra. Lívia Fictícia', '25,00']) assert.ok(text.includes(value), text);
    } finally { await loading.destroy(); }
    const animal = database.prepare('SELECT animal FROM exames WHERE id = ?').get(examId).animal;
    unpublishedId = Number(database.prepare('INSERT INTO exames (animal, tipo, motivo, solicitante) VALUES (?, ?, ?, ?)')
      .run(animal, 'Raio-X', 'Ainda não publicado fictício', 'ekovet').lastInsertRowid);
    // A foreign owner exists only in the database fixture, never as an enabled pilot login.
    otherId = Number(database.prepare('INSERT INTO exames (animal, tipo, motivo, solicitante, publicado) VALUES (?, ?, ?, ?, 1)')
      .run(animal, 'Raio-X', 'Outro solicitante fictício', 'solicitante-nao-habilitado').lastInsertRowid);
    assert.ok(otherId > examId && unpublishedId > examId);
    database.prepare('INSERT INTO arquivos (exame, tipo, bytes) VALUES (?, ?, ?)').run(otherId, 'application/pdf', pdf);
    database.prepare('INSERT INTO arquivos (exame, tipo, bytes) VALUES (?, ?, ?)').run(otherId, 'image/png', image);
    database.prepare('INSERT INTO arquivos (exame, tipo, bytes) VALUES (?, ?, ?)').run(unpublishedId, 'application/pdf', pdf);
  });

  await t.test('clínica só consulta os próprios publicados; prontuário, laudo, histórico e arquivos de outro solicitante retornam 404', async () => {
    assert.equal((await call(`/exames/${examId}`, { cookie: clinic })).status, 200);
    assert.equal((await call(`/exames/${examId}/laudo`, { cookie: clinic })).status, 200);
    const index = await call('/', { cookie: clinic });
    assert.ok(!index.text.includes(`/exames/${otherId}`));
    const later = await call('/exames', { method: 'POST', body: new URLSearchParams({
      animal: String(database.prepare('SELECT animal FROM exames WHERE id = ?').get(examId).animal),
      tipo: 'Ultrassom', motivo: 'Exame posterior fictício para conferir histórico', solicitante: 'ekovet'
    }) });
    assert.equal(later.status, 303, later.text);
    const laterId = Number(later.headers.get('location').split('/').at(-1));
    assert.ok(laterId > otherId);
    const form = new FormData();
    form.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'laudo-ficticio.pdf');
    assert.equal((await call(`/exames/${laterId}/publicar`, { method: 'POST', body: form })).status, 303);
    const chart = await call(`/exames/${laterId}`, { cookie: clinic });
    assert.equal(chart.status, 200);
    assert.ok(chart.text.includes(`/exames/${examId}`));
    assert.ok(!chart.text.includes(`/exames/${otherId}`) && !chart.text.includes(`/exames/${unpublishedId}`));
    assert.ok(!chart.text.includes('Outro solicitante fictício'));
    for (const id of [otherId, unpublishedId]) {
      for (const suffix of ['', '/laudo']) assert.equal((await call(`/exames/${id}${suffix}`, { cookie: clinic })).status, 404);
      for (const file of database.prepare('SELECT id FROM arquivos WHERE exame = ?').all(id)) {
        assert.equal((await call('/arquivos/' + file.id, { cookie: clinic })).status, 404);
        assert.equal((await call('/arquivos/' + file.id)).status, 200);
        assert.equal((await call('/arquivos/' + file.id, { cookie: '' })).status, 401);
      }
    }
  });

  await t.test('clínica não administra cadastros, laudos, nomes ou finanças; requisições negadas preservam todo o banco', async () => {
    const before = snapshot(database);
    for (const path of ['/novo', '/tutores', '/animais/1', '/financeiro', '/financeiro/pdf?clinica=ekovet&mes=2034-05']) {
      assert.equal((await call(path, { cookie: clinic })).status, 404, path);
    }
    for (const path of ['/exames', '/tutores', '/financeiro/baixar', `/exames/${examId}/publicar`,
      `/exames/${examId}/substituir-pdf`, `/exames/${examId}/veterinario-solicitante`,
      `/exames/${examId}/conferir-financeiro`, `/exames/${examId}/desfazer-baixa`]) {
      assert.equal((await call(path, { cookie: clinic, method: 'POST', body: new URLSearchParams({ nome: 'Indevido Fictício' }) })).status, 404, path);
    }
    assert.deepEqual(snapshot(database), before);
  });

  await t.test('reinício conserva os IDs, exames, finanças e bytes; sessões antigas deixam de valer', async () => {
    const before = snapshot(database);
    await stop();
    await start();
    assert.equal((await call(`/exames/${examId}`)).status, 401);
    admin = await session('admin');
    clinic = await session('ekovet');
    assert.deepEqual(snapshot(database), before);
    for (const file of files) {
      const response = await call('/arquivos/' + file.id, { cookie: clinic });
      assert.equal(response.status, 200);
      assert.deepEqual(response.bytes, file.tipo === 'application/pdf' ? pdf : image);
    }
    await assert.rejects(access(join(sandbox, 'data')));
  });

  await t.test('backup consistente inclui WAL e restauração em novo banco recupera exames e bytes por HTTP', async () => {
    const receive = () => call(`/exames/${examId}/conferir-financeiro`, {
      method: 'POST', body: new URLSearchParams({
        revisao: String(database.prepare('SELECT financeiro_revisao FROM exames WHERE id = ?').get(examId).financeiro_revisao),
        data_exame: '2034-05-10', valor: '25,00', situacao: 'recebido', forma: 'debito', operacao: randomUUID()
      })
    });
    assert.equal((await receive()).status, 303);
    const receipt = database.prepare('SELECT baixa_id FROM exames WHERE id = ?').get(examId).baixa_id;
    assert.equal((await call(`/exames/${examId}/desfazer-baixa`, {
      method: 'POST', body: new URLSearchParams({ baixa_id: receipt, revisao: String(database.prepare('SELECT financeiro_revisao FROM exames WHERE id=?').get(examId).financeiro_revisao), motivo: 'Correção fictícia antes do backup' })
    })).status, 303);
    assert.equal((await receive()).status, 303);
    assert.equal(database.prepare('SELECT count(*) AS n FROM correcoes_baixa').get().n, 1);
    database.exec('PRAGMA journal_mode = WAL');
    database.prepare('UPDATE exames SET motivo = ? WHERE id = ?').run('Conteúdo fictício confirmado no WAL', examId);
    const before = snapshot(database);
    const backup = join(sandbox, 'backups', 'piloto-ficticio.sqlite');
    const copy = await command([script, 'backup', databasePath, backup]);
    assert.equal(copy.code, 0, copy.stderr);
    const restoredDisk = join(sandbox, 'disco-restaurado');
    const restoredPath = join(restoredDisk, 'restaurado.sqlite');
    const restored = await command([script, 'restaurar', backup, restoredPath]);
    assert.equal(restored.code, 0, restored.stderr);
    const restoredDatabase = new DatabaseSync(restoredPath);
    try {
      assert.deepEqual(snapshot(restoredDatabase), before);
      assert.equal(restoredDatabase.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { restoredDatabase.close(); }
    assert.notEqual(restoredPath, databasePath);
    assert.deepEqual(snapshot(database), before);
    const backupBytes = await readFile(backup);
    assert.notEqual((await command([script, 'backup', databasePath, backup])).code, 0);
    assert.deepEqual(await readFile(backup), backupBytes);
    assert.notEqual((await command([script, 'restaurar', backup, databasePath])).code, 0);
    assert.deepEqual(snapshot(database), before);
    const corrupt = join(sandbox, 'backup-invalido.sqlite');
    const invalidDestination = join(restoredDisk, 'nao-restaurado.sqlite');
    await writeFile(corrupt, 'Isto não é um banco SQLite; conteúdo fictício.');
    assert.notEqual((await command([script, 'restaurar', corrupt, invalidDestination])).code, 0);
    await assert.rejects(access(invalidDestination));
    assert.deepEqual(snapshot(database), before);
    await stop();
    await start({ VET_PERSISTENT_DIR: restoredDisk, VET_DB_PATH: restoredPath });
    admin = await session('admin');
    clinic = await session('ekovet');
    const chart = await call(`/exames/${examId}`, { cookie: clinic });
    assert.equal(chart.status, 200);
    assert.ok(chart.text.includes('Conteúdo fictício confirmado no WAL'));
    const finance = await call('/financeiro?clinica=ekovet&mes=2034-05');
    assert.equal(finance.status, 200);
    assert.match(finance.text, /Recebido:<\/strong> R\$\s25,00/);
    for (const file of files) {
      const response = await call('/arquivos/' + file.id, { cookie: clinic });
      assert.equal(response.status, 200);
      assert.deepEqual(response.bytes, file.tipo === 'application/pdf' ? pdf : image);
    }
    assert.equal((await call(`/exames/${otherId}`, { cookie: clinic })).status, 404);
    const foreignFile = database.prepare('SELECT id FROM arquivos WHERE exame = ? LIMIT 1').get(otherId).id;
    assert.equal((await call('/arquivos/' + foreignFile, { cookie: clinic })).status, 404);
  });

  await t.test('sessões expiram em oito horas e logout invalida o cookie no servidor', async () => {
    const previous = admin;
    await tick(8 * 60 * 60 * 1000 + 1);
    assert.equal((await call('/financeiro', { cookie: previous })).status, 401);
    admin = await session('admin');
    assert.notEqual(admin, previous);
    const logout = await call('/sair', { method: 'POST' });
    assert.equal(logout.status, 303);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
    assert.match(logout.headers.get('set-cookie'), /Secure/);
    assert.equal((await call('/financeiro')).status, 401);
  });

  await t.test('limite de tentativas bloqueia a conta por quinze minutos e depois permite novo acesso', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await login('admin', 'Senha-Invalida-Ficticia')).status, 401);
    assert.equal((await login('admin')).status, 429);
    assert.equal((await login('ekovet')).status, 303);
    await tick(15 * 60 * 1000 + 1);
    assert.equal((await login('admin')).status, 303);
  });

  await t.test('gerador cria credenciais independentes com salt aleatório e sem argumentos de senha', async () => {
    const first = await command([script, 'credencial']);
    const second = await command([script, 'credencial']);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    const generated = [first, second].map(result => ({
      password: result.stdout.match(/autorizada\): (\S+)/)?.[1],
      hash: result.stdout.match(/serviço\): (\S+)/)?.[1]
    }));
    for (const value of generated) {
      assert.equal(value.password?.length, 32);
      assert.ok(await verifyPassword(value.password, value.hash));
      assert.ok(!await verifyPassword('teste-vet-2027', value.hash));
    }
    assert.notEqual(generated[0].password, generated[1].password);
    assert.notEqual(generated[0].hash, generated[1].hash);
    assert.notEqual((await command([script, 'credencial', 'senha-em-argumento'])).code, 0);
  });
  t.diagnostic(`Runtime ${process.version}; contas extras nunca foram habilitadas no piloto; bancos e anexos somente fictícios.`);
});
