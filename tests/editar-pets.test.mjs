import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const edit = '/animais/1/editar';
const original = { nome: 'Sol', revisao: '0', especie: '', raca: '', sexo: '', nascimento: '', idade: '', unidade: '', referencia: '' };
const changed = { ...original, nome: 'Cristal', especie: 'Felina', raca: 'Siamês', sexo: 'Fêmea', nascimento: '2024-02-29' };

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vet-editar-'));
  await mkdir(join(dir, 'scripts'));
  for (const file of ['server.mjs', 'scripts/piloto.mjs']) {
    await copyFile(new URL('../' + file, import.meta.url), join(dir, file));
  }
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VET_|RENDER|NODE_ENV$|PORT$)/i.test(k)));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, VET_MODE: 'demo', VET_TEST_HOST: '127.0.0.1', VET_TEST_PORT: String(port) }
  });
  let db, admin;
  t.after(async () => {
    db?.close();
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) });
  db = new DatabaseSync(join(dir, 'data', 'teste.sqlite'));
  const base = 'http://127.0.0.1:' + port;
  const call = (path, data, cookie = admin) => fetch(base + path, {
    redirect: 'manual', headers: { Cookie: cookie, Origin: base },
    ...(data && { method: 'POST', body: data instanceof FormData ? data : new URLSearchParams(data) })
  });
  async function login(conta) {
    const response = await call('/entrar', { conta, senha: 'teste-vet-2027' }, '');
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie').split(';')[0];
  }
  admin = await login('admin');
  const rows = table => db.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all();
  const snapshot = () => ['tutores','animais','exames','exame_identificacao','arquivos','correcoes_baixa','animal_detalhes'].map(rows);
  const post = async (path, data) => {
    const response = await call(path, data);
    assert.equal(response.status, 303);
    return response.headers.get('location');
  };
  await post('/tutores', { nome: 'Elizabeth', telefone: '00000000001' });
  await post('/exames', { nome: 'Sol', tutor_id: 1, tipo: 'Ultrassom', motivo: 'Fictício', solicitante: 'ekovet' });
  await post('/exames', { nome: 'Cristal', tutor_id: 1, tipo: 'Raio-X', motivo: 'Fictício' });
  return { call, db, post, login, rows, snapshot };
}

test('Ficha, edição, homônimos e cadastro rápido preservam tutor, histórico, anexos e baixa', async t => {
  const { db, call, post, snapshot, rows } = await setup(t);
  assert.match(await (await call('/animais/1')).text(), /href="\/animais\/1\/editar">Editar cadastro/);
  const html = await (await call(edit)).text();
  assert.match(html, /name="nome"[^>]*value="Sol"/);
  assert.match(html, /href="\/animais\/1">Cancelar/);
  const files = new FormData();
  const pdf = await readFile(new URL('../amostras/laudo-ficticio.pdf', import.meta.url));
  files.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'teste.pdf');
  files.append('imagens', new Blob(['fictícia'], { type: 'image/png' }), 'teste.png');
  await post('/exames/1/publicar', files);
  db.exec("UPDATE exames SET valor_centavos=12345, financeiro_situacao='recebido', data_exame='2026-01-01', baixado_em='2026-01-02', baixa_id='teste' WHERE id=1");
  const before = snapshot();
  const page = await (await call(await post(edit, changed))).text();
  assert.match(page, /Cadastro atualizado com sucesso/);
  assert.match(page, /Felina.*Siamês.*Fêmea.*29\/02\/2024/s);
  assert.deepEqual(rows('animais').map(a => ({ ...a })), before[1].map(a =>
    a.id === 1 ? { ...a, nome: 'Cristal', cadastro_revisao: 1 } : { ...a }));
  assert.deepEqual(rows('tutores'), before[0]);
  assert.deepEqual(snapshot().slice(2, 6), before.slice(2, 6));
  assert.match(await (await call(edit)).text(), /selected>Fêmea.*value="2024-02-29"/s);
  await post('/exames', { animal: 1, tipo: 'Raio-X', motivo: 'Novo' });
  assert.deepEqual(rows('exame_identificacao').map(i => i.animal_nome), ['Sol','Cristal','Cristal']);
});

test('Dados desconhecidos, idade zero, troca de modalidade e salvamento sem alterações', async t => {
  const { call, post, rows } = await setup(t);
  assert.match(await (await call(await post(edit, original))).text(), /Nenhuma alteração necessária/);
  assert.deepEqual(rows('animal_detalhes'), []);
  const estimate = { ...original, idade: '0', unidade: 'dias', referencia: '2024-02-29' };
  assert.match(await (await call(await post(edit, estimate))).text(), /0 dias em 29\/02\/2024/);
  assert.equal(rows('animal_detalhes')[0].nascimento, null);
  assert.equal((await call(edit, { nome: 'Lua', revisao: '1' })).status, 400);
  await post(edit, { ...estimate, revisao: '1' });
  assert.equal(rows('animais')[0].cadastro_revisao, 1);
  await post(edit, { ...changed, revisao: '1' });
  assert.equal(rows('animal_detalhes')[0].idade, null);
  await post(edit, { ...original, revisao: '2' });
  assert.deepEqual(Object.values(rows('animal_detalhes')[0]).slice(1), Array(7).fill(null));
});

test('Recusa datas inexistentes e futuras, estimativas incompletas, excessos e transferência', async t => {
  const { call, snapshot } = await setup(t);
  const before = snapshot();
  const estimate = { nascimento: '', idade: '2', unidade: 'anos', referencia: '2024-02-29' };
  for (const extra of [
    { nascimento: '1900-02-29' }, { nascimento: '2023-02-29' }, { nascimento: '2024-04-31' },
    { nascimento: '9999-01-01' }, { ...estimate, referencia: '9999-12-31' },
    { ...estimate, referencia: '2025-02-29' }, { ...estimate, nascimento: '2020-01-01' },
    { ...estimate, idade: '-1' }, { ...estimate, idade: '1.5' }, { ...estimate, idade: '9007199254740992' },
    { ...estimate, unidade: 'horas' }, { ...estimate, referencia: '' }, { ...estimate, idade: '' },
    { tutor_id: 2 }, { sexo: 'x' }, { nome: ' ' }, { nome: 'x'.repeat(101) },
    { especie: 'x'.repeat(61) }, { raca: 'x'.repeat(101) }, { nome: 'a\nb' }
  ]) {
    const response = await call(edit, { ...changed, ...extra });
    assert.equal(response.status, 400);
    const html = await response.text();
    assert.match(html, /role="alert"/);
    assert.ok(html.includes('value="' + (extra.raca ?? changed.raca) + '"'));
  }
  assert.equal((await call(edit, [...Object.entries(changed), ['nome','Outro']])).status, 400);
  assert.deepEqual(snapshot(), before);
});

test('Duas sessões concorrentes salvam uma só edição e oferecem recarga', async t => {
  const { login, call, rows } = await setup(t);
  const other = await login('admin');
  const results = await Promise.all([call(edit, changed), call(edit, { ...changed, nome: 'Lua' }, other)]);
  assert.deepEqual(results.map(r => r.status).sort(), [303,409]);
  assert.match(await results.find(r => r.status === 409).text(), /Recarregar cadastro atualizado/);
  assert.equal(rows('animais')[0].cadastro_revisao, 1);
  assert.equal(rows('animal_detalhes').length, 1);
  for (const revisao of ['', '-1', '0', '1.0', '9007199254740992']) {
    assert.equal((await call(edit, { ...changed, revisao })).status, 409);
  }
});

test('Falha nos detalhes reverte nome e revisão', async t => {
  const { db, snapshot, call } = await setup(t);
  const before = snapshot();
  db.exec("CREATE TRIGGER falha BEFORE INSERT ON animal_detalhes BEGIN SELECT RAISE(ABORT,'falha'); END");
  assert.equal((await call(edit, changed)).status, 500);
  assert.deepEqual(snapshot(), before);
});

test('Somente a veterinária acessa a edição por GET e POST', async t => {
  const { call, login, snapshot } = await setup(t);
  const before = snapshot();
  for (const account of ['', 'ekovet', 'outra-clinica', 'vet-autonomo']) {
    const cookie = account ? await login(account) : '';
    for (const body of [null, changed]) assert.equal((await call(edit, body, cookie)).status, account ? 404 : 401);
  }
  for (const body of [null, changed]) assert.equal((await call('/animais/999/editar', body)).status, 404);
  assert.deepEqual(snapshot(), before);
});
