import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

async function setup(t) {
  const dir = await mkdtemp(join(fileURLToPath(new URL('../', import.meta.url)), 'vet-rf09-'));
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
  const exam = id => db.prepare('SELECT * FROM exames WHERE id=?').get(id);
  const receipt = id => db.prepare('SELECT * FROM recebimentos WHERE exame=? ORDER BY rowid').all(id);
  const form = (id, fields) => ({ revisao: exam(id).financeiro_revisao, operacao: randomUUID(), ...fields });
  const confirm = (id, fields = {}) => form(id, { data_exame: '2026-03-15', valor: '350,00', situacao: 'em_aberto', ...fields });
  for (const nome of ['Sol','Cristal']) {
    await post('/exames', { nome, tutor_id: 1, tipo: 'Ultrassom', motivo: 'Exemplo', solicitante: 'ekovet' });
  }
  await post('/exames/1/conferir-financeiro', confirm(1));
  await post('/exames/2/conferir-financeiro', confirm(2, { data_exame: '2026-04-01' }));
  const batch = () => new URLSearchParams([
    ['clinica','ekovet'],['mes','2026-03'],['inicio','2026-03-15'],['fim','2026-04-01'],
    ['exames','1'],['exames','2'],['operacao',randomUUID()],['forma','debito'],
    ['revisao_1',exam(1).financeiro_revisao],['revisao_2',exam(2).financeiro_revisao]
  ]);
  return { db, call, post, login, exam, receipt, form, confirm, batch };
}

const receive = '/exames/1/receber';
const undo = '/exames/1/desfazer-baixa';
const settle = '/financeiro/baixar';
const filter = '?clinica=ekovet&mes=2026-03';

test('RF09: R$ 350 com quatro pagamentos, estorno de R$ 50 e conciliação do PDF', async t => {
  const { call, post, db, receipt, exam, form } = await setup(t);
  for (const fields of [{ pix: '100' }, { credito: '50' }, { debito: '100' }, { pix: '100' }]) {
    await post(receive, form(1, fields));
  }
  assert.equal(exam(1).financeiro_situacao, 'recebido');
  const payments = receipt(1);
  assert.deepEqual(payments.map(p => p.valor_centavos), [10000,5000,10000,10000]);
  const reversal = form(1, { baixa_id: payments[1].id, motivo: 'Lançamento incorreto' });
  await post(undo, reversal);
  await post(undo, reversal);
  assert.equal(db.prepare('SELECT count(*) AS n FROM estornos').get().n, 1);
  assert.deepEqual(receipt(1), payments);
  const html = (await (await call('/financeiro' + filter)).text()).replace(/\s/g,' ');
  for (const term of ['Parcialmente pago','Total conferido:</strong> R$ 350,00','Recebido:</strong> R$ 300,00','Em aberto:</strong> R$ 50,00']) {
    assert.ok(html.includes(term), term);
  }
  const chart = await (await call('/exames/1')).text();
  assert.match(chart, /Parcialmente pago.*Estornado.*Lançamento incorreto/s);
  const response = await call('/financeiro/pdf' + filter);
  assert.equal(response.status, 200);
  const pdf = getDocument({ data: new Uint8Array(await response.arrayBuffer()), useSystemFonts: false,
    standardFontDataUrl: fileURLToPath(new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)).replaceAll('\\','/') });
  try {
    const doc = await pdf.promise;
    const content = await (await doc.getPage(1)).getTextContent();
    const text = content.items.map(item => item.str).join(' ').replace(/\s+/g,' ');
    for (const term of ['Total conferido: R$ 350,00','Recebido: R$ 300,00','Em aberto: R$ 50,00',
      'Pix: R$ 200,00','Crédito: R$ 0,00','Débito: R$ 100,00','Exame #1','Saldo: R$ 50,00','Parcialmente pago']) {
      assert.ok(text.includes(term), term + ' em ' + text);
    }
  } finally { await pdf.destroy(); }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('Misto simultâneo, centavos, filtros e proteção do valor líquido', async t => {
  const { call, post, form, confirm, receipt, exam } = await setup(t);
  await post(receive, form(1, { pix: '100,01', credito: '49.99', debito: '50' }));
  assert.equal(receipt(1).length, 3);
  const html = await (await call('/financeiro' + filter + '&metodo=pix&situacao=parcial')).text();
  assert.equal((html.match(/href="\/exames\/1"/g) ?? []).length, 1);
  assert.match(html, /Total conferido:<\/strong> R\$\s350,00.*Recebido:<\/strong> R\$\s200,00/s);
  assert.doesNotMatch(await (await call('/financeiro' + filter + '&situacao=recebido')).text(), /href="\/exames\/1"/);
  for (const bad of ['&metodo=outro','&situacao=parcial&situacao=parcial','&inicio=2026-04-02&fim=2026-01-01']) {
    assert.equal((await call('/financeiro' + filter + bad)).status, 400);
  }
  assert.equal((await call('/exames/1/conferir-financeiro', confirm(1, { valor: '199,99' }))).status, 409);
  assert.equal((await call(receive, form(1, { pix: '150,01' }))).status, 409);
  await post('/exames/1/conferir-financeiro', confirm(1, { valor: '200' }));
  assert.equal(exam(1).financeiro_situacao, 'recebido');
  assert.equal(receipt(1).length, 3);
});

test('Distribuição manual entre meses, quitação do saldo e formulários antigos', async t => {
  const { post, call, batch, exam, receipt, form } = await setup(t);
  const data = batch();
  data.set('distribuicao','manual');
  data.set('total','200');
  data.set('valor_1','100');
  data.set('valor_2','99,99');
  assert.equal((await call(settle,data)).status, 400);
  assert.equal(receipt(1).length, 0);
  data.set('valor_2','100');
  await post(settle,data);
  await post(settle,data);
  const old = form(1, { baixa_id: receipt(1)[0].id, motivo: 'Teste' });
  await post(settle,batch());
  assert.equal((await call(undo, old)).status, 409);
  assert.equal((await call(settle,data)).status, 409);
  for (const id of [1,2]) {
    assert.deepEqual(receipt(id).map(p => p.valor_centavos), [10000,25000]);
    assert.equal(exam(id).financeiro_situacao, 'recebido');
  }
});

test('Falha no segundo lançamento reverte todo o lote e todo o pagamento misto', async t => {
  const { db, call, batch, receipt, exam, form } = await setup(t);
  db.exec("CREATE TRIGGER falha BEFORE INSERT ON recebimentos WHEN NEW.exame=2 OR NEW.forma='credito' BEGIN SELECT RAISE(ABORT,'teste'); END");
  const before = [exam(1),exam(2)];
  assert.equal((await call(settle,batch())).status, 500);
  assert.equal((await call(receive,form(1,{ pix: '50', credito: '30' }))).status, 500);
  assert.deepEqual([exam(1),exam(2)], before);
  assert.deepEqual([...receipt(1), ...receipt(2)], []);
});

test('Sem forma, sem autorização, repetição e concorrência não geram novos recebimentos', async t => {
  const { call, login, receipt, batch, form, confirm, db } = await setup(t);
  const data = batch();
  data.delete('forma');
  assert.equal((await call(settle,data)).status, 400);
  assert.equal((await call('/exames/1/conferir-financeiro',confirm(1,{ situacao: 'recebido' }))).status,400);
  assert.equal((await call(receive,form(1,{}))).status,400);
  db.exec('UPDATE exames SET publicado=1 WHERE id=1');
  const payment = form(1,{ debito: '25' });
  const clinic = await login('ekovet');
  assert.equal((await call(receive,payment,clinic)).status,404);
  assert.equal((await call(receive,payment,'')).status,401);
  assert.doesNotMatch(await (await call('/exames/1',null,clinic)).text(), /Registrar recebimento|Estornar/);
  const second = await login('admin');
  const responses = await Promise.all([call(receive,payment),call(receive,form(1,{ pix:'75' }),second)]);
  assert.deepEqual(responses.map(r => r.status).sort(),[303,409]);
  assert.equal((await call(receive,payment)).status,409);
  assert.equal(receipt(1).length,1);
});
