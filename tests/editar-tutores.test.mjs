import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const edit = '/tutores/1/editar';
const original = { nome: 'Elizabeth', telefone: '00000000001', revisao: '0' };
const changed = { nome: 'Elizabeth Silva', telefone: '00000000002', revisao: '0' };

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
  const snapshot = () => ['tutores','animais','exames','exame_identificacao','arquivos','correcoes_baixa'].map(rows);
  const post = async (path, data) => {
    const response = await call(path, data);
    assert.equal(response.status, 303);
    return response.headers.get('location');
  };
  await post('/tutores', { nome: original.nome, telefone: original.telefone });
  await post('/exames', { nome: 'Sol', tutor_id: 1, tipo: 'Ultrassom', motivo: 'Fictício', solicitante: 'ekovet' });
  await post('/exames', { nome: 'Cristal', tutor_id: 1, tipo: 'Raio-X', motivo: 'Fictício' });
  return { call, db, post, login, rows, snapshot };
}

test('Ficha administrativa, formulário preenchido, cancelamento e envio sem mudanças', async t => {
  const { call, post, snapshot } = await setup(t);
  const before = snapshot();
  assert.match(await (await call('/tutores/1')).text(), /href="\/tutores\/1\/editar">Editar cadastro/);
  const html = await (await call(edit)).text();
  for (const [key, value] of Object.entries(original)) assert.match(html, new RegExp('name="' + key + '"[^>]*value="' + value + '"'));
  assert.match(html, /href="\/tutores\/1">Cancelar/);
  assert.match(await (await call(await post(edit, original))).text(), /Nenhuma alteração necessária/);
  assert.deepEqual(snapshot(), before);
});

test('Elizabeth Silva mantém Sol, Cristal, nomes históricos, documentos e baixa', async t => {
  const { db, call, post, snapshot, rows, login } = await setup(t);
  const files = new FormData();
  const pdf = await readFile(new URL('../amostras/laudo-ficticio.pdf', import.meta.url));
  files.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'teste.pdf');
  files.append('imagens', new Blob(['fictícia'], { type: 'image/png' }), 'teste.png');
  await post('/exames/1/publicar', files);
  db.exec("UPDATE exames SET valor_centavos=12345, financeiro_situacao='recebido', data_exame='2026-01-01', baixado_em='2026-01-02', baixa_id='teste' WHERE id=1");
  const before = snapshot();
  const page = await (await call(await post(edit, changed))).text();
  assert.match(page, /Cadastro atualizado com sucesso/);
  assert.match(page, /Elizabeth Silva.*00000000002.*Cristal · #2.*Sol · #1/s);
  assert.deepEqual(rows('tutores').map(r => [r.id,r.nome,r.telefone,r.cadastro_revisao]), [[1,changed.nome,changed.telefone,1]]);
  assert.deepEqual(rows('animais').map(a => ({ ...a })), before[1].map(a => ({ ...a, tutor: changed.nome, telefone: changed.telefone })));
  assert.deepEqual(snapshot().slice(2), before.slice(2));
  const clinic = await login('ekovet');
  const chart = await (await call('/exames/1', null, clinic)).text();
  assert.match(chart, /Elizabeth/);
  assert.doesNotMatch(chart, /Elizabeth Silva/);
  assert.deepEqual(Buffer.from(await (await call('/arquivos/1', null, clinic)).arrayBuffer()), pdf);
  await post('/exames', { animal: 1, tipo: 'Raio-X', motivo: 'Novo' });
  assert.deepEqual(rows('exame_identificacao').map(i => i.tutor_nome), ['Elizabeth','Elizabeth',changed.nome]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('Validação sem truncamento, preservação dos campos e recusa de parâmetros indevidos', async t => {
  const { call, snapshot } = await setup(t);
  const before = snapshot();
  for (const extra of [{ nome: '   ' }, { telefone: '' }, { id: 2 }, { tutor_id: 2 }, { nome: 'a\nb' }]) {
    assert.equal((await call(edit, { ...changed, ...extra })).status, 400);
  }
  for (const [key, length] of [['nome',101],['telefone',31]]) {
    const value = '1'.repeat(length);
    const response = await call(edit, { ...changed, [key]: value });
    assert.equal(response.status, 400);
    assert.ok((await response.text()).includes('value="' + value + '"'));
  }
  assert.match(await (await call(edit, { ...changed, nome: '<Sol>', telefone: '' })).text(), /&lt;Sol&gt;/);
  assert.equal((await call(edit, [...Object.entries(original), ['nome','Outro']])).status, 400);
  assert.equal((await call('/tutores/999/editar', changed)).status, 404);
  assert.deepEqual(snapshot(), before);
});

test('Bloqueia par duplicado, permite homônimos, telefone compartilhado e tutor sem animais', async t => {
  const { call, post, snapshot, rows } = await setup(t);
  await post('/tutores', { nome: changed.nome, telefone: changed.telefone });
  const before = snapshot();
  const conflict = await call(edit, changed);
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /Outro tutor.*Recarregar cadastro atualizado/s);
  assert.deepEqual(snapshot(), before);
  await post(edit, { ...original, nome: changed.nome });
  await post('/tutores/2/editar', { ...original, nome: 'Outro' });
  assert.deepEqual(rows('tutores').map(r => r.telefone), [original.telefone,original.telefone]);
});

test('Duas sessões e reenvios não sobrescrevem a revisão mais recente', async t => {
  const { call, login, rows, snapshot } = await setup(t);
  const other = await login('admin');
  const replies = await Promise.all([call(edit, changed), call(edit, { ...changed, nome: 'Outro' }, other)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [303,409]);
  assert.match(await replies.find(r => r.status === 409).text(), /Recarregar cadastro atualizado/);
  assert.equal(rows('tutores')[0].cadastro_revisao, 1);
  const before = snapshot();
  for (const revisao of ['0','-1','','1.0','9007199254740992']) {
    assert.equal((await call(edit, { ...original, revisao })).status, 409);
  }
  assert.deepEqual(snapshot(), before);
});

test('Falha ao atualizar Cristal reverte a tutora e todos os pets', async t => {
  const { db, call, snapshot } = await setup(t);
  const before = snapshot();
  db.exec("CREATE TRIGGER falha BEFORE UPDATE ON animais WHEN OLD.id=2 BEGIN SELECT RAISE(FAIL,'falha fictícia'); END");
  const response = await call(edit, changed);
  assert.equal(response.status, 500);
  assert.match(await response.text(), /Não foi possível salvar/);
  assert.deepEqual(snapshot(), before);
});

test('Acesso por URL direta e gravação restritos à veterinária', async t => {
  const { call, login, snapshot } = await setup(t);
  const before = snapshot();
  for (const account of ['', 'ekovet', 'outra-clinica', 'vet-autonomo']) {
    const cookie = account ? await login(account) : '';
    for (const body of [null,changed]) assert.equal((await call(edit, body, cookie)).status, account ? 404 : 401);
  }
  assert.deepEqual(snapshot(), before);
});
