import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('Pets e tutores por HTTP em banco fictício', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vet-pets-'));
  let server, db, base, admin;
  async function stop() {
    db?.close();
    db = undefined;
    if (server && server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'close');
      server.kill();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, 'scripts'));
  for (const file of ['server.mjs', 'scripts/piloto.mjs']) {
    await copyFile(new URL('../' + file, import.meta.url), join(dir, file));
  }

  async function call(path, body = null, status = 200, cookie = admin) {
    const response = await fetch(base + path, {
      redirect: 'manual', headers: { Cookie: cookie, Origin: base },
      ...(body ? { method: 'POST', body: new URLSearchParams(body) } : {})
    });
    const html = await response.text();
    assert.equal(response.status, status, path + ' ' + html.slice(-350));
    return { html, location: response.headers.get('location'), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = async conta => (await call('/entrar', { conta, senha: 'teste-vet-2027' }, 303, '')).cookie;
  const html = async path => (await call(path)).html;
  const post = async (path, body) => (await call(path, body, 303)).location;
  const list = table => db.prepare('SELECT * FROM ' + table + ' ORDER BY id').all();
  const snapshot = () => ['tutores', 'animais', 'exames', 'arquivos', 'correcoes_baixa'].map(list);
  const key = async (suffix = '') => (await html('/animais/novo' + suffix)).match(/name="operacao" value="([^"]+)"/)[1];
  const pet = async (nome, id = 1, suffix = '') => ({ nome, tutor_id: id, operacao: await key(suffix) });
  const exam = { tipo: 'Ultrassom', motivo: 'Exame fictício', solicitante: 'ekovet' };

  async function start() {
    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise(done => socket.close(done));
    base = 'http://127.0.0.1:' + port;
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VET_|RENDER|NODE_ENV$|PORT$)/i.test(name)));
    server = spawn(process.execPath, ['server.mjs'], {
      cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, VET_MODE: 'demo', VET_TEST_HOST: '127.0.0.1', VET_TEST_PORT: String(port) }
    });
    server.stderr.on('data', chunk => {
      if (!chunk.toString().includes('falha fictícia')) t.diagnostic(chunk.toString());
    });
    const signal = AbortSignal.timeout(10000);
    await Promise.race([once(server.stdout, 'data', { signal }),
      once(server, 'exit', { signal }).then(() => assert.fail('Servidor não iniciou'))]);
    admin = await login('admin');
    db = new DatabaseSync(join(dir, 'data', 'teste.sqlite'));
  }
  await start();

  await t.test('estados vazios, cadastro e pesquisa da tutora sem animais', async () => {
    assert.match(await html('/'), />Exames<\/a>.*>Pets<\/a>.*>Tutores<\/a>.*>Financeiro<\/a>/s);
    assert.match(await html('/animais'), /href="\/animais\/novo">Novo pet/);
    assert.match(await html('/animais/novo'), /Cadastrar tutor/);
    assert.equal(await post('/tutores', { nome: 'Elizabeth', telefone: '00000000001' }), '/tutores/1');
    assert.match(await html('/tutores/1'), /Nenhum animal cadastrado/);
    for (const busca of ['eliza', '00000000001']) assert.match(await html('/tutores?busca=' + busca), /Elizabeth/);
  });

  await t.test('Sol e Cristal pela ficha da mesma tutora sem gerar exames ou valores', async () => {
    const original = list('tutores');
    assert.doesNotMatch(await html('/animais/novo?tutor=1'), /name="telefone"/);
    for (const nome of ['Sol', 'Cristal']) await post('/animais', await pet(nome, 1, '?tutor=1'));
    assert.deepEqual(list('tutores'), original);
    assert.equal(original.length, 1);
    assert.deepEqual(list('animais').map(a => [a.id, a.nome, a.tutor_id, a.tutor, a.telefone]),
      [[1, 'Sol', 1, 'Elizabeth', '00000000001'], [2, 'Cristal', 1, 'Elizabeth', '00000000001']]);
    for (const table of ['exames', 'arquivos', 'correcoes_baixa']) assert.equal(list(table).length, 0);
    assert.match(await html('/tutores/1'), /Cristal · #2.*Sol · #1/s);
    assert.match(await html('/animais/1'), /Nenhum exame registrado/);
  });

  await t.test('históricos independentes e seleção do animal pelo ID', async () => {
    assert.equal(await post('/exames', { ...exam, animal: 1, tutor_id: 1 }), '/exames/1');
    assert.equal(await post('/exames', { ...exam, animal: 2, tipo: 'Raio-X' }), '/exames/2');
    const sol = await html('/animais/1'), cristal = await html('/animais/2');
    assert.match(sol, /Ultrassom/);
    assert.doesNotMatch(sol, /Raio-X/);
    assert.match(cristal, /Raio-X/);
    assert.doesNotMatch(cristal, /Ultrassom/);
    assert.match(await html('/novo?animal=2&tutor=1'), /value="2" selected>#2 · Cristal/);
  });

  await t.test('aba Pets permite homônimos sob o mesmo tutor e outro tutor', async () => {
    await post('/tutores', { nome: 'Fernando', telefone: '00000000002' });
    assert.equal(await post('/animais', await pet('Sol')), '/animais/3');
    assert.equal(await post('/animais', await pet('Sol', 2)), '/animais/4');
    assert.match(await html('/novo'), /#1 · Sol · Elizabeth.*#3 · Sol · Elizabeth.*#4 · Sol · Fernando/s);
    assert.match(await html('/animais'), /Cristal.*#2.*Sol.*#1.*Sol.*#3.*Sol.*#4/s);
    assert.doesNotMatch(await html('/novo?tutor=1'), /Fernando/);
    assert.match(await html('/animais/3'), /Nenhum exame registrado/);
    await post('/exames', { ...exam, animal: 3, tipo: 'Raio-X' });
    assert.doesNotMatch(await html('/animais/1'), /Raio-X/);
    assert.doesNotMatch(await html('/animais/3'), /Ultrassom/);
  });

  await t.test('nomes inválidos, parâmetros repetidos, inexistentes e vínculos conflitantes sem gravações', async () => {
    const before = snapshot();
    const form = await pet('Mimo', 1, '?tutor=1');
    for (const nome of ['', '   ', 'a'.repeat(101)]) await call('/animais', { ...form, nome }, 400);
    for (const tutor_id of ['-1', '1x', '0', '1.0', '2', '']) await call('/animais', { ...form, tutor_id }, 400);
    await call('/animais', [...Object.entries(form), ['tutor_id', '1']], 400);
    await call('/animais', await pet('Inexistente', 999), 404);
    for (const path of ['/animais/novo?tutor=1&tutor=1', '/novo?animal=1&animal=2', '/novo?tutor=2&animal=1',
      '/novo?tutor=0', '/novo?animal=abc', '/animais/novo?tutor=']) await call(path, null, 400);
    for (const path of ['/animais/999', '/novo?animal=999', '/animais/novo?tutor=999']) await call(path, null, 404);
    await call('/exames', { ...exam, animal: 1, tutor_id: 2 }, 400);
    await call('/exames', { ...exam, animal: 1, tutor: 'Fernando' }, 400);
    await call('/exames', [...Object.entries(exam), ['animal', '1'], ['animal', '2']], 400);
    await call('/exames', { ...exam, animal: 999 }, 404);
    await call('/tutores', { nome: 'Teste', telefone: '0'.repeat(31) }, 400);
    assert.deepEqual(snapshot(), before);
  });

  await t.test('reenvio simultâneo, atualização e repetição não duplicam o pet', async () => {
    const data = await pet('Lua');
    const create = () => post('/animais', data);
    assert.deepEqual(await Promise.all([create(), create()]), ['/animais/5', '/animais/5']);
    await html('/animais/5');
    await html('/animais/5');
    assert.equal(await create(), '/animais/5');
    await call('/animais', { ...data, nome: 'Outro' }, 409);
    assert.equal(list('animais').length, 5);
    assert.equal(await post('/animais', await pet('Lua')), '/animais/6');
  });

  await t.test('dados válidos e texto escapado ao corrigir erros', async () => {
    const form = await pet('<Luna>', 999);
    assert.match((await call('/animais', form, 404)).html, /value="&lt;Luna&gt;"/);
    assert.match((await call('/animais', { ...form, tutor_id: 1, nome: ' ' }, 400)).html, /value="1" selected/);
    assert.match((await call('/exames', { ...exam, animal: 1, motivo: '' }, 400)).html, /value="1" selected/);
    assert.match((await call('/tutores', { nome: 'Teste', telefone: '' }, 400)).html, /value="Teste"/);
  });

  await t.test('cadastro rápido livre e pela ficha do tutor, com rollback em falha', async () => {
    await post('/exames', { ...exam, nome: 'Lili', tutor_id: 1 });
    await post('/exames', { ...exam, nome: 'Max', tutor: 'Elizabeth', telefone: '00000000001' });
    assert.equal(list('tutores').length, 2);
    assert.deepEqual(list('animais').slice(-2).map(a => a.tutor_id), [1, 1]);
    const before = snapshot();
    db.exec("CREATE TRIGGER falha BEFORE INSERT ON exames BEGIN SELECT RAISE(FAIL, 'falha fictícia'); END;");
    try {
      await call('/exames', { ...exam, nome: 'Tico', tutor: 'Teste', telefone: '00000000003' }, 500);
      assert.deepEqual(snapshot(), before);
    } finally {
      db.exec('DROP TRIGGER falha');
    }
  });

  await t.test('rotas administrativas protegidas por perfil e operação limitada à sessão', async () => {
    const before = snapshot(), form = await pet('Mimo');
    for (const cookie of ['', await login('ekovet'), await login('outra-clinica'), await login('vet-autonomo')]) {
      const status = cookie ? 404 : 401;
      for (const path of ['/animais', '/animais/novo', '/animais/novo?tutor=1', '/animais/1', '/tutores/1', '/novo?animal=1']) {
        await call(path, null, status, cookie);
      }
      await call('/animais', form, status, cookie);
      await call('/exames', { ...exam, animal: 1 }, status, cookie);
      if (cookie) assert.doesNotMatch((await call('/', null, 200, cookie)).html, /href="\/animais"/);
    }
    await call('/animais', form, 409, await login('admin'));
    assert.deepEqual(snapshot(), before);
  });

  await t.test('operação expirada não gera novo registro e ordenação respeita acentos', async () => {
    const expired = await pet('Ágata');
    await post('/animais', expired);
    const before = snapshot();
    for (let i = 0; i < 64; i++) await key('?tutor=1');
    await call('/animais', expired, 409);
    assert.deepEqual(snapshot(), before);
    assert.match(await html('/animais'), /Ágata.*Cristal/s);
  });

  await t.test('reinício preserva os cadastros e os históricos', async () => {
    const before = snapshot();
    await stop();
    await start();
    assert.deepEqual(snapshot(), before);
    assert.match(await html('/animais/1'), /Ultrassom/);
    assert.match(await html('/animais/2'), /Raio-X/);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  });
});
