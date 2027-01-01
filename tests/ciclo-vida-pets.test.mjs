import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const path = '/animais/1/situacao';
const history = 'animal_situacao_historico';
const archive = { acao: 'arquivar', revisao: 0 };
const death = { acao: 'falecimento', revisao: 0, confirmar: 'sim' };
const order = { animal: 1, tipo: 'Raio-X', motivo: 'Novo' };

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vet-ciclo-'));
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
  const post = async (path, data) => {
    const response = await call(path, data);
    assert.equal(response.status, 303);
    return response.headers.get('location');
  };
  await post('/tutores', { nome: 'Elizabeth', telefone: '00000000001' });
  await post('/exames', { nome: 'Sol', tutor_id: 1, tipo: 'Ultrassom', motivo: 'Fictício', solicitante: 'ekovet' });
  await post('/exames', { nome: 'Cristal', tutor_id: 1, tipo: 'Raio-X', motivo: 'Fictício' });
  return { call, db, post, login, rows };
}

test('Arquivar, registrar falecimento, corrigir para arquivado e reativar mantém os vínculos', async t => {
  const { call, post, rows, db } = await setup(t);
  const html = async path => (await call(path)).text();
  const original = rows('animais')[0];
  assert.match(await html('/animais'), /Ativos.*Arquivados.*Obituário.*Sol/s);
  await post(path, archive);
  assert.doesNotMatch(await html('/animais'), /Sol/);
  assert.match(await html('/animais?situacao=arquivado'), /Sol/);
  assert.match(await html('/tutores/1'), /Cristal · #2.*Ativo.*Sol · #1.*Arquivado/s);
  assert.doesNotMatch(await html('/animais/1'), /Registrar exame/);
  assert.match(await html(path + '?acao=falecimento'), /name="confirmar" value="sim" required/);
  await post(path, { ...death, revisao: 1, data: '2024-02-29', observacao: '<teste>' });
  assert.match(await html('/animais?situacao=falecido'), /Sol/);
  assert.match(await html('/animais/1'), /29\/02\/2024.*&lt;teste&gt;/s);
  const first = rows(history);
  await post(path, { acao: 'corrigir', revisao: 2, justificativa: 'Pet homônimo' });
  assert.match(await html('/animais?situacao=arquivado'), /Sol/);
  await post(path, { acao: 'reativar', revisao: 3 });
  assert.deepEqual(rows(history).slice(0, 2), first);
  assert.deepEqual(rows(history).map(e => e.nova), ['arquivado','falecido','arquivado','ativo']);
  assert.equal(rows(history)[2].justificativa, 'Pet homônimo');
  for (const event of rows(history)) {
    assert.equal(event.responsavel, 'admin');
    assert.match(event.registrado_em, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  }
  assert.deepEqual({ ...rows('animais')[0] }, { ...original, cadastro_revisao: 4 });
  assert.throws(() => db.exec("UPDATE animal_situacao_historico SET responsavel='outro'"), /somente para inclusão/);
  assert.throws(() => db.exec('DELETE FROM animal_situacao_historico'), /somente para inclusão/);
  await post('/exames', order);
  assert.equal(rows('exames').length, 3);
});

test('Falecimento de ativo exige confirmação, datas reais e correção justificada', async t => {
  const { call, post, rows } = await setup(t);
  for (const data of [{ confirmar: '' }, { data: '2025-02-29' }, { data: '9999-12-31' },
    { observacao: 'x'.repeat(501) }, { responsavel: 'outra' }, { nova: 'ativo' }]) {
    assert.equal((await call(path, { ...death, ...data })).status, 400);
  }
  assert.equal((await call(path, [...Object.entries(death), ['confirmar','sim']])).status, 400);
  assert.deepEqual(rows(history), []);
  await post(path, death);
  assert.equal(rows(history)[0].data_falecimento, null);
  assert.equal(rows(history)[0].observacao, null);
  for (const justificativa of ['', ' ', 'a'.repeat(501)]) {
    assert.equal((await call(path, { acao: 'corrigir', revisao: 1, justificativa })).status, 400);
  }
  for (const acao of ['arquivar','reativar','falecimento']) {
    assert.equal((await call(path, { acao, revisao: 1 })).status, 409);
  }
  await post(path, { acao: 'corrigir', revisao: 1, justificativa: 'Engano' });
  assert.equal(rows(history)[1].nova, 'ativo');
});

test('Reenvios, duas sessões e edição cadastral antiga não duplicam nem sobrescrevem eventos', async t => {
  const { call, rows, login, post } = await setup(t);
  const other = await login('admin');
  const responses = await Promise.all([call(path, archive), call(path, archive, other)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [303,409]);
  assert.equal((await call(path, archive)).status, 409);
  assert.equal((await call(path, { ...archive, revisao: 1 })).status, 409);
  assert.equal((await call('/animais/1/editar', { nome: 'Lua', revisao: 0 })).status, 409);
  assert.equal(rows(history).length, 1);
  await post(path, { acao: 'reativar', revisao: 1 });
  assert.equal((await call(path, archive)).status, 409);
  const race = await Promise.all([call(path, { ...archive, revisao: 2 }), call(path, { ...death, revisao: 2 }, other)]);
  assert.deepEqual(race.map(r => r.status).sort(), [303,409]);
  assert.equal(rows(history).length, 3);
  assert.equal(rows('animais')[0].cadastro_revisao, 3);
});

test('Bloqueia novos pedidos por URL e POST, preserva pedidos, publicação, anexos e financeiro', async t => {
  const { call, post, rows, db, login } = await setup(t);
  const identities = rows('exame_identificacao');
  assert.match(await (await call('/novo?animal=1')).text(), /selected>#1 · Sol/);
  for (const data of [archive, { ...death, revisao: 1 }]) {
    await post(path, data);
    for (const url of ['/novo','/novo?tutor=1']) {
      const html = await (await call(url)).text();
      assert.doesNotMatch(html, /#1 · Sol/);
      assert.match(html, /#2 · Cristal/);
    }
    assert.equal((await call('/novo?animal=1')).status, 409);
    assert.equal((await call('/exames', order)).status, 409);
    assert.equal((await call('/exames', { ...order, tutor_id: 1 })).status, 409);
  }
  const pdf = await readFile(new URL('../amostras/laudo-ficticio.pdf', import.meta.url));
  const files = new FormData();
  files.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'teste.pdf');
  files.append('imagens', new Blob(['fictícia'], { type: 'image/png' }), 'teste.png');
  await post('/exames/1/publicar', files);
  db.exec("UPDATE exames SET valor_centavos=12345, financeiro_situacao='recebido', data_exame='2026-01-01', baixado_em='2026-01-02', baixa_id='teste' WHERE id=1");
  const exams = rows('exames');
  const filesBefore = rows('arquivos');
  await post(path, { acao: 'corrigir', revisao: 2, justificativa: 'Correção' });
  assert.deepEqual(rows('exames'), exams);
  assert.deepEqual(rows('arquivos'), filesBefore);
  assert.deepEqual(rows('exame_identificacao'), identities);
  assert.deepEqual(Buffer.from(await (await call('/arquivos/1', null, await login('ekovet'))).arrayBuffer()), pdf);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('Somente a veterinária pode acessar e alterar situações', async t => {
  const { call, login, rows } = await setup(t);
  for (const account of ['', 'ekovet', 'outra-clinica', 'vet-autonomo']) {
    const cookie = account ? await login(account) : '';
    for (const [url,data] of [[path + '?acao=arquivar', null], [path, archive], [path, death], ['/animais?situacao=falecido', null]]) {
      assert.equal((await call(url, data, cookie)).status, account ? 404 : 401);
    }
  }
  assert.deepEqual(rows(history), []);
});

test('Falha ao inserir evento reverte a revisão e mantém a situação ativa', async t => {
  const { db, call, rows } = await setup(t);
  db.exec("CREATE TRIGGER falha BEFORE INSERT ON animal_situacao_historico BEGIN SELECT RAISE(ABORT,'falha'); END");
  assert.equal((await call(path, archive)).status, 500);
  assert.equal(rows('animais')[0].cadastro_revisao, 0);
  assert.deepEqual(rows(history), []);
  assert.equal((await call('/novo?animal=1')).status, 200);
});

test('Pedido concorrente só pode ser gravado antes do arquivamento', async t => {
  const { db, call, login, rows } = await setup(t);
  const other = await login('admin');
  db.exec(`CREATE TABLE sequencia (id INTEGER PRIMARY KEY, evento TEXT);
    CREATE TRIGGER pedido AFTER INSERT ON exames BEGIN INSERT INTO sequencia(evento) VALUES('pedido'); END;
    CREATE TRIGGER arquivo AFTER INSERT ON animal_situacao_historico BEGIN INSERT INTO sequencia(evento) VALUES('arquivo'); END;`);
  const [change, exam] = await Promise.all([call(path, archive), call('/exames', order, other)]);
  assert.equal(change.status, 303);
  assert.ok([303,409].includes(exam.status));
  assert.deepEqual(rows('sequencia').map(row => row.evento), exam.status === 303 ? ['pedido','arquivo'] : ['arquivo']);
  assert.equal((await call('/exames', order, other)).status, 409);
  assert.equal(rows('exames').length, rows('exame_identificacao').length);
});
