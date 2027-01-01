import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createPortReservation } from 'node:net';
import { request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

// Real, minimal PDFs with different visible text and correct cross-reference offsets.
function fictitiousPdf(text) {
  const stream = 'BT /F1 16 Tf 40 100 Td (' + text + ') Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 180] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream'
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body));
    body += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  const xrefOffset = Buffer.byteLength(body);
  body += 'xref\n0 6\n0000000000 65535 f \n';
  body += offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  body += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefOffset + '\n%%EOF\n';
  return Buffer.from(body);
}

const originalPdf = fictitiousPdf('LAUDO FICTICIO ORIGINAL');
const correctedPdf = fictitiousPdf('LAUDO FICTICIO CORRIGIDO - REVISAO DE TESTE');
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64'
);

function pdfForm(bytes = correctedPdf, type = 'application/pdf') {
  const form = new FormData();
  form.append('pdf', new Blob([bytes], { type }), 'laudo-ficticio.pdf');
  return form;
}

test('Substituição de PDF por HTTP com banco isolado', { timeout: 60000 }, async t => {
  const temporaryRoot = await realpath(tmpdir());
  const sandbox = await mkdtemp(join(temporaryRoot, 'portal-vet-laudo-'));
  let child;
  let database;
  let stderr = '';
  t.after(async () => {
    database?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'close');
      child.kill();
      await stopped;
    }
    // Never delete a path outside this test's explicitly created temp directory.
    const resolvedSandbox = resolve(sandbox);
    assert.equal(dirname(resolvedSandbox), temporaryRoot);
    assert.ok(basename(resolvedSandbox).startsWith('portal-vet-laudo-'));
    assert.equal(await realpath(resolvedSandbox), resolvedSandbox);
    await rm(resolvedSandbox, { recursive: true, force: true });
  });
  await copyFile(new URL('../server.mjs', import.meta.url), join(sandbox, 'server.mjs'));
  await mkdir(join(sandbox, 'scripts'));
  await copyFile(new URL('../scripts/piloto.mjs', import.meta.url), join(sandbox, 'scripts', 'piloto.mjs'));

  const reservation = createPortReservation();
  await new Promise((ready, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', ready);
  });
  const port = reservation.address().port;
  await new Promise(ready => reservation.close(ready));
  const base = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, [join(sandbox, 'server.mjs')], {
    cwd: sandbox,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(VET_|RENDER|NODE_ENV$|PORT$)/i.test(key))),
      VET_MODE: 'demo', VET_TEST_HOST: '127.0.0.1', VET_TEST_PORT: String(port)
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((ready, reject) => {
    const timer = setTimeout(() => reject(new Error('Servidor não iniciou: ' + stderr)), 10000);
    let stdout = '';
    child.once('error', failure => { clearTimeout(timer); reject(failure); });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error('Servidor encerrou com código ' + code + ': ' + stderr));
    });
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('Portal de teste disponível em ' + base)) {
        clearTimeout(timer);
        ready();
      }
    });
  });
  t.diagnostic('Servidor iniciado em porta temporária; dados do projeto não são usados.');

  let admin;
  async function call(path, { cookie = admin, headers = {}, ...options } = {}) {
    const requestHeaders = new Headers(headers);
    if (cookie) requestHeaders.set('Cookie', cookie);
    const response = await fetch(base + path, {
      ...options, headers: requestHeaders, redirect: 'manual', signal: AbortSignal.timeout(7000)
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, bytes, text: bytes.toString('utf8') };
  }
  async function login(account) {
    const response = await call('/entrar', {
      cookie: '', method: 'POST',
      body: new URLSearchParams({ conta: account, senha: 'teste-vet-2027' })
    });
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie').split(';')[0];
  }
  admin = await login('admin');
  const clinic = await login('ekovet');
  const otherClinic = await login('outra-clinica');
  const autonomous = await login('vet-autonomo');
  database = new DatabaseSync(join(sandbox, 'data', 'teste.sqlite'));

  async function createExam(fields) {
    const response = await call('/exames', {
      method: 'POST', body: new URLSearchParams({
        tipo: 'Ultrassom', motivo: 'Validação fictícia', solicitante: 'ekovet', ...fields
      })
    });
    assert.equal(response.status, 303, response.text);
    const path = response.headers.get('location');
    assert.match(path, /^\/exames\/\d+$/);
    return { path, id: Number(path.split('/').at(-1)) };
  }
  async function publish(exam, withImage = false) {
    const form = pdfForm(originalPdf);
    if (withImage) form.append('imagens', new Blob([image], { type: 'image/png' }), 'imagem-ficticia.png');
    const response = await call(exam.path + '/publicar', { method: 'POST', body: form });
    assert.equal(response.status, 303, response.text);
  }
  const previous = await createExam({
    nome: 'Animal Teste 02', tutor: 'Tutor Teste 02', telefone: '00000000000'
  });
  await publish(previous);
  const animal = database.prepare('SELECT animal FROM exames WHERE id = ?').get(previous.id).animal;
  const current = await createExam({ animal: String(animal), motivo: 'Laudo fictício a corrigir' });
  await publish(current, true);
  const pending = await createExam({ animal: String(animal), motivo: 'Pedido fictício pendente' });

  const pdfRow = database.prepare("SELECT id FROM arquivos WHERE exame = ? AND tipo = 'application/pdf'").get(current.id);
  const previousPdf = database.prepare("SELECT id FROM arquivos WHERE exame = ? AND tipo = 'application/pdf'").get(previous.id);
  const imageRow = database.prepare("SELECT id FROM arquivos WHERE exame = ? AND tipo = 'image/png'").get(current.id);
  const pdfPath = '/arquivos/' + pdfRow.id;
  const previousPdfPath = '/arquivos/' + previousPdf.id;
  const imagePath = '/arquivos/' + imageRow.id;
  const action = current.path + '/substituir-pdf';
  const examSnapshot = database.prepare('SELECT * FROM exames ORDER BY id').all();
  const animalSnapshot = database.prepare('SELECT * FROM animais ORDER BY id').all();
  const fileSnapshot = database.prepare('SELECT id, exame, tipo FROM arquivos ORDER BY id').all();
  const imageSnapshot = database.prepare("SELECT * FROM arquivos WHERE tipo != 'application/pdf' ORDER BY id").all();
  assert.notDeepEqual(originalPdf, correctedPdf);

  async function assertIntegrity(expectedPdf = originalPdf) {
    const chart = await call(current.path, { cookie: clinic });
    assert.equal(chart.status, 200);
    assert.ok(chart.text.includes('href="' + previous.path + '"'), 'O exame anterior deve continuar no histórico.');
    assert.ok(chart.text.includes('href="' + current.path + '/laudo"'));
    const report = await call(current.path + '/laudo', { cookie: clinic });
    assert.equal(report.status, 200);
    assert.ok(report.text.includes('href="' + pdfPath + '">Abrir PDF'), 'O endereço do PDF deve ser o mesmo.');
    const pdf = await call(pdfPath, { cookie: clinic });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.headers.get('cache-control'), 'no-store');
    assert.deepEqual(pdf.bytes, expectedPdf, 'A clínica deve receber exatamente os bytes do PDF esperado.');
    const oldExamPdf = await call(previousPdfPath, { cookie: clinic });
    assert.equal(oldExamPdf.status, 200);
    assert.deepEqual(oldExamPdf.bytes, originalPdf);
    const attachedImage = await call(imagePath, { cookie: clinic });
    assert.equal(attachedImage.status, 200);
    assert.deepEqual(attachedImage.bytes, image);
    assert.deepEqual(database.prepare('SELECT * FROM exames ORDER BY id').all(), examSnapshot);
    assert.deepEqual(database.prepare('SELECT * FROM animais ORDER BY id').all(), animalSnapshot);
    assert.deepEqual(database.prepare('SELECT id, exame, tipo FROM arquivos ORDER BY id').all(), fileSnapshot);
    assert.deepEqual(database.prepare("SELECT * FROM arquivos WHERE tipo != 'application/pdf' ORDER BY id").all(), imageSnapshot);
    assert.deepEqual(Buffer.from(database.prepare('SELECT bytes FROM arquivos WHERE id = ?').get(pdfRow.id).bytes), expectedPdf);
  }
  async function assertOtherClinic404() {
    for (const path of [current.path, current.path + '/laudo', pdfPath, imagePath, previous.path, previousPdfPath]) {
      const response = await call(path, { cookie: otherClinic });
      assert.equal(response.status, 404, 'Outra clínica deve receber HTTP 404 em ' + path);
    }
  }

  await t.test('mostra o formulário somente à veterinária e preserva o isolamento inicial', async () => {
    const page = await call(current.path + '/laudo');
    assert.equal((await call(current.path + '/montador')).status, 409);
    assert.doesNotMatch((await call(current.path)).text, /Montar laudo/);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('action="' + action + '"'));
    assert.match(page.text, /As imagens anexadas serão mantidas/);
    const clinicPage = await call(current.path + '/laudo', { cookie: clinic });
    assert.equal(clinicPage.status, 200);
    assert.ok(!clinicPage.text.includes('action="' + action + '"'));
    await assertIntegrity();
    await assertOtherClinic404();
  });

  await t.test('nega substituição por clínica autorizada, outra clínica e veterinário autônomo', async () => {
    for (const cookie of [clinic, otherClinic, autonomous]) {
      const response = await call(action, { cookie, method: 'POST', body: pdfForm() });
      assert.equal(response.status, 404);
      await assertIntegrity();
    }
  });

  function invalidPdfForms() {
    const duplicate = pdfForm();
    duplicate.append('pdf', new Blob([originalPdf], { type: 'application/pdf' }), 'outro-ficticio.pdf');
    return [
      new FormData(), pdfForm(Buffer.alloc(0)), pdfForm(correctedPdf, 'text/plain'),
      pdfForm(Buffer.from('Isto não é um PDF.')), pdfForm(correctedPdf.subarray(0, -8)), duplicate
    ];
  }

  await t.test('primeira publicação recusa PDFs inválidos sem gravar a imagem nem publicar o exame', async () => {
    for (const form of invalidPdfForms()) {
      form.append('imagens', new Blob([image], { type: 'image/png' }), 'imagem-ficticia.png');
      const response = await call(pending.path + '/publicar', { method: 'POST', body: form });
      assert.equal(response.status, 400, response.text);
      assert.equal((await call(pending.path, { cookie: clinic })).status, 404);
      await assertIntegrity();
    }
  });

  await t.test('erro ao salvar a imagem reverte também o PDF e a publicação', async () => {
    database.exec(`CREATE TRIGGER falha_imagem BEFORE INSERT ON arquivos WHEN NEW.tipo = 'image/png'
      BEGIN SELECT RAISE(FAIL, 'falha ficticia na imagem'); END;`);
    try {
      const form = pdfForm();
      form.append('imagens', new Blob([image], { type: 'image/png' }), 'imagem-ficticia.png');
      const response = await call(pending.path + '/publicar', { method: 'POST', body: form });
      assert.equal(response.status, 500);
      await assertIntegrity();
    } finally {
      database.exec('DROP TRIGGER falha_imagem');
    }
  });

  await t.test('recusa PDF ausente, vazio, de outro tipo, falso, truncado ou duplicado', async () => {
    for (const form of invalidPdfForms()) {
      const response = await call(action, { method: 'POST', body: form });
      assert.equal(response.status, 400, response.text);
      await assertIntegrity();
    }
  });

  await t.test('recusa envio acima de 25 MB e preserva o PDF publicado', async () => {
    const response = await call(action, {
      method: 'POST', body: pdfForm(Buffer.concat([correctedPdf, Buffer.alloc(25 * 1024 * 1024)]))
    });
    assert.equal(response.status, 413);
    await assertIntegrity();
  });

  await t.test('trata exame sem PDF publicado e exame inexistente', async () => {
    const pendingPage = await call(pending.path + '/laudo');
    assert.equal(pendingPage.status, 200);
    assert.ok(!pendingPage.text.includes('/substituir-pdf"'));
    const notPublished = await call(pending.path + '/substituir-pdf', { method: 'POST', body: pdfForm() });
    assert.equal(notPublished.status, 409);
    const notFound = await call('/exames/999999/substituir-pdf', { method: 'POST', body: pdfForm() });
    assert.equal(notFound.status, 404);
    await assertIntegrity();
  });

  await t.test('upload interrompido antes da gravação mantém o original disponível', async () => {
    const boundary = 'limite-ficticio-do-teste';
    const beginning = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="pdf"; filename="corrigido.pdf"\r\nContent-Type: application/pdf\r\n\r\n');
    const ending = Buffer.from('\r\n--' + boundary + '--\r\n');
    const complete = Buffer.concat([beginning, correctedPdf, ending]);
    const upload = httpRequest(base + action, {
      method: 'POST',
      headers: {
        Cookie: admin, 'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': complete.length, Connection: 'close'
      }
    });
    upload.on('error', () => {}); // The aborted client connection is intentional.
    upload.setTimeout(7000, () => upload.destroy(new Error('Tempo limite do envio fictício.')));
    try {
      await new Promise((sent, reject) => {
        upload.write(complete.subarray(0, beginning.length + 16), failure => failure ? reject(failure) : sent());
      });
      await assertIntegrity(); // A different HTTP request can still read the original during the upload.
    } finally {
      const closed = new Promise(done => upload.once('close', done));
      upload.destroy();
      await closed;
    }
    await assertIntegrity();
    await assertOtherClinic404();
  });

  await t.test('falha após UPDATE desfaz a gravação e mantém o original por HTTP', async () => {
    database.exec(
      'CREATE TRIGGER falha_ficticia AFTER UPDATE OF bytes ON arquivos WHEN OLD.id = ' + pdfRow.id +
      " BEGIN SELECT RAISE(FAIL, 'falha ficticia de gravacao'); END;"
    );
    try {
      const response = await call(action, { method: 'POST', body: pdfForm() });
      assert.equal(response.status, 500);
      assert.match(response.text, /Erro interno/);
      await assertIntegrity();
    } finally {
      database.exec('DROP TRIGGER falha_ficticia');
    }
  });

  await t.test('troca os bytes no mesmo prontuário, mantém imagens e histórico e continua retornando 404 à outra clínica', async () => {
    const response = await call(action, { method: 'POST', body: pdfForm() });
    assert.equal(response.status, 303, response.text);
    assert.equal(response.headers.get('location'), current.path + '/laudo?pdf=substituido');
    const confirmation = await call(response.headers.get('location'));
    assert.equal(confirmation.status, 200);
    assert.match(confirmation.text, /role="status">PDF substituído/);
    await assertIntegrity(correctedPdf);
    await assertOtherClinic404();
    const panel = await call('/');
    for (const exam of [pending, current, previous]) assert.ok(panel.text.includes('href="' + exam.path + '"'));
    assert.ok(panel.text.indexOf('href="' + pending.path + '"') < panel.text.indexOf('href="' + current.path + '"'));
    const clinicPanel = await call('/', { cookie: clinic });
    for (const exam of [current, previous]) assert.ok(clinicPanel.text.includes('href="' + exam.path + '"'));
    assert.ok(!clinicPanel.text.includes('href="' + pending.path + '"'));
    assert.ok(clinicPanel.text.indexOf('href="' + current.path + '"') < clinicPanel.text.indexOf('href="' + previous.path + '"'));
  });
});
