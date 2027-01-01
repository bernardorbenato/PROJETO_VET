import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hashPassword } from '../scripts/piloto.mjs';

async function setup(t, pilot = false) {
  const dir = await mkdtemp(join(tmpdir(), 'vet-clinicas-'));
  const disk = join(dir, 'data');
  const file = join(disk, 'teste.sqlite');
  const origin = 'https://piloto.example';
  const secret = randomUUID();
  const adminPassword = pilot ? randomUUID() : 'teste-vet-2027';
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VET_|RENDER|NODE_ENV$|PORT$)/i.test(k)));
  let child, db, base, admin, logs = '';
  async function stop() {
    db?.close();
    db = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
    assert.ok(!logs.includes(secret) && !logs.includes('scrypt$'));
  });
  await mkdir(disk);
  await mkdir(join(dir, 'scripts'));
  for (const f of ['server.mjs','scripts/piloto.mjs']) await copyFile(new URL('../' + f, import.meta.url), join(dir, f));
  if (pilot) Object.assign(env, {
    VET_MODE: 'piloto', VET_PUBLIC_ORIGIN: origin, VET_PERSISTENT_DIR: disk, VET_DB_PATH: file,
    VET_CLINIC_NAME: 'Piloto fictício', VET_ADMIN_PASSWORD_HASH: await hashPassword(adminPassword),
    VET_CLINIC_PASSWORD_HASH: await hashPassword(randomUUID())
  });
  else Object.assign(env, { VET_TEST_HOST: '127.0.0.1', VET_MODE: 'demo' });

  async function call(path, data, status = 200, cookie = admin) {
    const response = await fetch(base + path, {
      redirect: 'manual', headers: { Cookie: cookie, Origin: pilot ? origin : base },
      ...(data && { method: 'POST', body: data instanceof FormData ? data : new URLSearchParams(data) })
    });
    assert.ok([].concat(status).includes(response.status), path + ' HTTP ' + response.status);
    const body = await response.text();
    assert.ok(!body.includes(secret) && !body.includes('scrypt$'));
    return { body, status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function start() {
    await stop();
    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = String(socket.address().port);
    await new Promise(resolve => socket.close(resolve));
    base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: dir, windowsHide: true, stdio: ['ignore','pipe','pipe'], env: { ...env, PORT: port, VET_TEST_PORT: port }
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk; });
    await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) });
    db = new DatabaseSync(file);
    admin = (await call('/entrar', { conta: 'admin', senha: adminPassword }, 303, '')).cookie;
  }
  await start();
  const register = (login, extra = {}) => ({ login, nome: 'Clínica ' + login, senha: secret, confirmacao: secret, ...extra });
  const login = async (name, password = secret, status = 303) =>
    (await call('/entrar/clinica', { login: name, senha: password }, status, '')).cookie;
  return { call, register, login, start, get db() { return db; } };
}

for (const pilot of [false, true]) {
  test('Cadastro, sessão, credenciais independentes e reinício em ' + (pilot ? 'piloto' : 'demo'), async t => {
    const s = await setup(t, pilot);
    const { call, register, login } = s;
    await call('/clinicas', register('Alfa'), 303);
    await call('/clinicas', register('Beta'), 303);
    const rows = s.db.prepare('SELECT id, senha_hash FROM clinicas ORDER BY login').all();
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => r.senha_hash.startsWith('scrypt$')));
    assert.ok(rows[0].senha_hash.split('$')[4] !== rows[1].senha_hash.split('$')[4]);
    assert.notEqual(rows[0].id, rows[1].id);
    const cookie = await login('ALFA');
    assert.match((await call('/', null, 200, cookie)).body, /Clínica Alfa/);
    for (const path of ['/','/entrar/clinica']) assert.doesNotMatch((await call(path, null, 200, '')).body, /Alfa|Beta/i);
    for (const path of ['/clinicas','/novo','/financeiro']) assert.match((await call(path)).body, /Clínica Alfa/);
    await call('/entrar', { conta: rows[0].id, senha: 'teste-vet-2027' }, 401, '');
    await login('alfa', 'teste-vet-2027', 401);
    const wrong = await call('/entrar/clinica', { login: 'alfa', senha: 'erro' }, 401, '');
    const unknown = await call('/entrar/clinica', { login: 'desconhecida', senha: 'erro' }, 401, '');
    assert.equal(wrong.body, unknown.body);
    await s.start();
    assert.equal(s.db.prepare("SELECT id FROM clinicas WHERE login='alfa'").get().id, rows[0].id);
    await login('alfa');
    for (let i = 0; i < 5; i++) await login('beta', 'erro', 401);
    await login('beta', undefined, 429);
  });
}

test('Logins reservados, validação, duplicidade concorrente e rollback', async t => {
  const { call, register, db } = await setup(t);
  for (const name of ['ADMIN','ekovet','outra-clinica','vet-autonomo','cli_abc','a','a b']) {
    await call('/clinicas', register(name), 400);
  }
  for (const extra of [{ nome: ' ' }, { id: 'admin' }, { confirmacao: 'outra' }, { senha: 'curta', confirmacao: 'curta' }]) {
    await call('/clinicas', register('alfa', extra), 400);
  }
  const outcomes = await Promise.all(['Alfa','ALFA'].map(name => call('/clinicas', register(name), [303,409])));
  assert.deepEqual(outcomes.map(r => r.status).sort(), [303,409]);
  const id = db.prepare('SELECT id FROM clinicas').get().id;
  await call('/clinicas', register(id), 400);
  db.exec("CREATE TRIGGER falha BEFORE INSERT ON clinicas BEGIN SELECT RAISE(ABORT,'falha'); END");
  await call('/clinicas', register('falhou'), 500);
  assert.equal(db.prepare('SELECT count(*) AS n FROM clinicas').get().n, 1);
  assert.doesNotMatch((await call('/novo')).body, /falhou/);
});

test('Mesmo pet, clínicas distintas: históricos, laudos, arquivos, pedidos e Financeiro', async t => {
  const { call, register, login, db } = await setup(t);
  for (const name of ['alfa','beta']) await call('/clinicas', register(name), 303);
  const [a,b] = db.prepare('SELECT id FROM clinicas ORDER BY login').all().map(r => r.id);
  const cookie = await login('alfa');
  await call('/clinicas', null, 401, '');
  await call('/clinicas', register('gama'), 404, cookie);
  for (const path of ['/clinicas','/novo','/animais','/tutores','/financeiro','/financeiro/pdf']) await call(path, null, 404, cookie);
  const pdf = await readFile(new URL('../amostras/laudo-ficticio.pdf', import.meta.url));
  for (const [index, solicitante] of [b,a,a].entries()) {
    await call('/exames', { ...(index ? { animal: 1 } : { nome: 'Sol', tutor: 'Ana', telefone: '00000000001' }),
      tipo: 'Ultrassom', motivo: index ? 'Próprio' : 'Restrito', solicitante }, 303);
    if (index === 2) continue;
    const data = new FormData();
    data.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'teste.pdf');
    data.append('imagens', new Blob(['imagem'], { type: 'image/png' }), 'teste.png');
    await call('/exames/' + (index + 1) + '/publicar', data, 303);
  }
  for (const id of [1,2,3]) {
    const status = id === 2 ? 200 : 404;
    for (const suffix of ['', '/laudo']) {
      const { body } = await call('/exames/' + id + suffix, null, status, cookie);
      assert.doesNotMatch(body, /Restrito|href="\/exames\/1"/);
    }
    for (const f of db.prepare('SELECT id FROM arquivos WHERE exame=?').all(id)) {
      await call('/arquivos/' + f.id, null, status, cookie);
    }
  }
  await call('/exames/2', null, 404, await login('beta'));
  const list = (await call('/', null, 200, cookie)).body;
  assert.match(list, /href="\/exames\/2"/);
  assert.doesNotMatch(list, /href="\/exames\/[13]"/);
  const finance = (await call('/financeiro?clinica=' + a)).body;
  assert.match(finance, /href="\/exames\/2#financeiro"/);
  assert.doesNotMatch(finance, /href="\/exames\/1#financeiro"/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
