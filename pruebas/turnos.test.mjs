// Los turnos con procesos de verdad: quien entra, en que orden y con que tope.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { esWindows } from '../lib/procesos.mjs';
import {
  CON_LIMITE,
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
    assert.equal(lineas[1], 'navegador: libre');
    assert.match(lineas[2], new RegExp(`^suite: lo tiene hace menos de 1 min, primero: .+ \\(pid ${primero.proceso.pid}, en `));
    assert.match(lineas[3], new RegExp(`^  1\\. espera hace menos de 1 min, b: .*\\(pid ${enFila.b.proceso.pid}, `));
    assert.match(lineas[5], /^ {2}3\. .* d: /);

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

// Una sesion: pide la suite dos veces seguidas, cada una en su con-limite.
const SESION = `
import { spawnSync } from 'node:child_process';
const [, , conLimite, trabajo, carpeta, nombre, cuandoMs] = process.argv;
while (Date.now() < Number(cuandoMs));
for (const vez of [1, 2]) {
  const { status } = spawnSync(process.execPath, [conLimite, '--turno', 'suite', '--', process.execPath, trabajo, carpeta, nombre + vez, '300'], { stdio: 'inherit', windowsHide: true });
  if (status !== 0) process.exit(status ?? 1);
}
`;

test('dos sesiones piden la suite a la vez con ciclos ya corriendo: va de a una y los ciclos siguen', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const ciclos = [yo.correr('ciclo1', ['--turno', 'navegador']), yo.correr('ciclo2', [])];
    await Promise.all([yo.entro('ciclo1'), yo.entro('ciclo2')]);
    const sesion = await escribirScript(yo.estado, 'sesion.mjs', SESION);
    const cuando = String(Date.now() + 1000);
    const sesiones = await Promise.all(
      ['a', 'b'].map((nombre) => ejecutarArchivo(sesion, [CON_LIMITE, path.join(yo.estado, 'trabajo.mjs'), yo.estado, nombre, cuando], { env: yo.deTurnos() })),
    );
    for (const { codigo, errores } of sesiones) assert.equal(codigo, 0, errores);
    assert.ok(sesiones.some(({ errores }) => /esperando el turno suite: lo tiene /.test(errores)), 'nadie espero');
    const bitacora = await yo.bitacora();
    const orden = deAUno(bitacora.filter((linea) => !/ciclo/.test(linea)), 4);
    assert.deepEqual([...orden].sort(), ['a1', 'a2', 'b1', 'b2']);

    // A los ciclos no los toco nadie: siguen vivos, con su registro y su turno.
    for (const { proceso } of ciclos) assert.equal(await estaVivo(proceso), true);
    assert.equal(bitacora.some((linea) => /sale ciclo/.test(linea)), false);
    assert.equal((await registrosDe(yo.estado)).length, 2);
    assert.deepEqual((await yo.archivos()).map((nombre) => nombre.split('.')[0]), ['navegador', 'navegador']);
    await Promise.all([yo.soltar('ciclo1'), yo.soltar('ciclo2')]);
    await Promise.all(ciclos.map((ciclo) => ciclo.fin(0)));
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
      [['--turno', 'suit'], /^--turno debe ser uno o varios de estos, separados por comas: gemini, navegador, suite\n$/],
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
