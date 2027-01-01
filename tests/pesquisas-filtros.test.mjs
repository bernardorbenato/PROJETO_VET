import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vet-busca-'));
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
    ...(data && { method: 'POST', body: new URLSearchParams(data) })
  });
  async function login(conta) {
    const response = await call('/entrar', { conta, senha: 'teste-vet-2027' }, '');
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie').split(';')[0];
  }
  admin = await login('admin');
  const post = async (path, data) => {
    const response = await call(path, data);
    assert.equal(response.status, 303);
  };
  await post('/tutores', { nome: 'Márcia Oliveira', telefone: '(00) 00000-1234' });
  await post('/tutores', { nome: 'João Lima', telefone: '00000005678' });
  const orders = [
    ['Pérola',1,'Ultrassom','ekovet'], ['Sol',1,'Raio-X','outra-clinica'],
    ['Lua',1,'Ultrassom','vet-autonomo'], ['Pérola',2,'Ultrassom','ekovet'],
    ['Cristal',1,'Raio-X','ekovet'], ['Mel',2,'Ultrassom','outra-clinica']
  ];
  for (const [nome, tutor_id, tipo, solicitante] of orders) {
    await post('/exames', { nome, tutor_id, tipo, solicitante, motivo: 'Fictício' });
  }
  db.exec('UPDATE exames SET publicado = 1 WHERE id IN (1,2,3,6)');
  await post('/animais/2/situacao', { acao: 'arquivar', revisao: 0 });
  await post('/animais/3/situacao', { acao: 'falecimento', revisao: 0, confirmar: 'sim' });
  const html = async (path, cookie) => {
    const response = await call(path, null, cookie);
    assert.equal(response.status, 200, path);
    return response.text();
  };
  return { call, db, html, login };
}

const petIds = html => [...html.matchAll(/<h2><a href="\/animais\/(\d+)"/g)].map(m => Number(m[1]));
const examIds = html => [...html.matchAll(/href="\/exames\/(\d+)"/g)].map(m => Number(m[1]));

test('Busca parcial por pet e tutor normaliza acentos, caixa e espaços sem unir homônimos', async t => {
  const { html, db } = await setup(t);
  assert.deepEqual(petIds(await html('/animais?busca=pErO')), [1,4]);
  assert.deepEqual(petIds(await html('/animais?busca=MARCIA+++oli')), [5,1]);
  const tutor = await html('/tutores?busca=JOA%CC%83O');
  assert.match(tutor, /João Lima/);
  assert.doesNotMatch(tutor, /Márcia/);
  assert.deepEqual(petIds(await html('/animais?busca=+++')), [5,6,1,4]);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7);
});

test('Telefone parcial com e sem máscara, sem coincidências numéricas para texto misto', async t => {
  const { html } = await setup(t);
  for (const value of ['000001234','(00) 00000-1234','00.1234']) {
    const query = '?busca=' + encodeURIComponent(value);
    assert.deepEqual(petIds(await html('/animais' + query)), [5,1]);
    assert.match(await html('/tutores' + query), /Márcia/);
  }
  assert.match(await html('/tutores?busca=00-5678'), /João/);
  for (const value of ['Bia 1234','Sol 5678','---','%','_',"' OR 1=1 --",'<img src=x>']) {
    const query = '?busca=' + encodeURIComponent(value);
    assert.deepEqual(petIds(await html('/animais' + query)), []);
    const tutors = await html('/tutores' + query);
    assert.match(tutors, /Nenhum tutor encontrado/);
    assert.doesNotMatch(tutors, /<img src=x>|class="tutor-row"/);
  }
});

test('Trocar a aba preserva a busca e limpar mantém a situação selecionada', async t => {
  const { html } = await setup(t);
  for (const [state, ids] of [['ativo',[5,1]],['arquivado',[2]],['falecido',[3]]]) {
    const page = await html('/animais?situacao=' + state + '&busca=marcia');
    assert.deepEqual(petIds(page), ids);
    assert.ok(page.includes('situacao=' + state + '&amp;busca=marcia" aria-current="page"'));
    assert.ok(page.includes('href="/animais?situacao=' + state + '">Limpar busca'));
    assert.equal((page.match(/&amp;busca=marcia/g) || []).length, 3);
  }
  assert.match(await html('/animais?situacao=arquivado&busca=Lua'), /Nenhum pet encontrado nesta aba/);
  assert.match(await html('/tutores?busca=Semresultado'), /href="\/tutores">Limpar busca/);
});

test('Modalidade mantém pendências primeiro e IDs decrescentes em cada grupo', async t => {
  const { html } = await setup(t);
  for (const url of ['/','/?tipo=Todos']) assert.deepEqual(examIds(await html(url)), [5,4,6,3,2,1]);
  assert.deepEqual(examIds(await html('/?tipo=Ultrassom')), [4,6,3,1]);
  assert.deepEqual(examIds(await html('/?tipo=Raio-X')), [5,2]);
});

test('Clínicas e autônomo veem apenas publicados próprios, sem acesso a buscas cadastrais', async t => {
  const { call, login, html } = await setup(t);
  for (const [account, ultrasound, xray] of [['ekovet',[1],[]],['outra-clinica',[6],[2]],['vet-autonomo',[3],[]]]) {
    const cookie = await login(account);
    for (const [type, ids] of [['Ultrassom', ultrasound], ['Raio-X', xray], ['Todos', [...ultrasound,...xray]]]) {
      const page = await html('/?tipo=' + type, cookie);
      assert.deepEqual(examIds(page), ids);
      assert.doesNotMatch(page, /Aguardando laudo|Cristal/);
      if (!ids.length) assert.match(page, /Nenhum exame de Raio-X encontrado.*Limpar filtro/);
    }
    for (const path of ['/animais?busca=marcia','/tutores?busca=1234','/animais?situacao=errada']) {
      assert.equal((await call(path, null, cookie)).status, 404);
      assert.equal((await call(path, null, '')).status, 401);
    }
  }
  assert.deepEqual(examIds(await html('/?tipo=Todos', '')), []);
});

test('Parâmetros desconhecidos, duplicados, inválidos ou extensos são recusados', async t => {
  const { call } = await setup(t);
  for (const path of ['/?tipo=Raio-X&tipo=Todos','/?tipo=','/?tipo=Outro','/?solicitante=ekovet',
    '/animais?situacao=outro','/animais?situacao=ativo&situacao=ativo','/animais?busca=a&busca=b',
    '/tutores?busca=%00','/tutores?busca=%0A','/tutores?busca=' + 'x'.repeat(101),'/tutores?tipo=Todos']) {
    assert.equal((await call(path)).status, 400, path);
  }
});
