// En Linux, un salto del reloj corre la hora de inicio que ps da de cada proceso.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { conLimiteVivo, listarProcesos } from '../lib/procesos.mjs';
import {
  CON_LIMITE,
  HUERFANOS,
  borrarEstado,
  crearEstado,
  entorno,
  escribirRegistroFalso,
  esperar,
  registrosDe,
} from './ayudas.mjs';

const T = 1_800_000_000_000;
const COMANDO = 'node trabajo.mjs --rapido';
const REGISTRO = { version: 2, pid: 100, inicioMs: T, comando: COMANDO, etiqueta: '' };
const SUYO = { pid: 200, ppid: 100, nombre: 'node', comando: COMANDO, inicioMs: T + 1000 };
const duenoDelPid = (comando, salto = 5000, pid = 100) => [{ pid, ppid: 1, nombre: 'node', comando, inicioMs: T + salto }];

test('en Linux, un con-limite con otra hora sigue vivo', () => {
  for (const salto of [5000, -5000, 2001, -2001, 36e5]) {
    const lista = duenoDelPid(`node /opt/procesos/con-limite.mjs -- ${COMANDO}`, salto);
    assert.equal(conLimiteVivo(REGISTRO, lista, true), true, `salto ${salto}`);
    assert.equal(conLimiteVivo(REGISTRO, lista, false), false, `salto ${salto}, en los demas`);
  }
});

test('en Linux, con otra hora, decide si el comando del dueno del PID lleva un -- entre espacios', () => {
  for (const [comando, vivo] of [
    ['node con-limite.mjs -- otro', true],
    ['node /home/u/bin/limite --minutos 1 -- node -e a? b', true],
    ['node con-limite.mjs --', true],
    ['git checkout -- archivo', true],
    ['vim /opt/procesos/con-limite.mjs', false],
    [`node con-limite.mjs ${COMANDO}`, false],
    ['node con-limite.mjs --minutos 1', false],
    ['node a--b', false],
    ['node a-- b', false],
    ['-- a', false],
    ['[node] <defunct>', false],
    ['', false],
    [undefined, false],
  ]) {
    assert.equal(conLimiteVivo(REGISTRO, duenoDelPid(comando), true), vivo, comando);
  }
});

test('en Linux, no importa que el registro no traiga comando o lo traiga vacio', () => {
  for (const comando of [undefined, '']) {
    const registro = { ...REGISTRO, comando };
    assert.equal(conLimiteVivo(registro, duenoDelPid('node servidor.mjs'), true), false);
    assert.equal(conLimiteVivo(registro, duenoDelPid('node limite --'), true), true);
  }
});

test('un con-limite con otro PID no cuenta, ni con la misma hora', () => {
  const comando = `node con-limite.mjs -- ${COMANDO}`;
  for (const salto of [0, 5000]) assert.equal(conLimiteVivo(REGISTRO, duenoDelPid(comando, salto, 101), true), false);
});

// Corre huerfanos.mjs como si el equipo fuera `so`, con el sistema simulado.
async function cerrarEn(so, procesos) {
  const estado = await crearEstado();
  try {
    await escribirRegistroFalso(estado, { ...REGISTRO, descendientes: [SUYO] });
    const simulado = new URL('./sistema-simulado.mjs', import.meta.url).href;
    const precarga = `
      import { registerHooks } from 'node:module';
      Object.defineProperty(process, 'platform', { value: ${JSON.stringify(so)} });
      registerHooks({
        resolve: (cual, contexto, seguir) =>
          cual === './lib/procesos.mjs' ? { url: ${JSON.stringify(simulado)}, shortCircuit: true } : seguir(cual, contexto),
      });`;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--import', `data:text/javascript,${encodeURIComponent(precarga)}`, HUERFANOS, '--cerrar'],
      { encoding: 'utf8', env: entorno(estado, { SIMULADOS: JSON.stringify(procesos) }), windowsHide: true },
    );
    assert.deepEqual([status, stderr], [0, '']);
    return { salida: stdout, registros: (await registrosDe(estado)).length };
  } finally {
    await borrarEstado(estado);
  }
}

// Los suyos se vuelven a anotar en cada lista: su hora en el registro ya es la nueva.
const conLimite = duenoDelPid(`node /opt/con-limite.mjs -- ${COMANDO}`)[0];
const CERRADO = { salida: 'se cierra 200\ncerrados: 1\n', registros: 0 };
const INTACTO = { salida: 'cerrados: 0\n', registros: 1 };

test('en Linux, --cerrar no toca una corrida viva tras un salto del reloj', async () => {
  assert.deepEqual(await cerrarEn('linux', [conLimite, SUYO]), INTACTO);
});

test('en Linux, --cerrar cierra la corrida si su con-limite murio, tambien si otro tiene su PID', async () => {
  assert.deepEqual(await cerrarEn('linux', [SUYO]), CERRADO);
  assert.deepEqual(await cerrarEn('linux', [{ ...conLimite, comando: 'node servidor.mjs' }, SUYO]), CERRADO);
});

test('en Windows y macOS se decide como antes: con otra hora es otro proceso', async () => {
  for (const so of ['win32', 'darwin']) assert.deepEqual(await cerrarEn(so, [conLimite, SUYO]), CERRADO, so);
});

const SOLO_LINUX = { skip: process.platform !== 'linux' && 'solo Linux', timeout: 60000 };

for (const [caso, argumentos] of [
  ['con un comando de varias lineas y un argumento vacio al final', ['--', process.execPath, '-e', 'setInterval(() => {\n}, 1000)', '']],
  ['con una etiqueta de varias lineas', ['--etiqueta', 'a\nb', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)']],
]) {
  test(`en Linux, ps deja reconocer a un con-limite real por un enlace, ${caso}`, SOLO_LINUX, async (t) => {
    const estado = await crearEstado();
    const antes = process.env.COLUMNS;
    let corrida = null;
    t.after(async () => {
      if (antes === undefined) delete process.env.COLUMNS;
      else process.env.COLUMNS = antes;
      try {
        // Con `detached` es su propio grupo: tambien cae el comando que lanzo.
        if (corrida) process.kill(-corrida.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      await borrarEstado(estado);
    });
    const enlace = path.join(estado, 'limite');
    await fsp.symlink(CON_LIMITE, enlace);
    // El limite es por si cortan la prueba: con `detached` no le llega el Ctrl+C.
    corrida = spawn(process.execPath, [enlace, '--minutos', '2', ...argumentos], {
      env: entorno(estado),
      stdio: 'ignore',
      detached: true,
    });
    const cerrado = new Promise((resolver) => corrida.on('close', resolver));
    let registro = null;
    await esperar(async () => Boolean((registro = (await registrosDe(estado))[0]?.datos)), {
      limiteMs: 30000,
      descripcion: 'el registro',
    });
    // Un ancho chico recortaria el comando.
    process.env.COLUMNS = '45';
    const lista = await listarProcesos();
    assert.equal(registro.pid, corrida.pid);
    assert.equal(conLimiteVivo({ ...registro, inicioMs: registro.inicioMs - 5000 }, lista), true);
    corrida.kill('SIGTERM');
    await cerrado;
  });
}
