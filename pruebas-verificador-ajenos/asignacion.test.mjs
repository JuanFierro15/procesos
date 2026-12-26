// C6: la asignacion no responde. Se demora el ayudante DESPUES de asignar, y se
// intenta romper el relanzamiento: cuantas veces corre el comando, el codigo, y
// una senal o el limite de tiempo mientras se espera o se descarta.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const RAIZ = new URL('..', import.meta.url);
const SOLO = { skip: process.platform !== 'win32' && 'solo Windows', timeout: 120000 };
const ANOTA = "require('fs').appendFileSync(process.argv[1], 'x\\n'); console.log('corrio'); process.exitCode = 7";

async function correr({ despues = 'System.Threading.Thread.Sleep(9000);', opciones = [], senal = false, comando = null, extra = {} } = {}) {
  const carpeta = await fsp.mkdtemp(path.join(os.tmpdir(), 'verif-asignar-'));
  try {
    await fsp.copyFile(new URL('con-limite.mjs', RAIZ), path.join(carpeta, 'con-limite.mjs'));
    await fsp.cp(new URL('lib', RAIZ), path.join(carpeta, 'lib'), { recursive: true });
    const cs = path.join(carpeta, 'lib', 'guardian.cs');
    const texto = await fsp.readFile(cs, 'utf8');
    const de = 'int error = Asignar(job, pid);';
    assert.equal(texto.split(de).length, 2);
    const asignado = path.join(carpeta, 'asignado');
    await fsp.writeFile(cs, texto.replace(de, () => `${de} File.WriteAllText(@"${asignado}", "x"); ${despues}`));
    const pedido = path.join(carpeta, 'senal');
    const precarga = path.join(carpeta, 'senal.mjs');
    await fsp.writeFile(
      precarga,
      `import { existsSync } from 'node:fs';
const s = setInterval(() => { if (existsSync(${JSON.stringify(pedido)})) { clearInterval(s); process.emit('SIGTERM'); } }, 50);
s.unref();
`,
    );
    const veces = path.join(carpeta, 'veces');
    const inicio = Date.now();
    const corrida = spawn(
      process.execPath,
      ['--import', pathToFileURL(precarga).href, path.join(carpeta, 'con-limite.mjs'), ...opciones, '--',
        ...(comando ? comando(veces) : [process.execPath, '-e', ANOTA, veces])],
      { env: { ...process.env, PROCESOS_ESTADO: path.join(carpeta, 'estado'), PROCESOS_POLL_MS: '200', ...extra }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let salida = '';
    let errores = '';
    corrida.stdout.on('data', (d) => { salida += d; });
    corrida.stderr.on('data', (d) => { errores += d; });
    const cerrado = new Promise((r) => corrida.on('close', r));
    if (senal) {
      while (!existsSync(asignado) && corrida.exitCode === null) await new Promise((r) => setTimeout(r, 50));
      // Que el observador alcance a ver al lanzador antes de la senal.
      await new Promise((r) => setTimeout(r, 2500));
      await fsp.writeFile(pedido, '');
    }
    const codigo = await cerrado;
    const lanzados = existsSync(veces) ? (await fsp.readFile(veces, 'utf8')).split('\n').filter(Boolean).length : 0;
    let registros = [];
    try {
      registros = (await fsp.readdir(path.join(carpeta, 'estado'))).filter((n) => n.endsWith('.json'));
    } catch {
      // Sin carpeta no hay registros.
    }
    return { codigo, lanzados, salida: salida.trim(), errores: errores.trim().split(/\r?\n/), registros: registros.length, ms: Date.now() - inicio };
  } finally {
    await fsp.rm(carpeta, { recursive: true, force: true });
  }
}

const AVISO = '[con-limite] no se pudo asignar el comando al job: sin respuesta';

test('asigna y no responde: el comando corre una sola vez y da su codigo', SOLO, async (t) => {
  const r = await correr();
  t.diagnostic(JSON.stringify(r));
  assert.deepEqual([r.codigo, r.salida, r.lanzados, r.errores, r.registros], [7, 'corrio', 1, [AVISO], 0]);
});

test('el limite de tiempo vence mientras se espera: 124 y el comando no se lanza', SOLO, async (t) => {
  const r = await correr({ opciones: ['--minutos', '0.04'] });
  t.diagnostic(JSON.stringify(r));
  assert.deepEqual([r.codigo, r.lanzados, r.registros], [124, 0, 0], r.errores.join('\n'));
  assert.deepEqual(r.errores.filter((l) => !/cerrado pid=/.test(l)), [AVISO, '[con-limite] tiempo agotado tras 0.04 min']);
});

test('con el comando en un solo argumento (shell) tambien se relanza una vez', SOLO, async (t) => {
  const r = await correr({ comando: (veces) => [`echo x>>"${veces}"& exit 7`] });
  t.diagnostic(JSON.stringify(r));
  assert.deepEqual([r.codigo, r.lanzados, r.errores], [7, 1, [AVISO]]);
});

test('si el comando no existe, el relanzamiento da 127 y lo dice', SOLO, async (t) => {
  const r = await correr({ comando: () => ['no-existe-verif.exe', 'a'] });
  t.diagnostic(JSON.stringify(r));
  assert.equal(r.codigo, 127, r.errores.join('\n'));
  assert.equal(r.errores[0], AVISO);
  assert.match(r.errores[1], /error del comando: .*ENOENT/);
});

// comando queda en null al descartar: si ademas falla la lista final, el lanzador
// sigue en la lista de reconocidos y el cierre no debe tropezar.
test('una senal mientras se espera y falla la lista final: 130 sin error al terminar', SOLO, async (t) => {
  const r = await correr({ senal: true, extra: { PROCESOS_PRUEBA_FALLA_LISTA: '1' } });
  t.diagnostic(JSON.stringify(r));
  assert.deepEqual([r.codigo, r.lanzados], [130, 0], r.errores.join('\n'));
  assert.equal(r.errores.filter((l) => /error al terminar/.test(l)).length, 0, r.errores.join('\n'));
});
