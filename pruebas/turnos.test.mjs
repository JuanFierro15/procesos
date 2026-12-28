// Los turnos con procesos de verdad: quien entra, en que orden y con que tope.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { esWindows } from '../lib/procesos.mjs';
import {
  HUERFANOS,
  RAIZ,
  ejecutarArchivo,
  escribirScript,
  estaVivo,
  limpiarVigilados,
  matarSolo,
  registrosDe,
} from './ayudas.mjs';
import { TIEMPO, TURNOS_MJS, conCarpetas, deAUno } from './turnos-ayudas.mjs';

afterEach(limpiarVigilados);

// Sin con-limite, para que quepan muchos: piden el turno a la misma hora y lo toman.
const MUCHOS = `
import { appendFileSync } from 'node:fs';
const [, , biblioteca, bitacora, nombre, cuandoMs] = process.argv;
const { tomarTurnos } = await import(biblioteca);
const anotar = (que) => appendFileSync(bitacora, que + ' ' + nombre + '\\n');
while (Date.now() < Number(cuandoMs));
const turnos = await tomarTurnos(['suite'], { esperaMs: 60000, datos: {}, avisar: () => {} });
anotar('entra');
await new Promise((resolver) => setTimeout(resolver, 20));
anotar('sale');
await turnos.soltar();
`;

test('muchos a la vez: entran todos y nunca dos juntos', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const muchos = await escribirScript(yo.estado, 'muchos.mjs', MUCHOS);
    const biblioteca = pathToFileURL(path.join(RAIZ, 'lib', 'turnos.mjs')).href;
    const cuando = String(Date.now() + 2500);
    const resultados = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        ejecutarArchivo(muchos, [biblioteca, path.join(yo.estado, 'bitacora.txt'), `p${i}`, cuando], { env: yo.deTurnos() }),
      ),
    );
    for (const { codigo, errores } of resultados) assert.equal(codigo, 0, errores);
    deAUno(await yo.bitacora(), 12);
    assert.deepEqual(await yo.archivos(), []);
  });
});

test('se entra por orden de llegada, y el que espera y muere no bloquea a los de atras', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const primero = yo.correr('primero', ['--turno', 'suite']);
    await yo.entro('primero');
    const enFila = {};
    for (const nombre of ['b', 'c', 'd', 'e', 'f']) {
      enFila[nombre] = yo.correr(nombre, ['--turno', 'suite'], { ms: 100 });
      await enFila[nombre].dice(/esperando el turno suite: lo tiene primero \(pid \d+\), desde hace menos de 1 min/);
    }
    assert.match(enFila.d.errores, /hay 2 mas antes en la fila\. Se espera hasta 60 min/);

    const vista = await ejecutarArchivo(TURNOS_MJS, [], { env: yo.deTurnos() });
    const lineas = vista.salida.trim().split(/\r?\n/);
    assert.equal(lineas.length, 8, vista.salida);
    assert.equal(lineas[0], 'gemini: libre');
    assert.match(lineas[1], new RegExp(`^suite: lo tiene hace menos de 1 min, primero: .+ \\(pid ${primero.proceso.pid}, en `));
    assert.match(lineas[2], new RegExp(`^  1\\. espera hace menos de 1 min, b: .*\\(pid ${enFila.b.proceso.pid}, `));
    assert.match(lineas[4], /^ {2}3\. .* d: /);
    assert.equal(lineas[7], 'navegador: libre');

    // Quien espera no tiene registro ni hijos: huerfanos.mjs no lo confunde.
    assert.equal((await registrosDe(yo.estado)).length, 1);
    const huerfanos = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: yo.deTurnos() });
    assert.equal(huerfanos.salida, 'cerrados: 0\n');
    assert.equal(await estaVivo(enFila.c.proceso), true);

    assert.equal(await matarSolo(enFila.b.proceso), true);
    await yo.soltar('primero');
    await Promise.all([primero, enFila.c, enFila.d, enFila.e, enFila.f].map((una) => una.fin(0)));
    assert.deepEqual(deAUno(await yo.bitacora(), 5), ['primero', 'c', 'd', 'e', 'f']);
    assert.deepEqual(await yo.archivos(), []);
  });
});

test('dos turnos pedidos en orden contrario no se bloquean', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const corridas = [];
    for (let i = 0; i < 4; i++) {
      corridas.push(yo.correr(`c${i}`, ['--turno', i % 2 ? 'suite,navegador' : 'navegador,suite', '--espera', '0.8'], { ms: 50 }));
    }
    for (const corrida of corridas) await corrida.fin(0);
    deAUno(await yo.bitacora(), 4);
  });
});

test('la espera tiene su tope, no gasta los minutos del comando y no toca el log', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const log = path.join(yo.estado, 'log.txt');
    await fsp.writeFile(log, 'del que corre\n');
    const dueno = yo.correr('dueno', ['--turno', 'gemini']);
    await yo.entro('dueno');
    // Otro turno no espera.
    await yo.correr('ajeno', ['--turno', 'suite', '--espera', '0.01'], { ms: 10 }).fin(0);

    const paciente = yo.correr('paciente', ['--turno', 'gemini', '--minutos', '0.08'], { ms: 100 });
    const corta = yo.correr('corta', ['--turno', 'gemini', '--espera', '0.1', '--log', log]);
    await corta.fin(75);
    assert.match(corta.errores, /no se consiguio el turno gemini en menos de 1 min: lo tiene dueno \(pid \d+\).*\. El comando no corrio\n$/);
    assert.equal(await fsp.readFile(log, 'utf8'), 'del que corre\n');
    // Ya espero mas que sus 4,8 s.
    await yo.soltar('dueno');
    await Promise.all([dueno.fin(0), paciente.fin(0)]);
    assert.equal((await yo.bitacora()).includes('entra corta'), false);
  });
});

test('la misma carpeta escrita de otra forma es el mismo turno, y otra carpeta es otro', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const dueno = yo.correr('dueno', ['--turno', 'suite']);
    await yo.entro('dueno');
    const formas = [`${yo.turnos}${path.sep}`, path.join(yo.turnos, '..') + `${path.sep}.${path.sep}turnos`];
    if (esWindows()) formas.push(yo.turnos.toUpperCase());
    for (const forma of formas) {
      await yo.correr('otra', ['--turno', 'suite', '--espera', '0.01'], { extra: { PROCESOS_TURNOS: forma } }).fin(75);
    }
    await yo.correr('ajena', ['--turno', 'suite', '--espera', '0.01'], { ms: 10, extra: { PROCESOS_TURNOS: path.join(yo.estado, 'otros') } }).fin(0);
    await yo.soltar('dueno');
    await dueno.fin(0);
  });
});

test('sin --turno no se toca la carpeta, y un pedido mal escrito no corre', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    await yo.correr('normal', [], { ms: 10 }).fin(0);
    for (const [opciones, mensaje] of [
      [['--turno', 'suit'], /^--turno debe ser uno o varios de estos, separados por comas: gemini, suite, navegador\n$/],
      [['--turno', 'suite,'], /^--turno debe ser/],
      [['--turno', 'suite', '--espera', '0'], /^--espera debe ser un numero mayor que 0\n$/],
      [['--espera', '5'], /^uso: node con-limite\.mjs /],
    ]) {
      const corrida = yo.correr('mal', opciones);
      await corrida.fin(2);
      assert.match(corrida.errores, mensaje);
    }
    assert.equal(existsSync(yo.turnos), false);
    assert.deepEqual(await yo.bitacora(), ['entra normal', 'sale normal']);
    assert.equal((await ejecutarArchivo(TURNOS_MJS, ['--x'], { env: yo.deTurnos() })).codigo, 2);
  });
});
