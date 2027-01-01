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
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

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
  await post('/exames', { nome: 'Sol', tutor: 'Elizabeth', telefone: '00000001234', tipo: 'Raio-X',
    motivo: 'Fictício', solicitante: 'ekovet', veterinario_solicitante: 'Dra. Exemplo' });
  return { call, db };
}

const path = '/exames/1/montador';
function radiograph(index) {
  const width = index % 2 ? 1600 : 900, height = index % 2 ? 1045 : 1600;
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = 'gray';
  context.fillRect(index, 0, width - index, height);
  const type = index % 2 ? 'image/jpeg' : 'image/png';
  return { width, height, type, bytes: canvas.toBuffer(type) };
}

async function verifyPdf(call, revision, images, extensive) {
  const read = async action => {
    const response = await call(path + '/' + action + '?revisao=' + revision);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  const pdfBytes = await read('previa');
  assert.deepEqual(pdfBytes, await read('baixar'));
  const task = getDocument({ data: Uint8Array.from(pdfBytes), useSystemFonts: true });
  try {
    const pdf = await task.promise;
    const textPages = pdf.numPages - images.length;
    if (extensive) assert.ok(textPages >= 3);
    else assert.equal(textPages, 1);
    let report = '';
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const [, , width, height] = page.view;
      assert.ok(Math.abs(width - 595) < 1 && Math.abs(height - 842) < 1);
      assert.deepEqual(await page.getAnnotations(), []);
      const { items } = await page.getTextContent();
      const content = items.map(item => item.str).join(' ');
      assert.match(content, /Laudo radiográfico/);
      assert.ok(content.includes('Página ' + n));
      assert.doesNotMatch(content, /\bFN\b/);
      for (const item of items.filter(item => item.str.trim())) {
        const [, , , , x, y] = item.transform;
        assert.ok(x >= 39 && x + item.width <= width - 38 && y >= 20 && y <= height - 15);
      }
      const { fnArray, argsArray } = await page.getOperatorList();
      const count = fnArray.filter(fn => fn === OPS.paintImageXObject).length;
      if (n <= textPages) {
        assert.equal(count, 0);
        assert.match(content, /Paciente|Região|Relatório descritivo|Impressão|Identificação profissional/);
        report += content;
        continue;
      }
      const order = n - textPages;
      assert.equal(count, 1);
      for (const value of ['Sol', 'Proprietário', 'Requisitante', 'Radiografia ' + order + ' de ' + images.length]) {
        assert.ok(content.includes(value), value);
      }
      const source = images[order - 1];
      const i = fnArray.indexOf(OPS.paintImageXObject);
      assert.deepEqual(argsArray[i].slice(1, 3), [source.width, source.height]);
      if (source.type === 'image/jpeg') assert.ok(pdfBytes.includes(source.bytes));
      // PNG transparency can insert graphics state instructions after placement.
      const matrix = fnArray.lastIndexOf(OPS.transform, i - 1);
      assert.equal(fnArray[matrix], OPS.transform);
      const [w, , , h, x, y] = argsArray[matrix];
      assert.ok(Math.abs(Math.abs(w / h) - source.width / source.height) < 0.0001);
      const top = Math.min(y, y + h);
      assert.ok(x >= 39 && x + w <= width - 39 && top + Math.abs(h) <= 781);
      const caption = items.find(item => item.str.startsWith('Radiografia '));
      assert.ok(top > height - caption.transform[5]);
    }
    assert.match(report, /Tórax.*Abdômen.*Fim do texto.*Cidade Exemplo, 10\/03\/2026/);
    assert.match(report, /assinatura.*QR Code/);
    if (extensive) assert.equal(report.match(/W/g).length, 7500);
  } finally { await task.destroy(); }
}

for (const count of [5, 8]) {
  test(`Radiografia A4 com ${count} imagens em páginas próprias, sem recortes ou perda de resolução`, async t => {
    const { call, db } = await setup(t);
    const images = Array.from({ length: count }, (_, i) => radiograph(i + 1));
    const body = new FormData();
    const values = { revisao: '0', nome: 'Sol', tutor: 'Elizabeth', veterinario: 'Dra. Exemplo',
      idade: '2 anos', sexo: 'Fêmea', especie: 'Felina', raca: 'SRD', data: '2026-03-09',
      cidade: 'Cidade Exemplo', data_laudo: '2026-03-10', impressao: 'Fim do texto' };
    for (const [key, value] of Object.entries(values)) body.set(key, value);
    for (const region of ['Tórax', 'Abdômen']) {
      body.append('regiao', region);
      body.append('projecoes', 'Lateral');
      body.append('descricao', count === 8 && region === 'Tórax' ? 'W'.repeat(7500) : 'Descrição fictícia');
    }
    for (const { bytes, type } of images) {
      body.append('ordem', 'nova');
      body.append('imagens', new Blob([bytes], { type }), 'amostra');
    }
    assert.equal((await call(path, body)).status, 204);
    await verifyPdf(call, 1, images, count === 8);
    assert.equal(db.prepare('SELECT publicado FROM exames').get().publicado, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM arquivos').get().n, 0);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7);
  });
}

test('Radiografia mantém achados e conclusão antigos sem redistribuir ou truncar o texto', async t => {
  const { call, db } = await setup(t);
  const legacy = { nome: 'Sol', achados: 'A'.repeat(12000), conclusao: 'B'.repeat(4000) };
  db.prepare('INSERT INTO laudo_rascunhos VALUES(1,4,?,CURRENT_TIMESTAMP)').run(JSON.stringify(legacy));
  const html = await (await call(path)).text();
  assert.ok(html.includes(legacy.achados) && html.includes(legacy.conclusao));
  assert.doesNotMatch(html, /name="fn"/i);
  const form = { revisao: 4, regiao: 'Teste', projecoes: '', descricao: 'Texto manual' };
  assert.equal((await call(path, form)).status, 204);
  assert.equal((await call(path, form)).status, 409);
  const saved = () => JSON.parse(db.prepare('SELECT dados FROM laudo_rascunhos').get().dados);
  assert.deepEqual(saved(), { ...legacy, regioes: [{ regiao: 'Teste', projecoes: '', descricao: 'Texto manual' }] });
  assert.equal((await call(path, { revisao: 5, editar_regioes: 1 })).status, 204);
  assert.deepEqual(saved(), { ...legacy, regioes: [] });
});

test('Radiografia recusa campos inconsistentes, data inválida, FN e excesso sem gravação parcial', async t => {
  const { call, db } = await setup(t);
  for (const data of [{ regiao: 'Teste' }, { fn: 'Fictício' }, { data_laudo: '2026-02-29' },
    { cidade: 'C'.repeat(121) }, { regiao: 'Teste', projecoes: '', descricao: 'X'.repeat(12001) }]) {
    assert.equal((await call(path, { revisao: 0, ...data })).status, 400);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM laudo_rascunhos').get().n, 0);
});
