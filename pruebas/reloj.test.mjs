// En Linux, un salto del reloj corre la hora de inicio que ps da de cada proceso.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { conLimiteVivo, listarProcesos } from '../lib/procesos.mjs';
import { HUERFANOS, borrarEstado, crearEstado, entorno, escribirRegistroFalso, registrosDe } from './ayudas.mjs';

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

test('en Linux, con otra hora, decide el comando del dueno del PID', () => {
  for (const [comando, vivo] of [
    ['node con-limite.mjs -- otro', true],
    ['con-limite.mjs', true],
    ['node ./con-limite.mjs --minutos 1 -- otro', true],
    [`node /home/u/bin/limite -- ${COMANDO}`, true],
    [`node /home/u/bin/limite -- ${COMANDO} mas`, false],
    [`node /home/u/bin/limite ${COMANDO}`, false],
    [COMANDO, false],
    ['node mi-con-limite.mjs', false],
    ['node con-limite.mjs.txt', false],
    ['node con-limitexmjs', false],
    ['[node] <defunct>', false],
    ['', false],
  ]) {
    assert.equal(conLimiteVivo(REGISTRO, duenoDelPid(comando), true), vivo, comando);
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

test('ps da el comando completo aunque COLUMNS sea chico', { skip: process.platform !== 'linux' && 'solo Linux' }, async () => {
  const antes = process.env.COLUMNS;
  process.env.COLUMNS = '45';
  try {
    const yo = (await listarProcesos()).find(({ pid }) => pid === process.pid);
    assert.match(yo.comando, /reloj\.test\.mjs/);
  } finally {
    if (antes === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = antes;
  }
});
