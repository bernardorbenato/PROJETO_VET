import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { constants, copyFileSync, existsSync, mkdirSync, realpathSync, unlinkSync, chmodSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const derive = promisify(scrypt);
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

export function parsePasswordHash(value) {
  const match = /^scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})$/.exec(value ?? '');
  if (!match) throw new Error('Hash de senha inválido; gere uma credencial com scripts/piloto.mjs.');
  return { salt: Buffer.from(match[1], 'hex'), key: Buffer.from(match[2], 'hex') };
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, 32, options);
  return `scrypt$32768$8$3$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, encoded) {
  const { salt, key } = parsePasswordHash(encoded);
  const actual = await derive(password, salt, key.length, options);
  return timingSafeEqual(actual, key);
}

// VACUUM INTO reads a consistent SQLite snapshot, including BLOBs and committed WAL data.
// Publish via COPYFILE_EXCL so neither backup nor restore can overwrite an existing file.
export function snapshotDatabase(source, destination) {
  const input = realpathSync(resolve(source));
  const requested = resolve(destination);
  mkdirSync(dirname(requested), { recursive: true, mode: 0o700 });
  const output = join(realpathSync(dirname(requested)), basename(requested));
  if (input === output || existsSync(output)) throw new Error('O destino deve ser um arquivo novo.');
  const temporary = join(dirname(output), `.snapshot-${randomUUID()}.sqlite`);
  let database;
  try {
    database = new DatabaseSync(input, { readOnly: true });
    if (database.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
      throw new Error('A integridade do banco de origem não passou.');
    }
    database.prepare('VACUUM INTO ?').run(temporary);
    database.close();
    database = undefined;
    database = new DatabaseSync(temporary, { readOnly: true });
    if (database.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
      throw new Error('A integridade da cópia não passou.');
    }
    database.close();
    database = undefined;
    chmodSync(temporary, 0o600);
    copyFileSync(temporary, output, constants.COPYFILE_EXCL);
    const descriptor = openSync(output, 'r+');
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    return output;
  } finally {
    database?.close();
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [command, source, destination, ...extra] = process.argv.slice(2);
    if (command === 'credencial' && process.argv.length === 3) {
      const password = randomBytes(24).toString('base64url');
      console.log('Senha (entregue somente à pessoa autorizada): ' + password);
      console.log('Hash (configure como segredo no serviço): ' + await hashPassword(password));
    } else if (['backup', 'restaurar'].includes(command) && source && destination && !extra.length) {
      console.log('Cópia consistente criada em: ' + snapshotDatabase(source, destination));
    } else {
      throw new Error('Uso: node scripts/piloto.mjs credencial | backup ORIGEM DESTINO_NOVO | restaurar BACKUP DESTINO_NOVO');
    }
  } catch (failure) {
    console.error(failure.message);
    process.exitCode = 1;
  }
}
