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
  await post('/exames', { nome: 'Sol', tutor: 'Elizabeth', telefone: '00000001234', tipo: 'Ultrassom',
    motivo: 'Fictício', solicitante: 'ekovet', veterinario_solicitante: 'Dra. Exemplo' });
  return { call };
}

const path = '/exames/1/montador';
function sample(index) {
  const canvas = createCanvas(80 + index * 4, index % 2 ? 120 : 60);
  const context = canvas.getContext('2d');
  context.fillStyle = '#692983';
  context.fillRect(0, 0, canvas.width, canvas.height);
  return new Blob([canvas.toBuffer('image/jpeg')], { type: 'image/jpeg' });
}

async function inspect(call, revision, count) {
  const read = async action => {
    const response = await call(path + '/' + action + '?revisao=' + revision);
    assert.equal(response.status, 200);
    return new Uint8Array(await response.arrayBuffer());
  };
  const bytes = await read('previa');
  assert.deepEqual(bytes, await read('baixar'));
  const task = getDocument({ data: bytes, useSystemFonts: true });
  try {
    const pdf = await task.promise;
    let content = '', order = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const [, , width, height] = page.view;
      assert.ok(Math.abs(width - 595) < 1 && Math.abs(height - 842) < 1);
      assert.equal((await page.getAnnotations()).length, 0);
      const { items } = await page.getTextContent();
      for (const item of items.filter(item => item.str.trim())) {
        const [, , , , x, y] = item.transform;
        assert.ok(x >= 39 && x + item.width <= width - 38 && y >= 20 && y <= height - 15, item.str.slice(0, 24));
        content += item.str;
      }
      const { fnArray, argsArray } = await page.getOperatorList();
      const boxes = [];
      fnArray.forEach((fn, i) => {
        if (fn !== OPS.paintImageXObject) return;
        const matrix = fnArray[i - 1] === OPS.dependency ? i - 2 : i - 1;
        assert.equal(fnArray[matrix], OPS.transform);
        const [w, , , h, x, y] = argsArray[matrix];
        const [, originalWidth, originalHeight] = argsArray[i];
        order++;
        assert.equal(originalWidth, 80 + order * 4);
        assert.ok(Math.abs(Math.abs(w/h) - originalWidth/originalHeight) < 0.001);
        const left = Math.min(x,x+w), top = Math.min(y,y+h);
        assert.equal(left < width/2, order % 2 === 1);
        const right = left + Math.abs(w), bottom = top + Math.abs(h);
        assert.ok(left >= 39 && right <= width - 39 && top >= 140 && bottom <= height - 60);
        for (const b of boxes) assert.ok(right <= b.left || left >= b.right || bottom <= b.top || top >= b.bottom);
        boxes.push({ left, top, right, bottom });
      });
    }
    assert.equal(order, count);
    assert.match(content, /Assinatura|assinatura/);
    assert.match(content, /QR Code/);
    return { content, pages: pdf.numPages };
  } finally { await task.destroy(); }
}

test('Ultrassom A4 curto e extenso, quebra de palavras longas e impressão manual', async t => {
  const { call } = await setup(t);
  const form = { revisao: 0, nome: 'Sol', condicoes: 'Sem preparo', rins: 'Início fictício' };
  assert.equal((await call(path, form)).status, 204);
  const short = await inspect(call, 1, 0);
  assert.equal(short.pages, 1);
  assert.match(short.content, /Sem preparo/);
  assert.doesNotMatch(short.content, /Impressão diagnóstica/);
  const long = { ...form, revisao: 1, figado: 'W'.repeat(3996) + 'FIMX', impressao: 'Final fictício' };
  assert.equal((await call(path, long)).status, 204);
  const result = await inspect(call, 2, 0);
  assert.ok(result.pages >= 3);
  assert.equal(result.content.match(/W/g).length, 3996);
  assert.match(result.content, /FIMX/);
  assert.match(result.content, /Final fictício/);
});

test('Ultrassom A4 com 14 e 16 imagens, duas colunas, proporções, ordem e reabertura', async t => {
  const { call } = await setup(t);
  for (const count of [14,16]) {
    const body = new FormData();
    const revision = count === 14 ? 0 : 1;
    body.set('revisao', revision);
    body.set('nome', 'Sol');
    for (let i = 1; i <= count; i++) {
      const saved = revision && i <= 14;
      body.append('ordem', saved ? i : 'nova');
      if (!saved) body.append('imagens', sample(i), 'exemplo.jpg');
    }
    assert.equal((await call(path, body)).status, 204);
    assert.equal((await call(path + '/imagem/' + count + '?revisao=' + (revision + 1))).status, 200);
    await inspect(call, revision + 1, count);
  }
});
