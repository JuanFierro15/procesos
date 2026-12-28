// Los turnos cuando algo falla: el dueno muerto a la fuerza, lo que deja corriendo, la
// carpeta danada, y una corrida dentro de otra.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { esWindows } from '../lib/procesos.mjs';
import { abrirTurnos, tomarTurnos } from '../lib/turnos.mjs';
import {
  CON_LIMITE,
  HUERFANOS,
  durmienteVigilado,
  ejecutarArchivo,
  escribirRegistroFalso,
  escribirScript,
  esperar,
  estaVivo,
  leerPid,
  limpiarVigilados,
  matarSolo,
  registrosDe,
  vigilarProceso,
} from './ayudas.mjs';
import { TIEMPO, TURNOS_MJS, conCarpetas, deAUno } from './turnos-ayudas.mjs';

afterEach(limpiarVigilados);

test('si el dueno muere de golpe, el turno se suelta cuando no queda nada suyo', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const dueno = yo.correr('dueno', ['--turno', 'suite']);
    await yo.entro('dueno');
    const comando = await vigilarProceso(await leerPid(path.join(yo.estado, 'dueno.pid')));
    await esperar(
      async () => (await registrosDe(yo.estado))[0]?.datos?.descendientes.some(({ pid }) => pid === comando.pid),
      { descripcion: 'que el registro traiga al comando' },
    );
    const sigue = yo.correr('sigue', ['--turno', 'suite'], { ms: 100 });
    await sigue.dice(/lo tiene dueno/);
    assert.equal(await matarSolo(dueno.proceso), true);
    if (!esWindows()) {
      // Sin job, el comando del muerto sigue corriendo: todavia no se puede entrar.
      await sigue.dice(new RegExp(`dejo corriendo ${comando.pid} .*huerfanos\\.mjs" --cerrar`));
      assert.equal(await estaVivo(comando), true);
      assert.equal((await yo.bitacora()).length, 1);
      const huerfanos = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: yo.deTurnos() });
      assert.equal(huerfanos.salida, 'cerrados: 1\n', huerfanos.errores);
    }
    await sigue.fin(0);
    assert.equal(await estaVivo(comando), false);
    assert.deepEqual(await yo.bitacora(), ['entra dueno', 'entra sigue', 'sale sigue']);
    assert.deepEqual(await yo.archivos(), []);
  });
});

// Lo que deja en la carpeta un dueno que ya no existe.
async function duenoMuerto(yo, descendientes) {
  const registro = await escribirRegistroFalso(yo.estado, { version: 2, pid: 99999999, inicioMs: 1000, comando: 'viejo', etiqueta: '', descendientes });
  await fsp.mkdir(yo.turnos, { recursive: true });
  const id = path.join(yo.turnos, 'suite.0.1000.99999999.abcdef123456');
  await fsp.writeFile(`${id}.papel`, '{}');
  await fsp.writeFile(`${id}.marca`, JSON.stringify({ desdeMs: 1000, registro }));
}

test('mientras siga vivo lo que dejo el dueno muerto no se entra, y se dice que es', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const resto = await durmienteVigilado();
    await duenoMuerto(yo, [resto]);
    // Dos veces: el primero que se rinde no se lleva la marca.
    for (const nombre of ['uno', 'dos']) {
      const corrida = yo.correr(nombre, ['--turno', 'suite', '--espera', '0.03']);
      await corrida.fin(75);
      assert.match(corrida.errores, new RegExp(`no se consiguio el turno suite en menos de 1 min: una corrida anterior murio y dejo corriendo ${resto.pid} .*huerfanos\\.mjs" --cerrar\\. El comando no corrio`));
    }
    const sinLista = yo.correr('sinLista', ['--turno', 'suite', '--espera', '0.03'], { extra: { PROCESOS_PRUEBA_LISTADO: 'falla,falla,falla,falla' } });
    await sinLista.fin(75);
    assert.match(sinLista.errores, /no se pudo comprobar si una corrida anterior dejo algo corriendo/);
    assert.deepEqual(await yo.bitacora(), []);
    assert.equal((await yo.archivos()).length, 2);
    assert.equal(await estaVivo(resto), true);

    assert.equal(await matarSolo(resto), true);
    await yo.correr('tres', ['--turno', 'suite'], { ms: 10 }).fin(0);
    assert.deepEqual(await yo.archivos(), []);
  });
});

test('si el cierre deja su registro porque no pudo comprobarlo, el siguiente lo comprueba', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const resto = await durmienteVigilado();
    const dudoso = yo.correr('dudoso', ['--turno', 'suite'], { ms: 10, extra: { PROCESOS_PRUEBA_FALLA_LISTA: '1' } });
    await dudoso.fin(0);
    assert.match(dudoso.errores, /el registro queda para huerfanos\.mjs/);
    assert.equal((await yo.archivos()).length, 2);
    // Como si ese registro nombrara a uno que no se dejo cerrar.
    const [{ archivo, datos }] = await registrosDe(yo.estado);
    await fsp.writeFile(archivo, JSON.stringify({ ...datos, descendientes: [resto] }));
    const corto = yo.correr('corto', ['--turno', 'suite', '--espera', '0.03']);
    await corto.fin(75);
    assert.match(corto.errores, new RegExp(`dejo corriendo ${resto.pid} `));

    await fsp.writeFile(archivo, JSON.stringify({ ...datos, descendientes: [] }));
    await yo.correr('sigue', ['--turno', 'suite'], { ms: 10 }).fin(0);
    assert.deepEqual(await yo.archivos(), []);
  });
});

test('despues de reiniciar el PC, un registro viejo no estorba aunque otro tenga ese PID', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const otro = await durmienteVigilado();
    await duenoMuerto(yo, [{ pid: otro.pid, ppid: 1, nombre: 'node', comando: 'viejo', inicioMs: otro.inicioMs - 86400000 }]);
    await yo.correr('nuevo', ['--turno', 'suite', '--espera', '0.5'], { ms: 10 }).fin(0);
    assert.equal(await estaVivo(otro), true);
    assert.deepEqual(await yo.archivos(), []);
  });
});

const SENAL = `
import { existsSync } from 'node:fs';
const sondeo = setInterval(() => {
  if (!existsSync(ARCHIVO)) return;
  clearInterval(sondeo);
  process.emit('SIGTERM');
}, 50);
sondeo.unref();
`;

test('una senal en la fila sale con 130 y sin correr', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const dueno = yo.correr('dueno', ['--turno', 'suite']);
    await yo.entro('dueno');
    const pedido = path.join(yo.estado, 'senal');
    const senal = await escribirScript(yo.estado, 'senal.mjs', SENAL.replace('ARCHIVO', JSON.stringify(pedido)));
    const espera = yo.correr('espera', ['--turno', 'suite'], { node: ['--import', pathToFileURL(senal).href] });
    await espera.dice(/esperando el turno/);
    await fsp.writeFile(pedido, '');
    await espera.fin(130);
    assert.equal((await yo.archivos()).length, 2);
    await yo.soltar('dueno');
    await dueno.fin(0);
    assert.deepEqual(await yo.bitacora(), ['entra dueno', 'sale dueno']);
  });
});

test('soltar mientras se esta marcando no deja nada en la carpeta', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    await fsp.mkdir(yo.turnos, { recursive: true });
    const tomado = await tomarTurnos(['gemini', 'suite'], {
      esperaMs: 10000,
      datos: {},
      avisar: assert.fail,
      turnos: abrirTurnos({ carpeta: yo.turnos }),
    });
    assert.equal((await yo.archivos()).length, 2);
    // Una marca enorme tarda en escribirse: soltar llega siempre antes de que termine.
    const marcando = tomado.marcar('x'.repeat(2 ** 25));
    await tomado.soltar();
    await marcando;
    assert.deepEqual(await fsp.readdir(yo.turnos), []);
  });
});

test('sin poder usar la carpeta se avisa, y sigue sin haber dos a la vez', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    await fsp.writeFile(yo.turnos, 'no es una carpeta');
    const dueno = yo.correr('dueno', ['--turno', 'suite']);
    await yo.entro('dueno');
    assert.match(dueno.errores, /turnos: no se puede usar .*se respeta el turno, pero no el orden de llegada/);
    const extra = esWindows() ? { PROCESOS_TURNOS: yo.turnos.toUpperCase() } : {};
    const otra = yo.correr('otra', ['--turno', 'suite', '--espera', '0.03'], { extra });
    await otra.fin(75);
    assert.match(otra.errores, /lo tiene otra corrida/);
    await yo.soltar('dueno');
    await dueno.fin(0);
    assert.deepEqual(await yo.bitacora(), ['entra dueno', 'sale dueno']);
  });
});

test('los archivos danados o ajenos de la carpeta no cambian nada', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const dueno = yo.correr('dueno', ['--turno', 'suite']);
    await yo.entro('dueno');
    for (const archivo of await yo.archivos()) await fsp.writeFile(path.join(yo.turnos, archivo), '{ a medias');
    await fsp.writeFile(path.join(yo.turnos, 'suite.0.1000.99999999.abcdef123456.marca'), '{ a medias');
    await fsp.writeFile(path.join(yo.turnos, 'notas.txt'), 'x');
    const otra = yo.correr('otra', ['--turno', 'suite', '--espera', '0.03']);
    await otra.fin(75);
    const vista = await ejecutarArchivo(TURNOS_MJS, [], { env: yo.deTurnos() });
    assert.match(vista.salida, new RegExp(`^suite: lo tiene .*comando desconocido \\(pid ${dueno.proceso.pid}, en carpeta desconocida\\)`, 'm'));
    await yo.soltar('dueno');
    await dueno.fin(0);
    await yo.correr('final', ['--turno', 'suite'], { ms: 10 }).fin(0);
    assert.deepEqual(await yo.archivos(), ['notas.txt']);
  });
});

// Lanza las corridas de adentro, todas a la vez, y termina con el mayor de sus codigos.
const ADENTRO = `
import { spawn } from 'node:child_process';
const [, , conLimite, trabajo, carpeta, turno, ...nombres] = process.argv;
const codigos = await Promise.all(nombres.map((nombre) => new Promise((resolver) => {
  spawn(process.execPath, [conLimite, '--turno', turno, '--espera', '0.3', '--', process.execPath, trabajo, carpeta, nombre, '200'], { stdio: 'inherit', windowsHide: true }).on('exit', resolver);
})));
process.exit(Math.max(...codigos));
`;

test('una corrida dentro de otra no se espera a si misma, y dos de adentro no van juntas', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const adentro = await escribirScript(yo.estado, 'adentro.mjs', ADENTRO);
    const afuera = (nombre, turno, pedido, ...nombres) =>
      yo.correr(nombre, ['--turno', turno], { comando: [process.execPath, adentro, CON_LIMITE, path.join(yo.estado, 'trabajo.mjs'), yo.estado, pedido, ...nombres] });
    await afuera('afuera', 'suite', 'suite', 'h1', 'h2', 'h3').fin(0);
    deAUno(await yo.bitacora(), 3);
    // Desde adentro se suma uno que va despues en el orden, y no uno de antes.
    await afuera('suma', 'navegador', 'suite', 'n1').fin(0);
    const cruzada = afuera('cruzada', 'suite', 'gemini', 'g1');
    await cruzada.fin(75);
    assert.match(cruzada.errores, /el turno gemini se pide junto con suite, en la corrida de afuera/);
    assert.equal((await yo.bitacora()).includes('entra g1'), false);
    assert.deepEqual(await yo.archivos(), []);
  });
});

test('una variable que quedo de antes no deja entrar', TIEMPO, async () => {
  await conCarpetas(async (yo) => {
    const copiar = await escribirScript(yo.estado, 'copiar.mjs', "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], process.env.PROCESOS_TURNOS_HEREDADOS);\n");
    const archivo = path.join(yo.estado, 'variable.txt');
    await yo.correr('vieja', ['--turno', 'suite'], { comando: [process.execPath, copiar, archivo] }).fin(0);
    const vieja = await fsp.readFile(archivo, 'utf8');
    assert.match(vieja, /^suite=suite\.0\./);

    const dueno = yo.correr('dueno', ['--turno', 'suite']);
    await yo.entro('dueno');
    for (const valor of [vieja, 'suite=../../otro', 'basura']) {
      const otra = yo.correr('otra', ['--turno', 'suite', '--espera', '0.01'], { extra: { PROCESOS_TURNOS_HEREDADOS: valor } });
      await otra.fin(75);
    }
    await yo.soltar('dueno');
    await dueno.fin(0);
  });
});
