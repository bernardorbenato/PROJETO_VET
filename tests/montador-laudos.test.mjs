import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

async function setup(t) {
  const root = fileURLToPath(new URL('../.cache/', import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'vet-laudo-'));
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
  const post = async (path, data) => {
    const response = await call(path, data);
    assert.equal(response.status, 303);
  };
  await post('/exames', { nome: 'Sol', tutor: 'Elizabeth', telefone: '00000001234', tipo: 'Ultrassom',
    motivo: 'Fictício', solicitante: 'ekovet', veterinario_solicitante: 'Dra. Exemplo' });
  await post('/exames', { nome: 'Cristal', tutor_id: 1, tipo: 'Raio-X', motivo: 'Fictício', solicitante: 'ekovet' });
  const rows = table => db.prepare('SELECT * FROM ' + table).all();
  return { db, call, login, rows };
}

const path = '/exames/1/montador';
const preview = path + '/previa?revisao=1';
const download = path + '/baixar?revisao=1';
const jpg = createCanvas(90, 40).toBuffer('image/jpeg');
const png = createCanvas(40, 90).toBuffer('image/png');
function form(revision, items = []) {
  const data = new FormData();
  data.set('revisao', revision);
  data.set('nome', 'Sol');
  data.set('achados', 'Texto fictício');
  for (const item of items) {
    if (typeof item === 'number') data.append('ordem', item);
    else {
      data.append('ordem', 'nova');
      data.append('imagens', new Blob([item], { type: item === jpg ? 'image/jpeg' : 'image/png' }), 'teste');
    }
  }
  return data;
}

test('Montador exige veterinária também nas rotas diretas e isola cada exame', async t => {
  const { call, login } = await setup(t);
  assert.equal((await call(path, form(0, [jpg]))).status, 204);
  for (const cookie of ['', await login('ekovet'), await login('vet-autonomo')]) {
    for (const url of [path, preview, download, path + '/imagem/1?revisao=1']) {
      assert.equal((await call(url, null, cookie)).status, cookie ? 403 : 401);
    }
    assert.equal((await call(path, form(1), cookie)).status, cookie ? 403 : 401);
  }
  assert.equal((await call('/exames/2/montador', form(0, [1]))).status, 409);
  assert.equal((await call('/exames/999/montador')).status, 404);
});

test('Modelo e identificação histórica, idade na realização e lacunas sem inferência', async t => {
  const { db, call } = await setup(t);
  db.exec(`UPDATE animais SET nome='Atual' WHERE id=1;
    UPDATE tutores SET nome='Atual';
    INSERT INTO animal_detalhes(animal_id,nascimento) VALUES(1,'2020-02-29');
    INSERT INTO animal_detalhes(animal_id,idade,unidade,referencia) VALUES(2,3,'meses','2025-04-01')`);
  const empty = await (await call(path)).text();
  assert.match(empty, /name="idade"[^>]+value=""/);
  db.exec("UPDATE exames SET data_exame='2025-03-29' WHERE id=1");
  const us = await (await call(path)).text();
  for (const value of ['Ultrassonografia', 'Sol', 'Elizabeth', 'Dra. Exemplo', '5 anos e 1 mês']) assert.ok(us.includes(value), value);
  const rx = await (await call('/exames/2/montador')).text();
  assert.match(rx, /Radiografia/);
  assert.match(rx, /Aprox. 3 meses em 01\/04\/2025/);
});

test('Prévia e download idênticos, publicação manual A03 sem transformação nem edição posterior', async t => {
  const { rows, call } = await setup(t);
  const snapshot = () => ['animais','tutores','exames','exame_identificacao','arquivos','recebimentos'].map(rows);
  const before = snapshot();
  assert.equal((await call(preview)).status, 409);
  const data = form(0, [png, jpg]);
  data.set('nome', 'Apenas no laudo');
  data.set('rins', 'Texto fictício. '.repeat(240));
  data.set('figado', 'Texto fictício. '.repeat(240));
  data.set('conclusao', 'Parágrafo fictício. '.repeat(180));
  assert.equal((await call(path, data)).status, 204);
  const a = await call(preview), b = await call(download);
  assert.match(a.headers.get('content-disposition'), /^inline/);
  assert.match(b.headers.get('content-disposition'), /^attachment/);
  const bytes = Buffer.from(await a.arrayBuffer());
  assert.deepEqual(Buffer.from(await b.arrayBuffer()), bytes);
  const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: true });
  const pdf = await task.promise;
  assert.ok(pdf.numPages >= 4);
  const first = await (await pdf.getPage(1)).getTextContent();
  assert.match(first.items.map(item => item.str).join(' '), /Apenas no laudo/);
  await task.destroy();
  assert.deepEqual(snapshot(), before);
  const upload = new FormData();
  upload.set('pdf', new Blob([bytes], { type: 'application/pdf' }), 'laudo.pdf');
  assert.equal((await call('/exames/1/publicar', upload)).status, 303);
  for (const url of [path, preview, download, path + '/imagem/1?revisao=1']) assert.equal((await call(url)).status, 409);
  assert.equal((await call(path, form(1))).status, 409);
  assert.deepEqual(Buffer.from(rows('arquivos')[0].bytes), bytes);
});

test('Revisões concorrentes, ordenação, remoção e bloqueio de referências antigas', async t => {
  const { call, rows } = await setup(t);
  const responses = await Promise.all([1,2].map(() => call(path, form(0, [png,jpg]))));
  assert.deepEqual(responses.map(r => r.status).sort(), [204,409]);
  assert.equal((await call(path, form(1, [2,1]))).status, 204);
  assert.deepEqual(rows('laudo_rascunho_imagens').map(r => r.tipo), ['image/jpeg','image/png']);
  for (const url of [preview, download, path + '/imagem/1?revisao=1']) assert.equal((await call(url)).status, 409);
  assert.equal((await call(path, form(2, [2]))).status, 204);
  assert.deepEqual(Buffer.from(await (await call(path + '/imagem/1?revisao=3')).arrayBuffer()), png);
  assert.equal(rows('laudo_rascunho_imagens').length, 1);
});

test('Recusa formatos adulterados, excessos, datas inválidas e campos externos', async t => {
  const { call, rows } = await setup(t);
  const corrupt = Buffer.from(png);
  corrupt[40] ^= 1;
  const oversized = Buffer.alloc(4194305);
  const large = Buffer.concat([jpg.subarray(0,-2), Buffer.alloc(3500000), jpg.subarray(-2)]);
  for (const items of [[corrupt], [jpg.subarray(0)], [Buffer.from('inválido')], [oversized],
    Array(17).fill(png), Array(5).fill(large), [1,1]]) {
    assert.equal((await call(path, form(0, items))).status, 400);
  }
  for (const values of [{ valor_centavos: 1 }, { animal: 2 }, { data: '2025-02-29' }, { achados: 'a'.repeat(12001) }]) {
    assert.equal((await call(path, { revisao: 0, ...values })).status, 400);
  }
  assert.deepEqual(rows('laudo_rascunhos'), []);
});

test('Falha ao inserir imagem reverte texto, imagens e revisão juntos', async t => {
  const { call, rows, db } = await setup(t);
  assert.equal((await call(path, form(0, [jpg]))).status, 204);
  const before = rows('laudo_rascunhos');
  db.exec("CREATE TRIGGER falha BEFORE INSERT ON laudo_rascunho_imagens BEGIN SELECT RAISE(ABORT,'teste'); END");
  assert.equal((await call(path, form(1, [png]))).status, 500);
  assert.deepEqual(rows('laudo_rascunhos'), before);
  assert.deepEqual(Buffer.from(rows('laudo_rascunho_imagens')[0].bytes), jpg);
});

test('Texto livre v6 permanece integral, sem classificação, mesmo ao editar novos campos', async t => {
  const { db, call, rows } = await setup(t);
  const previous = { nome: 'Sol', achados: 'Rins < & >\r\n'.repeat(1000), conclusao: 'A'.repeat(4000) };
  db.prepare('INSERT INTO laudo_rascunhos VALUES(1,5,?,CURRENT_TIMESTAMP)').run(JSON.stringify(previous));
  const page = await (await call(path)).text();
  assert.match(page, /Rins &lt; &amp; &gt;/);
  assert.match(page, /name="rins"[^>]*><\/textarea>/);
  const data = form(5);
  data.set('achados', previous.achados);
  data.set('conclusao', previous.conclusao);
  data.set('condicoes', 'Jejum de sólidos');
  data.set('impressao', 'Texto manual');
  assert.equal((await call(path, data)).status, 204);
  const saved = JSON.parse(rows('laudo_rascunhos')[0].dados);
  assert.deepEqual(saved, { ...previous, condicoes: ['Jejum de sólidos'], impressao: 'Texto manual' });
  assert.equal((await call(path, { revisao: 6, condicoes: 'Inválido' })).status, 400);
  assert.equal((await call(path, { revisao: 6, rins: 'a'.repeat(4001) })).status, 400);
  assert.equal(rows('laudo_rascunhos')[0].revisao, 6);
});

test('Radiografia mantém oito imagens, os campos originais e o modelo provisório', async t => {
  const { call } = await setup(t);
  const rx = '/exames/2/montador';
  assert.doesNotMatch(await (await call(rx)).text(), /Condições do paciente|name="rins"/);
  assert.equal((await call(rx, { revisao: 0, rins: 'Texto' })).status, 400);
  assert.equal((await call(rx, form(0, Array(9).fill(png)))).status, 400);
  assert.equal((await call(rx, form(0, Array(8).fill(png)))).status, 204);
  const response = await call(rx + '/previa?revisao=1');
  const task = getDocument({ data: new Uint8Array(await response.arrayBuffer()), useSystemFonts: true });
  const pdf = await task.promise;
  assert.equal(pdf.numPages, 9);
  const first = await (await pdf.getPage(1)).getTextContent();
  assert.match(first.items.map(i => i.str).join(' '), /Modelo provisório/);
  await task.destroy();
});
