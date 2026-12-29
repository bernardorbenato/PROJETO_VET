import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';

const route = '/marca/animagem.jpeg';

async function start(t, image) {
  const dir = await mkdtemp(join(tmpdir(), 'animagem-login-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, 'scripts'));
  for (const file of ['server.mjs', 'scripts/piloto.mjs']) {
    await copyFile(new URL('../' + file, import.meta.url), join(dir, file));
  }
  if (image) {
    const folder = join(dir, '.local', 'branding');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'animagem.jpeg'), image);
    await writeFile(join(folder, 'outra.jpeg'), image);
  }

  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(done => socket.close(done));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(VET_|RENDER|NODE_ENV$|PORT$)/i.test(key)));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...env, VET_MODE: 'demo', VET_TEST_HOST: '127.0.0.1', VET_TEST_PORT: String(port) }
  });
  const signal = AbortSignal.timeout(10000);
  await Promise.race([
    once(child.stdout, 'data', { signal }),
    once(child, 'exit', { signal }).then(() => assert.fail('Servidor encerrou antes de iniciar'))
  ]);
  return path => fetch('http://127.0.0.1:' + port + path);
}

test('RF01: sem arquivo privado, o login exibe a marca em texto e mantém o formulário', async t => {
  const get = await start(t);
  const response = await get('/');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, />Animagem<\/strong>/);
  assert.match(html, /action="\/entrar"/);
  assert.doesNotMatch(html, /<img\b|\.local\/branding/);
  assert.equal((await get(route)).status, 404);
});

test('RF01: entrega somente o JPEG fictício pela rota exata e sem cache', async t => {
  const jpeg = createCanvas(16, 16).toBuffer('image/jpeg');
  const get = await start(t, jpeg);
  const html = await (await get('/')).text();
  assert.match(html, /src="\/marca\/animagem\.jpeg" alt="Animagem/);
  assert.doesNotMatch(html, /\.local\/branding/);
  const response = await get(route);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
  for (const path of ['/marca/', '/marca/outra.jpeg', '/.local/branding/animagem.jpeg', '/marca/..%2f.local%2fbranding%2foutra.jpeg']) {
    assert.ok([401, 404].includes((await get(path)).status), path);
  }
});

test('RF01: arquivo inválido não interrompe o servidor nem cria uma imagem quebrada', async t => {
  const get = await start(t, Buffer.from('exemplo fictício'));
  assert.equal((await get(route)).status, 404);
  const response = await get('/');
  assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), /<img\b/);
});
