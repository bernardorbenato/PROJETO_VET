import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

// sqlite_schema de um banco vazio inicializado por 230bad5, sem depender de Git no teste.
const schema = `
CREATE TABLE animais (
    id INTEGER PRIMARY KEY, nome TEXT NOT NULL, tutor TEXT NOT NULL, telefone TEXT NOT NULL,
    tutor_id INTEGER REFERENCES tutores(id));
CREATE TABLE exames (
    id INTEGER PRIMARY KEY, animal INTEGER NOT NULL REFERENCES animais(id),
    tipo TEXT NOT NULL, motivo TEXT NOT NULL, solicitante TEXT NOT NULL,
    criado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, publicado INTEGER NOT NULL DEFAULT 0,
    veterinario_solicitante TEXT CHECK (veterinario_solicitante IS NULL OR length(veterinario_solicitante) <= 100),
    data_exame TEXT, valor_centavos INTEGER CHECK (valor_centavos IS NULL OR (typeof(valor_centavos) = 'integer' AND valor_centavos BETWEEN 0 AND 99999999999)),
    financeiro_situacao TEXT NOT NULL DEFAULT 'a_conferir' CHECK (financeiro_situacao IN ('a_conferir', 'em_aberto', 'recebido')),
    baixado_em TEXT, baixa_id TEXT,
    financeiro_revisao INTEGER NOT NULL DEFAULT 0 CHECK (typeof(financeiro_revisao) = 'integer' AND financeiro_revisao >= 0));
CREATE TABLE arquivos (
    id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id),
    tipo TEXT NOT NULL, bytes BLOB NOT NULL
  );
CREATE TABLE tutores (id INTEGER PRIMARY KEY, nome TEXT NOT NULL, telefone TEXT NOT NULL, UNIQUE(nome, telefone));
CREATE UNIQUE INDEX exames_baixa_id_unico ON exames(baixa_id);
CREATE TABLE correcoes_baixa (
      id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id),
      baixa_id TEXT NOT NULL UNIQUE, motivo TEXT NOT NULL,
      corrigido_em TEXT NOT NULL, responsavel TEXT NOT NULL, baixado_em_anterior TEXT NOT NULL,
      data_exame TEXT NOT NULL, valor_centavos INTEGER NOT NULL, solicitante TEXT NOT NULL, revisao_anterior INTEGER NOT NULL
    );
`;
const pdf = await readFile(new URL('../amostras/laudo-ficticio.pdf', import.meta.url));
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const tables = ['tutores', 'animais', 'exames', 'arquivos', 'correcoes_baixa'];
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VET_|RENDER|NODE_ENV$|PORT$)/i.test(k)));

function seed(db, ddl = schema) {
  db.exec(ddl);
  db.exec(`
    INSERT INTO tutores VALUES (1,'Elizabeth','00000000001');
    INSERT INTO animais VALUES (1,'Sol','Elizabeth','00000000001',1),(2,'Cristal','Elizabeth','00000000001',1);
    INSERT INTO exames (id, animal, tipo, motivo, solicitante, criado, publicado, data_exame,
                        valor_centavos, financeiro_situacao, baixado_em, baixa_id, financeiro_revisao)
    VALUES (1,1,'Ultrassom','Fictício','ekovet','2021-03-01 10:00:00',1,'2021-03-02',12345,
            'recebido','2021-03-03 09:00:00','00000000-0000-4000-8000-000000000001',0),
           (2,2,'Raio-X','Fictício','ekovet','2021-03-01 11:00:00',0,'2021-03-02',5000,
            'em_aberto',NULL,NULL,1);
    INSERT INTO correcoes_baixa VALUES (1,2,'00000000-0000-4000-8000-000000000002','Teste',
      '2021-03-05 12:00:00','admin','2021-03-04 12:00:00','2021-03-02',5000,'ekovet',0);
  `);
  const insert = db.prepare('INSERT INTO arquivos (exame,tipo,bytes) VALUES (1,?,?)');
  insert.run('application/pdf', pdf);
  insert.run('image/png', image);
}

async function sandbox(t) {
  // A cópia precisa resolver o PDFKit instalado na raiz, como na suíte financeira.
  const cache = fileURLToPath(new URL('../.cache/', import.meta.url));
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(cache, 'rf02-b1-'));
  const file = join(dir, 'data', 'teste.sqlite');
  let child, base, cookie, db;
  async function stop() {
    db?.close();
    db = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, 'data'));
  await mkdir(join(dir, 'scripts'));
  for (const name of ['server.mjs', 'scripts/piloto.mjs']) {
    await copyFile(new URL('../' + name, import.meta.url), join(dir, name));
  }
  function open() {
    return db ??= new DatabaseSync(file);
  }
  async function call(path, body, status = 200, session = cookie) {
    const response = await fetch(base + path, {
      redirect: 'manual', headers: { Cookie: session, Origin: base },
      ...(body && { method: 'POST', body: body instanceof FormData ? body : new URLSearchParams(body) })
    });
    assert.equal(response.status, status, path);
    return response;
  }
  const login = async conta => (await call('/entrar', { conta, senha: 'teste-vet-2027' }, 303, ''))
    .headers.get('set-cookie').split(';')[0];
  async function start(rejection) {
    await stop();
    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: dir, windowsHide: true, stdio: ['ignore','pipe','pipe'],
      env: { ...env, VET_MODE: 'demo', VET_TEST_HOST: '127.0.0.1', VET_TEST_PORT: String(port) }
    });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const signal = AbortSignal.timeout(10000);
    const started = await Promise.race([
      once(child.stdout, 'data', { signal }).then(() => true),
      once(child, 'close', { signal }).then(([code]) => { assert.notEqual(code, 0); return false; })
    ]);
    if (rejection) {
      assert.equal(started, false);
      assert.match(errors, rejection);
      assert.doesNotMatch(errors, /Elizabeth|00000000001|Cristal/);
    } else {
      assert.ok(started, errors);
      cookie = await login('admin');
    }
    return open();
  }
  const rows = table => open().prepare('SELECT * FROM ' + table + ' ORDER BY 1').all();
  const snapshot = () => Object.fromEntries(tables.map(table => [table, rows(table).map(row => {
    const { cadastro_revisao, ...data } = row;
    return data;
  })]));
  const identities = () => rows('exame_identificacao');
  const html = async path => (await call(path)).text();
  const order = async (fields, status = 303) => call('/exames', { tipo: 'Ultrassom', motivo: 'Fictício', ...fields }, status);
  function check() {
    assert.equal(open().prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(open().prepare('PRAGMA foreign_key_check').all(), []);
  }
  return { file, dir, start, stop, open, call, login, html, order, rows, snapshot, identities, check };
}

test('Banco novo, revisões, referências e limites da identificação', async t => {
  const s = await sandbox(t);
  const db = await s.start();
  await s.order({ nome: 'Sol', tutor: 'Elizabeth', telefone: '00000000001' });
  for (const table of ['tutores','animais']) {
    assert.equal(s.rows(table)[0].cadastro_revisao, 0);
    for (const value of ['-1','0.5','NULL']) {
      assert.throws(() => db.exec('UPDATE ' + table + ' SET cadastro_revisao = ' + value), /constraint/i);
    }
  }
  assert.equal(s.identities()[0].origem, 'pedido');
  assert.equal(s.identities()[0].tutor_id, 1);
  assert.deepEqual(Object.keys(s.identities()[0]), ['exame_id','tutor_id','animal_nome','tutor_nome','capturado_em','origem']);
  for (const change of ["origem='outra'",'exame_id=999','tutor_id=999']) {
    assert.throws(() => db.exec('UPDATE exame_identificacao SET ' + change), /constraint/i);
  }
  assert.throws(() => db.exec('INSERT INTO exame_identificacao SELECT * FROM exame_identificacao'), /unique/i);
  s.check();
});

test('230bad5, backup, restauração, preservação e reexecução', async t => {
  const s = await sandbox(t);
  seed(s.open());
  s.open().exec('CREATE INDEX cobertura ON animais(tutor_id, nome)');
  s.check();
  const before = s.snapshot();
  const backup = join(s.dir, 'backup.sqlite');
  const restored = join(s.dir, 'restaurado.sqlite');
  await s.stop();
  for (const args of [['backup',s.file,backup],['restaurar',backup,restored]]) {
    execFileSync(process.execPath, ['scripts/piloto.mjs', ...args], { cwd: s.dir, env, windowsHide: true });
  }
  const db = await s.start();
  assert.deepEqual(s.snapshot(), before);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7);
  assert.equal(db.prepare('PRAGMA index_list(animais)').all().length, 1);
  assert.equal(db.prepare('PRAGMA index_list(exames)').all().length, 2);
  const ids = s.identities();
  assert.deepEqual(ids.map(i => [i.exame_id,i.tutor_id,i.animal_nome,i.tutor_nome,i.origem]),
    [[1,1,'Sol','Elizabeth','legado'],[2,1,'Cristal','Elizabeth','legado']]);
  assert.ok(ids.every(i => i.capturado_em && i.capturado_em !== before.exames[i.exame_id - 1].criado));
  for (const table of ['animais','tutores']) assert.ok(s.rows(table).every(r => r.cadastro_revisao === 0));
  for (const [i, old] of before.arquivos.entries()) {
    const current = s.rows('arquivos')[i];
    assert.equal(digest(current.bytes), digest(old.bytes));
    assert.deepEqual(Buffer.from(await (await s.call('/arquivos/' + old.id)).arrayBuffer()), Buffer.from(old.bytes));
    t.diagnostic(old.tipo + ' SHA-256 antes/depois ' + digest(old.bytes) + ' / ' + digest(current.bytes));
  }
  s.check();
  await s.start();
  assert.deepEqual(s.identities(), ids);
  assert.deepEqual(s.snapshot(), before);
  s.check();
  await s.stop();
  await copyFile(restored, s.file);
  assert.equal(s.open().prepare('PRAGMA user_version').get().user_version, 0);
  assert.deepEqual(s.snapshot(), before);
  s.check();
  await s.start();
  assert.deepEqual(s.snapshot(), before);
  s.check();
  t.diagnostic('Antes, após migração e restauração: tutores 1, animais 2, exames 2, arquivos 2, correções 1. integrity_check ok, foreign_key_check 0.');
});

test('Simulação de novos nomes preserva prontuários, laudo, anexos e fechamento mensal', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  const previous = s.snapshot();
  const ids = s.identities();
  db.exec(`BEGIN IMMEDIATE;
    UPDATE tutores SET nome='Elizabeth Silva', telefone='00000000002', cadastro_revisao=1;
    UPDATE animais SET tutor='Elizabeth Silva', telefone='00000000002';
    UPDATE animais SET nome='Sol Atual', cadastro_revisao=1 WHERE id=1;
    COMMIT;`);
  assert.match(await s.html('/animais'), /Elizabeth Silva/);
  assert.match(await s.html('/animais/1'), /Sol Atual/);
  assert.match(await s.html('/tutores/1'), /00000000002/);
  assert.match(await s.html('/novo'), /Sol Atual · Elizabeth Silva/);
  for (const path of ['/', '/exames/1', '/exames/1/laudo', '/financeiro?clinica=ekovet&mes=2021-03']) {
    const html = await s.html(path);
    assert.match(html, /Elizabeth/);
    assert.doesNotMatch(html, /Elizabeth Silva|Sol Atual/);
  }
  const financial = await s.html('/financeiro?clinica=ekovet&mes=2021-03');
  const bytes = await (await s.call('/financeiro/pdf?clinica=ekovet&mes=2021-03')).arrayBuffer();
  const loading = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  try {
    const doc = await loading.promise;
    const content = await (await doc.getPage(1)).getTextContent();
    const text = content.items.map(item => item.str).join(' ');
    assert.match(text, /Elizabeth/);
    assert.doesNotMatch(text, /Silva/);
    for (const value of ['123,45','50,00','173,45']) {
      assert.ok(text.includes(value) && financial.includes(value));
    }
  } finally {
    await loading.destroy();
  }
  for (const table of ['arquivos','exames','correcoes_baixa']) assert.deepEqual(s.snapshot()[table], previous[table]);
  await s.order({ animal: 1, tutor_id: 1 });
  await s.start();
  assert.deepEqual(s.identities().slice(0, 2), ids);
  const latest = s.identities()[2];
  assert.deepEqual([latest.animal_nome,latest.tutor_nome,latest.origem], ['Sol Atual','Elizabeth Silva','pedido']);
  assert.match(await s.html('/exames/3'), /Sol Atual.*Elizabeth Silva.*Sol<.*Elizabeth · Pedido/s);
  s.check();
});

test('Pedidos por paciente, ficha e cadastro rápido, com isolamento de perfis', async t => {
  const s = await sandbox(t);
  await s.start();
  await s.call('/tutores', { nome: 'Elizabeth', telefone: '00000000001' }, 303);
  await s.order({ nome: 'Sol', tutor_id: 1, solicitante: 'ekovet' });
  await s.order({ nome: 'Cristal', tutor: 'Elizabeth', telefone: '00000000001', tipo: 'Raio-X', solicitante: 'vet-autonomo' });
  await s.order({ animal: 1 });
  await s.order({ animal: 2, solicitante: 'ekovet' });
  assert.deepEqual(s.identities().map(i => [i.exame_id,i.animal_nome,i.tutor_id,i.origem]),
    [[1,'Sol',1,'pedido'],[2,'Cristal',1,'pedido'],[3,'Sol',1,'pedido'],[4,'Cristal',1,'pedido']]);
  for (const id of [1,2]) {
    const form = new FormData();
    form.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'teste.pdf');
    await s.call('/exames/' + id + '/publicar', form, 303);
  }
  const before = s.snapshot();
  for (const [profile, permitted] of [['ekovet',1],['vet-autonomo',2],['outra-clinica',0],['',0]]) {
    const cookie = profile ? await s.login(profile) : '';
    const denied = profile ? 404 : 401;
    for (const id of [1,2,3,4]) {
      for (const suffix of ['', '/laudo']) {
        await s.call('/exames/' + id + suffix, null, id === permitted ? 200 : denied, cookie);
      }
      if (id <= 2) await s.call('/arquivos/' + id, null, id === permitted ? 200 : denied, cookie);
    }
    for (const path of ['/animais/1','/tutores/1','/financeiro']) await s.call(path, null, denied, cookie);
    await s.call('/exames', { animal: 1 }, denied, cookie);
  }
  assert.deepEqual(s.snapshot(), before);
  s.check();
});

test('Falha na identificação de pedido reverte inclusive o cadastro rápido', async t => {
  const s = await sandbox(t);
  const db = await s.start();
  db.exec(`CREATE TRIGGER falhar BEFORE INSERT ON exame_identificacao
    BEGIN SELECT RAISE(FAIL,'falha simulada'); END;`);
  const before = s.snapshot();
  await s.order({ nome: 'Sol', tutor: 'Elizabeth', telefone: '00000000001' }, 500);
  assert.deepEqual(s.snapshot(), before);
  assert.deepEqual(s.identities(), []);
  db.exec('DROP TRIGGER falhar');
  await s.order({ nome: 'Sol', tutor: 'Elizabeth', telefone: '00000000001' });
  assert.equal(s.identities().length, 1);
  s.check();
});

test('Ausência excepcional de identificação não apaga o exame nem recupera nomes atuais', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  db.exec('DELETE FROM exame_identificacao WHERE exame_id=1');
  await s.start();
  assert.equal(s.identities().length, 1);
  for (const path of ['/', '/exames/1', '/exames/1/laudo', '/animais/1', '/financeiro?clinica=ekovet&mes=2021-03']) {
    assert.match(await s.html(path), /sem identificação histórica/);
  }
  const html = await (await s.call('/exames/1', null, 200, await s.login('ekovet'))).text();
  assert.doesNotMatch(html, /Elizabeth|>Sol</);
  assert.match(html, /sem identificação histórica/);
  s.check();
});

test('Conflito de índice após captura reverte a migração e permite nova tentativa', async t => {
  const s = await sandbox(t);
  seed(s.open());
  s.open().exec('CREATE INDEX idx_exames_animal ON exames(tipo)');
  const before = s.snapshot();
  const schemaBefore = s.rows('sqlite_schema');
  const db = await s.start(/Falha na migração SQLite/);
  assert.deepEqual(s.rows('sqlite_schema'), schemaBefore);
  assert.deepEqual(s.snapshot(), before);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
  s.check();
  db.exec('DROP INDEX idx_exames_animal');
  await s.start();
  assert.equal(s.identities().length, 2);
  s.check();
});

for (const [label, sql, error] of [
  ['tutor inexistente', 'PRAGMA foreign_keys=OFF; UPDATE animais SET tutor_id=99', /Vínculo ausente/],
  ['vínculo ausente', 'UPDATE animais SET tutor_id=NULL', /Vínculo ausente/],
  ['nome divergente', "UPDATE animais SET tutor='Outro'", /dados divergentes/],
  ['telefone divergente', "UPDATE animais SET telefone='0'", /dados divergentes/],
  ['responsável ambíguo', "INSERT INTO tutores VALUES(2,'Elizabeth','00000000001')", /ambígua/],
  ['revisão parcial', 'ALTER TABLE animais ADD COLUMN cadastro_revisao INTEGER', /parcial/],
  ['tabela incompatível', 'CREATE TABLE exame_identificacao(exame_id TEXT)', /parcial/],
  ['versão incompleta', 'PRAGMA user_version=1', /incompatível/],
  ['sem unicidade', '', /Restrições cadastrais/],
  ['versão futura', 'PRAGMA user_version=8', /desconhecida/]
]) {
  test('Recusa sem sobrescrita ou exposição de nomes — ' + label, async t => {
    const s = await sandbox(t);
    seed(s.open(), ['responsável ambíguo', 'sem unicidade'].includes(label) ? schema.replace(', UNIQUE(nome, telefone)', '') : schema);
    s.open().exec(sql);
    const before = s.snapshot();
    const structure = s.rows('sqlite_schema');
    await s.start(error);
    assert.deepEqual(s.rows('sqlite_schema'), structure);
    assert.deepEqual(s.snapshot(), before);
  });
}
const damage = [
  ['animal sem tutor', 'UPDATE animais SET tutor_id=NULL WHERE id=1'],
  ['tutor inexistente', 'UPDATE animais SET tutor_id=999 WHERE id=1'],
  ['exame órfão', 'UPDATE exames SET animal=999 WHERE id=1'],
  ['identificação sem tutor válido', 'UPDATE exame_identificacao SET tutor_id=999 WHERE exame_id=1'],
  ['identificação sem exame', 'UPDATE exame_identificacao SET exame_id=999 WHERE exame_id=1'],
  ['vínculo histórico divergente', "INSERT INTO tutores(nome,telefone) VALUES ('Outro','00000000002'); UPDATE exame_identificacao SET tutor_id=2"],
  ['telefone redundante divergente', "UPDATE animais SET telefone='0'"],
  ['tabela de arquivos ausente', 'DROP TABLE arquivos'],
  ['tabela de correções ausente', 'DROP TABLE correcoes_baixa'],
  ['coluna essencial ausente', 'ALTER TABLE exames DROP COLUMN motivo'],
  ['revisão removida', 'ALTER TABLE tutores DROP COLUMN cadastro_revisao'],
  ['restrição de arquivo removida', db => rebuild(db, 'arquivos', sql => sql.replace(' REFERENCES exames(id)', ''))],
  ['restrição financeira removida', db => rebuild(db, 'exames', sql => sql.replace(/CHECK \(financeiro_situacao IN \([^)]+\)\)/, ''))],
  ['índice único de baixa removido', 'DROP INDEX exames_baixa_id_unico'],
  ['origem inválida', "PRAGMA ignore_check_constraints=ON; UPDATE exame_identificacao SET origem='invalida'"],
  ['revisão negativa', 'PRAGMA ignore_check_constraints=ON; UPDATE animais SET cadastro_revisao=-1'],
  ['arquivo órfão', 'UPDATE arquivos SET exame=999'],
  ['correção órfã', 'UPDATE correcoes_baixa SET exame=999'],
  ['literal de origem modificado', db => rebuild(db, 'exame_identificacao', sql => sql.replace("'pedido'", "'PEDIDO'"))],
  ['origem sem restrição', db => rebuild(db, 'exame_identificacao', sql => sql.replace(/CHECK \(origem IN \([^)]+\)\)/, ''))]
];

function rebuild(db, table, change) {
  const sql = db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(table).sql;
  const next = change(sql);
  assert.notEqual(next, sql);
  db.exec('CREATE TEMP TABLE dados AS SELECT * FROM ' + table + '; DROP TABLE ' + table + '; ' +
    next + '; INSERT INTO ' + table + ' SELECT * FROM dados; DROP TABLE dados');
  if (table === 'exames') db.exec('CREATE UNIQUE INDEX exames_baixa_id_unico ON exames(baixa_id)');
}

function reformat(db) {
  for (const table of ['exame_identificacao', 'animais']) {
    rebuild(db, table, sql => sql.replace(/\s+/g, ' ').replaceAll('CHECK (', 'check /* equivalente */ ('));
  }
}

for (const [label, change] of damage) {
  test('Banco já migrado interrompe a inicialização — ' + label, async t => {
    const s = await sandbox(t);
    seed(s.open());
    const db = await s.start();
    db.exec('PRAGMA foreign_keys=OFF');
    if (typeof change === 'string') db.exec(change);
    else change(db);
    const state = connection => {
      const structure = connection.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
      const records = structure.filter(item => item.type === 'table').map(item => s.rows(item.name));
      return { structure, records, version: connection.prepare('PRAGMA user_version').get() };
    };
    const before = state(db);
    const reopened = await s.start(/MigrationError: (Estrutura|Vínculo|Referências|Identificação|Revisão|Unicidade)/);
    assert.deepEqual(state(reopened), before);
  });
}

test('Formatação SQL equivalente conserva a identificação em reinicializações consecutivas', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  const before = s.snapshot(), identities = s.identities();
  db.exec('PRAGMA foreign_keys=OFF');
  reformat(db);
  for (let i = 0; i < 2; i++) {
    await s.start();
    assert.deepEqual(s.snapshot(), before);
    assert.deepEqual(s.identities(), identities);
    s.check();
  }
});

test('Versão 1 preserva snapshots e revisões na migração e no reinício da versão 7', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  db.exec("DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; DROP TABLE clinicas; DROP TABLE animal_situacao_historico; DROP TABLE animal_detalhes; PRAGMA user_version=1; UPDATE animais SET nome='Novo', cadastro_revisao=4 WHERE id=1");
  const before = [s.rows('animais'), s.identities(), s.snapshot()];
  const upgraded = await s.start();
  assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 7);
  assert.deepEqual(s.rows('animal_detalhes'), []);
  upgraded.exec("INSERT INTO animal_detalhes(animal_id, especie) VALUES(1, 'Canina')");
  for (const id of [1, 999]) {
    assert.throws(() => upgraded.exec('INSERT INTO animal_detalhes(animal_id) VALUES(' + id + ')'), /constraint/i);
  }
  assert.throws(() => upgraded.exec('UPDATE animal_detalhes SET idade=1'), /constraint/i);
  await s.start();
  assert.equal(s.rows('animal_detalhes')[0].especie, 'Canina');
  assert.deepEqual([s.rows('animais'), s.identities(), s.snapshot()], before);
  s.check();
});

test('Migração v1 inválida reverte tabela e versão e recusa estrutura parcial', async t => {
  const s = await sandbox(t);
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; DROP TABLE clinicas; DROP TABLE animal_situacao_historico; DROP TABLE animal_detalhes; PRAGMA user_version=1; DROP INDEX exames_baixa_id_unico');
  const failed = await s.start(/Unicidade/);
  assert.equal(failed.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(failed.prepare("SELECT 1 FROM sqlite_schema WHERE name='animal_detalhes'").get(), undefined);
  failed.exec('CREATE TABLE animal_detalhes(animal_id TEXT)');
  const partial = await s.start(/parcial/);
  partial.exec('PRAGMA user_version=2');
  await s.start(/incompatível na tabela animal_detalhes/);
});

test('Versão 2 para 7 mantém cadastro e exames, usa o último ID e preserva a cadeia no reinício', async t => {
  const s = await sandbox(t);
  const db = await s.start();
  await s.order({ nome: 'Sol', tutor: 'Elizabeth', telefone: '00000000001' });
  db.exec("DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; DROP TABLE clinicas; DROP TABLE animal_situacao_historico; PRAGMA user_version=2; UPDATE animais SET cadastro_revisao=4; INSERT INTO animal_detalhes(animal_id, especie) VALUES(1,'Felina')");
  const state = () => [s.snapshot(), s.rows('animais'), s.identities(), s.rows('animal_detalhes')];
  const before = state();
  const migrated = await s.start();
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 7);
  assert.deepEqual(state(), before);
  assert.deepEqual(s.rows('animal_situacao_historico'), []);
  assert.match(await s.html('/animais'), /Sol/);
  migrated.exec(`INSERT INTO animal_situacao_historico(animal_id,anterior,nova,acao,responsavel,registrado_em) VALUES
    (1,'ativo','arquivado','arquivar','admin','2025-01-03 12:00:00'),
    (1,'arquivado','falecido','falecimento','admin','2025-01-02 12:00:00')`);
  const events = s.rows('animal_situacao_historico');
  await s.start();
  assert.match(await s.html('/animais?situacao=falecido'), /Sol/);
  assert.doesNotMatch(await s.html('/animais?situacao=arquivado'), /Sol/);
  assert.deepEqual(s.rows('animal_situacao_historico'), events);
  assert.deepEqual(state(), before);
  s.check();
});

test('Falha da versão 2 para 7 reverte eventos, índice, gatilhos e versão', async t => {
  const s = await sandbox(t);
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; DROP TABLE clinicas; DROP TABLE animal_situacao_historico; PRAGMA user_version=2; DROP INDEX exames_baixa_id_unico');
  const before = s.rows('sqlite_schema');
  const failed = await s.start(/Unicidade/);
  assert.equal(failed.prepare('PRAGMA user_version').get().user_version, 2);
  assert.deepEqual(s.rows('sqlite_schema'), before);
  failed.exec('CREATE TABLE animal_situacao_historico(id INTEGER)');
  await s.start(/parcial/);
});

test('Versão 7 rejeita correção que não restaura a situação anterior', async t => {
  const s = await sandbox(t);
  const db = await s.start();
  await s.order({ nome: 'Sol', tutor: 'Elizabeth', telefone: '00000000001' });
  db.exec(`INSERT INTO animal_situacao_historico(animal_id,anterior,nova,acao,responsavel,justificativa) VALUES
    (1,'ativo','falecido','falecimento','admin',NULL),
    (1,'falecido','arquivado','corrigir','admin','Teste')`);
  await s.start(/inconsistente no histórico/);
});

test('Versão 3 para 7 preserva registros e não infere contas a partir dos exames', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; DROP TABLE clinicas; PRAGMA user_version=3');
  const before = [s.snapshot(), s.identities(), s.rows('animais'), s.rows('animal_situacao_historico')];
  for (let i = 0; i < 2; i++) {
    const current = await s.start();
    assert.equal(current.prepare('PRAGMA user_version').get().user_version, 7);
    assert.deepEqual(s.rows('clinicas'), []);
    assert.deepEqual([s.snapshot(), s.identities(), s.rows('animais'), s.rows('animal_situacao_historico')], before);
    s.check();
  }
});

test('Versão 3 reverte migração incompleta e recusa tabela de clínicas parcial', async t => {
  const s = await sandbox(t);
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; DROP TABLE clinicas; PRAGMA user_version=3; DROP INDEX exames_baixa_id_unico');
  const before = s.rows('sqlite_schema');
  const failed = await s.start(/Unicidade/);
  assert.equal(failed.prepare('PRAGMA user_version').get().user_version, 3);
  assert.deepEqual(s.rows('sqlite_schema'), before);
  failed.exec('CREATE TABLE clinicas(id TEXT)');
  await s.start(/parcial/);
});

test('RF09 importa apenas baixas documentadas e correções uma vez, sem atribuir forma ou responsável', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; PRAGMA user_version=4');
  const before = s.snapshot();
  for (let i = 0; i < 2; i++) {
    const current = await s.start();
    assert.equal(current.prepare('PRAGMA user_version').get().user_version, 7);
    assert.deepEqual(s.snapshot(), before);
    const receipts = s.rows('recebimentos');
    assert.equal(receipts.length, 2);
    assert.ok(receipts.every(r => r.forma === null && r.responsavel === null && r.operacao === null));
    assert.equal(receipts[0].valor_centavos, 12345);
    assert.equal(receipts[0].registrado_em, '2021-03-03 09:00:00');
    assert.equal(s.rows('estornos')[0].recebimento, receipts[1].id);
    const html = await s.html('/financeiro?clinica=ekovet&mes=2021-03&metodo=legado');
    assert.match(html, /123,45/);
    assert.doesNotMatch(html, /href="\/exames\/2"/);
    s.check();
  }
});

test('RF09 falha de migração reverte tabelas, índice e versão 4', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; DROP TABLE estornos; DROP TABLE recebimentos; PRAGMA user_version=4; DROP INDEX exames_baixa_id_unico');
  const schema = s.rows('sqlite_schema');
  const records = s.snapshot();
  const failed = await s.start(/Unicidade/);
  assert.deepEqual(s.rows('sqlite_schema'), schema);
  assert.deepEqual(s.snapshot(), records);
  assert.equal(failed.prepare('PRAGMA user_version').get().user_version, 4);
  failed.exec('CREATE TABLE recebimentos(id TEXT)');
  await s.start(/parcial/);
});

test('Montador migra v5 uma vez e mantém os registros e o rascunho no reinício', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; PRAGMA user_version=5');
  const before = s.snapshot();
  const next = await s.start();
  assert.equal(next.prepare('PRAGMA user_version').get().user_version, 7);
  assert.deepEqual(s.snapshot(), before);
  assert.deepEqual(s.rows('laudo_rascunhos'), []);
  next.exec("INSERT INTO laudo_rascunhos VALUES(1,1,'{}',CURRENT_TIMESTAMP)");
  const saved = s.rows('laudo_rascunhos');
  const restarted = await s.start();
  assert.deepEqual(s.rows('laudo_rascunhos'), saved);
  assert.deepEqual(restarted.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(s.snapshot(), before);
});

test('Montador reverte a migração v5 e recusa estrutura parcial', async t => {
  const s = await sandbox(t);
  seed(s.open());
  const db = await s.start();
  db.exec('DROP TABLE laudo_rascunho_imagens; DROP TABLE laudo_rascunhos; PRAGMA user_version=5; DROP INDEX exames_baixa_id_unico');
  const before = s.rows('sqlite_schema');
  const failed = await s.start(/Unicidade/);
  assert.equal(failed.prepare('PRAGMA user_version').get().user_version, 5);
  assert.deepEqual(s.rows('sqlite_schema'), before);
  failed.exec('CREATE TABLE laudo_rascunhos(id TEXT)');
  await s.start(/parcial/);
});

async function versionSix(s) {
  seed(s.open());
  const db = await s.start();
  db.exec(`DROP TABLE laudo_rascunho_imagens;
    CREATE TABLE laudo_rascunho_imagens (
      exame INTEGER NOT NULL REFERENCES laudo_rascunhos(exame),
      ordem INTEGER NOT NULL CHECK (ordem BETWEEN 1 AND 8),
      tipo TEXT NOT NULL CHECK (tipo IN ('image/png','image/jpeg')),
      bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 4194304),
      PRIMARY KEY (exame, ordem)
    );
    INSERT INTO laudo_rascunhos VALUES(1,4,'{"achados":"Texto anterior"}',CURRENT_TIMESTAMP);
    INSERT INTO laudo_rascunho_imagens VALUES(1,8,'image/png',x'010203');
    PRAGMA user_version=6`);
  return db;
}

test('v6 para v7 preserva JSON, revisão, bytes e ordem, inclusive ao reiniciar', async t => {
  const s = await sandbox(t);
  await versionSix(s);
  const snapshot = () => [s.snapshot(), s.rows('laudo_rascunhos'), s.rows('laudo_rascunho_imagens')];
  const before = snapshot();
  for (let i = 0; i < 2; i++) {
    const db = await s.start();
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7);
    assert.deepEqual(snapshot(), before);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  }
});

test('v7 reverte a reconstrução se a validação final falhar e recusa esquema v6 adulterado', async t => {
  const s = await sandbox(t);
  const db = await versionSix(s);
  db.exec('DROP INDEX exames_baixa_id_unico');
  const before = s.rows('sqlite_schema');
  const images = s.rows('laudo_rascunho_imagens');
  const failed = await s.start(/Unicidade/);
  assert.deepEqual(s.rows('sqlite_schema'), before);
  assert.deepEqual(s.rows('laudo_rascunho_imagens'), images);
  assert.equal(failed.prepare('PRAGMA user_version').get().user_version, 6);
  failed.exec('ALTER TABLE laudo_rascunho_imagens ADD COLUMN extra TEXT');
  await s.start(/incompatível/);
});
