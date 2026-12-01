import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';

mkdirSync(new URL('./data/', import.meta.url), { recursive: true });
const db = new DatabaseSync(new URL('./data/teste.sqlite', import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, '').split('/').map(decodeURIComponent).join('/'));
db.exec(`
  CREATE TABLE IF NOT EXISTS animais (
    id INTEGER PRIMARY KEY, nome TEXT NOT NULL, tutor TEXT NOT NULL, telefone TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS exames (
    id INTEGER PRIMARY KEY, animal INTEGER NOT NULL REFERENCES animais(id),
    tipo TEXT NOT NULL, motivo TEXT NOT NULL, solicitante TEXT NOT NULL,
    criado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, publicado INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS arquivos (
    id INTEGER PRIMARY KEY, exame INTEGER NOT NULL REFERENCES exames(id),
    tipo TEXT NOT NULL, bytes BLOB NOT NULL
  );
`);

const accounts = new Map([
  ['admin', 'Veterinária'],
  ['ekovet', 'Ekovet · teste'],
  ['outra-clinica', 'Outra clínica · teste'],
  ['vet-autonomo', 'Veterinário autônomo · teste']
]);
const sessions = new Map();
const mime = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const esc = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const get = (sql, ...params) => db.prepare(sql).get(...params);
const all = (sql, ...params) => db.prepare(sql).all(...params);
const run = (sql, ...params) => db.prepare(sql).run(...params);
const input = (form, name, max) => String(form.get(name) ?? '').trim().slice(0, max);
const allowed = (user, exam) => exam && (user === 'admin' || exam.publicado && exam.solicitante === user);
const error = (message, status = 400) => Object.assign(new Error(message), { status });

function page(title, body, user) {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} | Portal de Exames</title>
  <style>
    *{box-sizing:border-box}body{margin:0;background:#f1f6f5;color:#152e32;font:16px/1.5 system-ui,sans-serif}
    header{background:#103638;color:white;padding:16px max(20px, calc((100% - 880px)/2));display:flex;gap:16px;align-items:center;justify-content:space-between}
    header a{color:white;text-decoration:none;font-weight:750}header form{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
    main{max-width:920px;margin:auto;padding:32px 20px}h1{line-height:1.15;margin:0 0 20px}h2{font-size:20px}
    section,article{background:white;border:1px solid #cfdfdc;border-radius:14px;padding:20px;margin:14px 0}
    .row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
    label{display:grid;gap:4px;font-weight:600;margin:12px 0}input,select,textarea,button,.button{font:inherit;padding:10px 12px;border-radius:8px}
    input,select,textarea{width:100%;min-width:0;border:1px solid #809a97;background:white;color:inherit}
    button,.button{display:inline-block;border:0;background:#116352;color:white;text-decoration:none;cursor:pointer;font-weight:650}
    header button{background:#daeae7;color:#103638}a{color:#075748}img{max-width:100%;height:auto}
    .status{background:#e5f3ee;padding:4px 10px;border-radius:20px;font-weight:600}.muted{color:#425e62}p{overflow-wrap:anywhere}
  </style>
  <header><a href="/">Portal de Exames</a>${user ? `<form method="post" action="/sair"><span>${esc(accounts.get(user))}</span><button>Sair</button></form>` : ''}</header>
  <main><h1>${esc(title)}</h1>${body}</main></html>`;
}

function send(res, status, body, type = 'text/html; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

function redirect(res, location, cookie) {
  res.writeHead(303, { Location: location, ...(cookie ? { 'Set-Cookie': cookie } : {}) });
  res.end();
}

async function formData(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 25 * 1024 * 1024) {
      // Drain the remainder so the browser receives the error page.
      continue;
    }
    chunks.push(chunk);
  }
  if (bytes > 25 * 1024 * 1024) throw error('O envio excedeu 25 MB.', 413);
  try {
    return await new Response(Buffer.concat(chunks), {
      headers: { 'Content-Type': req.headers['content-type'] ?? '' }
    }).formData();
  } catch {
    throw error('Não foi possível ler o formulário.');
  }
}

function formatDate(value) {
  return new Date(value.replace(' ', 'T') + 'Z').toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short'
  });
}

function examCard(exam) {
  return `<article class="row"><div><strong>${esc(exam.tipo)} · ${esc(exam.nome)}</strong>
    <div class="muted">${esc(exam.tutor)} · Pedido em ${formatDate(exam.criado)}</div></div>
    <span class="status">${exam.publicado ? 'Publicado' : 'Aguardando laudo'}</span>
    <a href="/exames/${exam.id}">Abrir prontuário</a></article>`;
}

function newExam(animalId, tutorId) {
  const tutor = get('SELECT * FROM tutores WHERE id = ?', tutorId);
  const animals = tutor ? all('SELECT * FROM animais WHERE tutor_id = ? ORDER BY nome, id', tutor.id) : all('SELECT * FROM animais ORDER BY nome, id');
  const options = animals.map(a =>
    `<option value="${a.id}" ${a.id === animalId ? 'selected' : ''}>${esc(a.nome)} · ${esc(a.tutor)}</option>`).join('');
  const requesters = [...accounts].filter(([id]) => id !== 'admin').map(([id, label]) =>
    `<option value="${id}">${esc(label)}</option>`).join('');
  return `<section><form method="post" action="/exames">
    <label>Animal cadastrado<select name="animal"><option value="">Fazer cadastro rápido</option>${options}</select></label>
    <fieldset id="cadastro"><legend>Cadastro rápido</legend>
    <label>Nome do animal<input name="nome" maxlength="100"></label>
    <label>Nome do tutor<input name="tutor" maxlength="100" value="${esc(tutor?.nome ?? '')}" ${tutor ? 'readonly' : ''}></label>
    <label>Telefone fictício<input name="telefone" inputmode="tel" maxlength="30" value="${esc(tutor?.telefone ?? '')}" ${tutor ? 'readonly' : ''}></label></fieldset>
    <label>Tipo de exame<select name="tipo"><option>Ultrassom</option><option>Raio-X</option></select></label>
    <label>Solicitante<select name="solicitante"><option value="">Tutor direto</option>${requesters}</select></label>
    <label>Motivo do pedido<textarea name="motivo" maxlength="1000" required></textarea></label>
    <button>Salvar pedido</button>
    </form></section>
    <script>
      const animal = document.querySelector('[name=animal]');
      const cadastro = document.querySelector('#cadastro');
      function atualizarCadastro() {
        cadastro.hidden = cadastro.disabled = Boolean(animal.value);
        cadastro.querySelectorAll('input').forEach(input => input.required = !animal.value);
      }
      animal.addEventListener('change', atualizarCadastro);
      atualizarCadastro();
    </script>`;
}

async function createExam(req, res) {
  const form = await formData(req);
  const type = input(form, 'tipo', 30);
  const reason = input(form, 'motivo', 1000);
  const requester = input(form, 'solicitante', 30);
  const selected = input(form, 'animal', 20);
  const name = input(form, 'nome', 100);
  const owner = input(form, 'tutor', 100);
  const phone = input(form, 'telefone', 30);
  if (!['Ultrassom', 'Raio-X'].includes(type) || !reason ||
      (requester && (!accounts.has(requester) || requester === 'admin'))) throw error('Confira os dados do exame.');
  if (selected ? !get('SELECT id FROM animais WHERE id = ?', selected) : !name || !owner || !phone) {
    throw error('Selecione um animal ou preencha o cadastro rápido.');
  }
  db.exec('BEGIN');
  let exam;
  try {
    let animal = selected;
    if (!animal) {
      run('INSERT OR IGNORE INTO tutores (nome, telefone) VALUES (?, ?)', owner, phone);
      const tutor = get('SELECT id FROM tutores WHERE nome = ? AND telefone = ?', owner, phone);
      animal = run('INSERT INTO animais (nome, tutor, telefone, tutor_id) VALUES (?, ?, ?, ?)', name, owner, phone, tutor.id).lastInsertRowid;
    }
    exam = run('INSERT INTO exames (animal, tipo, motivo, solicitante) VALUES (?, ?, ?, ?)', animal, type, reason, requester);
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + exam.lastInsertRowid);
}

function animalHistory(id) {
  return all('SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal WHERE e.animal = ? ORDER BY e.id DESC', id);
}

function chart(exam, user) {
  const previous = animalHistory(exam.animal).filter(item => item.id < exam.id && allowed(user, item));
  return `<section><h2>${esc(exam.tipo)}</h2>
    <p>Tutor · ${esc(exam.tutor)}</p>
    <p>Pedido em ${formatDate(exam.criado)}</p>
    <h3>Motivo do exame</h3><p>${esc(exam.motivo)}</p>
    <a class="button" href="/exames/${exam.id}/laudo">${exam.publicado ? 'Abrir laudo' : 'Anexar e publicar laudo'}</a>
    ${user === 'admin' ? `<p><a href="/animais/${exam.animal}">Ver histórico completo do animal</a></p>` : ''}</section>
    <h2>Exames anteriores</h2>
    ${previous.map(item => examCard(item)).join('') || '<p>Nenhum exame anterior disponível.</p>'}`;
}

function tutorList(params) {
  const query = input(params, 'busca', 100).toLowerCase();
  const tutors = all('SELECT * FROM tutores ORDER BY nome, id').filter(tutor =>
    tutor.nome.toLowerCase().includes(query) || tutor.telefone.includes(query));
  return `<section><form action="/tutores"><label>Buscar por nome ou telefone
    <input name="busca" value="${esc(query)}"></label><button>Buscar</button></form></section>
    <section><h2>Novo tutor</h2><form method="post" action="/tutores">
    <label>Nome<input name="nome" maxlength="100" required></label>
    <label>Telefone fictício<input name="telefone" type="tel" maxlength="30" required></label>
    <button>Cadastrar tutor</button></form></section>
    ${tutors.map(tutor => `<article><a href="/tutores/${tutor.id}">${esc(tutor.nome)}</a> · ${esc(tutor.telefone)}</article>`).join('') || '<p>Nenhum tutor encontrado.</p>'}`;
}

function tutorDetail(tutor) {
  const animals = all('SELECT * FROM animais WHERE tutor_id = ? ORDER BY nome, id', tutor.id);
  return `<p><a href="/tutores">Voltar aos tutores</a></p>
    <p>Telefone · ${esc(tutor.telefone)}</p>
    <a class="button" href="/novo?tutor=${tutor.id}">Registrar exame</a>
    <h2>Animais do tutor</h2>${animals.map(animal => `<section>
    <h3><a href="/animais/${animal.id}">${esc(animal.nome)}</a></h3>
    ${animalHistory(animal.id).map(examCard).join('') || '<p>Nenhum exame registrado.</p>'}</section>`).join('') || '<p>Nenhum animal cadastrado.</p>'}`;
}

function examDetail(exam, user) {
  const assets = all('SELECT id, tipo FROM arquivos WHERE exame = ? ORDER BY id', exam.id);
  const pdf = assets.find(file => file.tipo === 'application/pdf');
  const images = assets.filter(file => file.tipo !== 'application/pdf');
  return `<section><p><strong>Tutor</strong> · ${esc(exam.tutor)}</p>
    <p><strong>Solicitante</strong> · ${esc(accounts.get(exam.solicitante) ?? 'Tutor direto')}</p>
    <p><strong>Motivo</strong> · ${esc(exam.motivo)}</p>
    ${user === 'admin' ? `<a href="/animais/${exam.animal}">Histórico do animal</a>` : ''}</section>
    ${pdf ? `<section><h2>Laudo publicado</h2><a class="button" href="/arquivos/${pdf.id}">Abrir PDF</a>
      ${images.map((img, i) => `<p><a href="/arquivos/${img.id}"><img loading="lazy" src="/arquivos/${img.id}" alt="Ampliar imagem ${i + 1}"></a></p>`).join('')}</section>` : ''}
    ${user === 'admin' && exam.publicado && pdf ? `<section><h2>Substituir PDF</h2>
    <form method="post" enctype="multipart/form-data" action="/exames/${exam.id}/substituir-pdf">
    <label>PDF corrigido<input type="file" name="pdf" accept="application/pdf,.pdf" required></label>
    <p>As imagens anexadas serão mantidas. O PDF atual será substituído após a validação do envio, sem guardar versões anteriores.</p>
    <p class="muted">Use arquivos fictícios. Limite de 25 MB por envio.</p><button>Substituir PDF</button></form></section>` : ''}
    ${user === 'admin' && !exam.publicado ? `<section><h2>Publicar laudo</h2>
    <form method="post" enctype="multipart/form-data" action="/exames/${exam.id}/publicar">
    <label>Laudo em PDF<input type="file" name="pdf" accept="application/pdf,.pdf" required></label>
    <label>Imagens separadas<input type="file" name="imagens" accept="image/jpeg,image/png,image/webp" multiple></label>
    <p class="muted">Use arquivos fictícios. Limite de 25 MB por envio.</p><button>Publicar</button></form></section>` : ''}`;
}

async function replacePdf(req, res, exam) {
  const pdf = get('SELECT id FROM arquivos WHERE exame = ? AND tipo = ? ORDER BY id LIMIT 1', exam.id, 'application/pdf');
  if (!exam.publicado || !pdf) throw error('Este exame ainda não tem um PDF publicado para substituir.', 409);
  const form = await formData(req);
  const file = form.get('pdf');
  if (form.getAll('pdf').length !== 1 || !(file instanceof File) ||
      file.type !== 'application/pdf' || !file.size) {
    throw error('Anexe um único PDF corrigido, com conteúdo.');
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  // Check both ends; the MIME type alone also accepts renamed or truncated files.
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.subarray(0, 16).toString('latin1')) ||
      !/%%EOF[\t\n\f\r ]*$/.test(bytes.subarray(-1024).toString('latin1'))) {
    throw error('O arquivo não contém um PDF completo.');
  }
  db.exec('BEGIN');
  try {
    if (!run('UPDATE arquivos SET bytes = ? WHERE id = ? AND exame = ? AND tipo = ?',
      bytes, pdf.id, exam.id, 'application/pdf').changes) {
      throw error('O PDF publicado não foi encontrado para substituição.', 409);
    }
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + exam.id + '/laudo?pdf=substituido');
}

async function publish(req, res, id) {
  const form = await formData(req);
  const pdf = form.get('pdf');
  const images = form.getAll('imagens').filter(item => item.size !== 0);
  if (!(pdf instanceof File) || pdf.type !== 'application/pdf' || !pdf.size ||
      images.some(item => !(item instanceof File) || !mime.has(item.type) || item.type === 'application/pdf')) {
    throw error('Anexe um PDF e use imagens JPG, PNG ou WebP.');
  }
  const assets = await Promise.all([pdf, ...images].map(async file => ({
    type: file.type, bytes: Buffer.from(await file.arrayBuffer())
  })));
  db.exec('BEGIN');
  try {
    if (!run('UPDATE exames SET publicado = 1 WHERE id = ? AND publicado = 0', id).changes) {
      throw error('Este laudo já foi publicado.', 409);
    }
    for (const asset of assets) run('INSERT INTO arquivos (exame, tipo, bytes) VALUES (?, ?, ?)', id, asset.type, asset.bytes);
    db.exec('COMMIT');
  } catch (failure) {
    db.exec('ROLLBACK');
    throw failure;
  }
  redirect(res, '/exames/' + id + '/laudo');
}

db.exec('CREATE TABLE IF NOT EXISTS tutores (id INTEGER PRIMARY KEY, nome TEXT NOT NULL, telefone TEXT NOT NULL, UNIQUE(nome, telefone))');
if (!all('PRAGMA table_info(animais)').some(column => column.name === 'tutor_id')) {
  db.exec(`
    BEGIN;
    ALTER TABLE animais ADD COLUMN tutor_id INTEGER REFERENCES tutores(id);
    INSERT OR IGNORE INTO tutores (nome, telefone) SELECT tutor, telefone FROM animais;
    UPDATE animais SET tutor_id = (SELECT id FROM tutores WHERE nome = animais.tutor AND telefone = animais.telefone);
    COMMIT;
  `);
}

const host = process.env.VET_TEST_HOST || '127.0.0.1';
const port = Number(process.env.VET_TEST_PORT || 4177);
createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  const token = req.headers.cookie?.match(/(?:^|; )vet_teste=([^;]+)/)?.[1];
  const user = sessions.get(token);
  try {
    const url = new URL(req.url, 'http://local');
    const path = url.pathname;
    if (req.method === 'POST' && req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
      throw error('Origem inválida.', 403);
    }
    if (path === '/entrar' && req.method === 'POST') {
      const form = await formData(req);
      const account = form.get('conta');
      if (!accounts.has(account) || form.get('senha') !== 'teste-vet-2027') throw error('Conta ou senha inválida.', 401);
      sessions.delete(token);
      const session = randomUUID();
      sessions.set(session, account);
      return redirect(res, '/', 'vet_teste=' + session + '; HttpOnly; SameSite=Strict; Path=/');
    }
    if (!user) {
      if (path !== '/' || req.method !== 'GET') throw error('Entre para acessar esta página.', 401);
      return send(res, 200, page('Entrar no ambiente de teste', `<section><p>Use somente dados fictícios.</p>
        <form method="post" action="/entrar"><label>Conta de teste<select name="conta">
        ${[...accounts].map(([id, label]) => `<option value="${id}">${esc(label)}</option>`).join('')}
        </select></label><label>Senha<input type="password" name="senha" required></label><button>Entrar</button></form></section>`));
    }
    if (path === '/sair' && req.method === 'POST') {
      sessions.delete(token);
      return redirect(res, '/', 'vet_teste=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/');
    }
    if (path === '/' && req.method === 'GET') {
      const query = 'SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal';
      const exams = user === 'admin'
        ? all(query + ' ORDER BY e.publicado ASC, e.id DESC')
        : all(query + ' WHERE e.publicado = 1 AND e.solicitante = ? ORDER BY e.id DESC', user);
      return send(res, 200, page('Exames', `${user === 'admin' ? '<a class="button" href="/novo">Novo exame</a> <a href="/tutores">Tutores</a>' : ''}
        ${exams.map(examCard).join('') || '<section>Nenhum exame disponível.</section>'}`, user));
    }
    if (path === '/novo' && req.method === 'GET' && user === 'admin') {
      return send(res, 200, page('Novo exame', newExam(Number(url.searchParams.get('animal')), Number(url.searchParams.get('tutor'))), user));
    }
    if (path === '/exames' && req.method === 'POST' && user === 'admin') return await createExam(req, res);
    const examPath = path.match(/^\/exames\/(\d+)(\/publicar|\/laudo|\/substituir-pdf)?$/);
    if (examPath) {
      const exam = get('SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal WHERE e.id = ?', examPath[1]);
      if (!allowed(user, exam)) throw error('Exame não encontrado.', 404);
      if (examPath[2] === '/substituir-pdf' && req.method === 'POST') {
        if (user !== 'admin') throw error('Página não encontrada.', 404);
        return await replacePdf(req, res, exam);
      }
      if (examPath[2] === '/publicar' && req.method === 'POST' && user === 'admin') return await publish(req, res, exam.id);
      if (!examPath[2] && req.method === 'GET') return send(res, 200, page('Prontuário de ' + exam.nome, chart(exam, user), user));
      if (examPath[2] === '/laudo' && req.method === 'GET') {
        const notice = user === 'admin' && url.searchParams.get('pdf') === 'substituido'
          ? '<p role="status">PDF substituído. As imagens anexadas foram mantidas.</p>' : '';
        return send(res, 200, page('Laudo · ' + exam.nome, `<p><a href="/exames/${exam.id}">Voltar ao prontuário</a></p>` + notice + examDetail(exam, user), user));
      }
    }
    const tutorPath = path.match(/^\/tutores\/(\d+)$/);
    if (user === 'admin' && path === '/tutores' && req.method === 'POST') {
      const form = await formData(req);
      const name = input(form, 'nome', 100);
      const phone = input(form, 'telefone', 30);
      if (!name || !phone) throw error('Informe nome e telefone.');
      run('INSERT OR IGNORE INTO tutores (nome, telefone) VALUES (?, ?)', name, phone);
      return redirect(res, '/tutores/' + get('SELECT id FROM tutores WHERE nome = ? AND telefone = ?', name, phone).id);
    }
    if (user === 'admin' && path === '/tutores' && req.method === 'GET') {
      return send(res, 200, page('Tutores', tutorList(url.searchParams), user));
    }
    if (user === 'admin' && tutorPath && req.method === 'GET') {
      const tutor = get('SELECT * FROM tutores WHERE id = ?', tutorPath[1]);
      if (!tutor) throw error('Tutor não encontrado.', 404);
      return send(res, 200, page(tutor.nome, tutorDetail(tutor), user));
    }
    const animalPath = path.match(/^\/animais\/(\d+)$/);
    if (animalPath && user === 'admin' && req.method === 'GET') {
      const animal = get('SELECT * FROM animais WHERE id = ?', animalPath[1]);
      if (!animal) throw error('Animal não encontrado.', 404);
      const exams = all('SELECT e.*, a.nome, a.tutor FROM exames e JOIN animais a ON a.id = e.animal WHERE a.id = ? ORDER BY e.id DESC', animal.id);
      return send(res, 200, page('Histórico de ' + animal.nome,
        `<a class="button" href="/novo?animal=${animal.id}">Registrar outro exame</a>${exams.map(examCard).join('')}`, user));
    }
    const filePath = path.match(/^\/arquivos\/(\d+)$/);
    if (filePath && req.method === 'GET') {
      const file = get('SELECT f.*, e.solicitante, e.publicado FROM arquivos f JOIN exames e ON e.id = f.exame WHERE f.id = ?', filePath[1]);
      if (!allowed(user, file)) throw error('Arquivo não encontrado.', 404);
      return send(res, 200, file.bytes, file.tipo);
    }
    throw error('Página não encontrada.', 404);
  } catch (failure) {
    if (!failure.status) console.error(failure);
    send(res, failure.status || 500, page('Não foi possível concluir', `<p>${esc(failure.status ? failure.message : 'Erro interno.')}</p><a href="/">Voltar aos exames</a>`, user));
  }
}).listen(port, host, () => console.log(`Portal de teste disponível em http://${host}:${port}`));
