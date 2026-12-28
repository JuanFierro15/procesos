// Con job, quien dice que procesos tiene la corrida es el ayudante, no la lista de todo
// el equipo. Aqui esta lo que esa lista daba y se tiene que conservar.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { elegirHuerfanos, esWindows, mismaIdentidad } from '../lib/procesos.mjs';
import {
  CON_LIMITE,
  RAIZ,
  arrancarJob,
  borrarEstado,
  buscarEnArbol,
  crearEstado,
  entorno,
  escribirScript,
  esperar,
  esperarCierre,
  estaVivo,
  leerPid,
  limpiarVigilados,
  procesos,
  registrosDe,
  vigilar,
  vigilarProceso,
} from './ayudas.mjs';

const SOLO_WINDOWS = { skip: !esWindows() && 'solo Windows', timeout: 120000 };
const DUERME = 'setInterval(() => {}, 1000);\n';

// Lanza un intermediario que deja a su hijo y muere. Sale con 3 cuando existe `seguir`.
const COMANDO = `
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const [, yo, carpeta, papel] = process.argv;
if (papel === 'medio') {
  const nieto = spawn(process.execPath, [carpeta + '/duerme.mjs'], { stdio: 'ignore', detached: true, windowsHide: true });
  nieto.unref();
  writeFileSync(carpeta + '/nieto.pid', nieto.pid + '\\n');
} else {
  setInterval(() => { if (existsSync(carpeta + '/seguir')) process.exit(3); }, 50);
  const hijo = setInterval(() => {
    if (!existsSync(carpeta + '/hijo')) return;
    clearInterval(hijo);
    writeFileSync(carpeta + '/hijo.pid', spawn(process.execPath, [carpeta + '/duerme.mjs'], { stdio: 'ignore', windowsHide: true }).pid + '\\n');
  }, 50);
  const lanzar = setInterval(() => {
    if (!existsSync(carpeta + '/lanzar')) return;
    clearInterval(lanzar);
    spawnSync(process.execPath, [yo, carpeta, 'medio'], { windowsHide: true });
  }, 50);
}
`;

afterEach(limpiarVigilados);

async function conEstado(accion) {
  const estado = await crearEstado();
  try {
    await accion(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

// Corre el comando, con guardian.cs cambiado si se pide.
async function arrancar(estado, cambio = null) {
  let conLimite = CON_LIMITE;
  if (cambio) {
    const copia = path.join(estado, 'copia');
    await fsp.cp(path.join(RAIZ, 'lib'), path.join(copia, 'lib'), { recursive: true });
    conLimite = path.join(copia, 'con-limite.mjs');
    await fsp.copyFile(CON_LIMITE, conLimite);
    const archivo = path.join(copia, 'lib', 'guardian.cs');
    const texto = await fsp.readFile(archivo, 'utf8');
    assert.equal(texto.split(cambio[0]).length, 2, `no esta una sola vez en guardian.cs: ${cambio[0]}`);
    await fsp.writeFile(archivo, texto.replace(cambio[0], () => cambio[1]));
  }
  await escribirScript(estado, 'duerme.mjs', DUERME);
  const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
  const proceso = spawn(process.execPath, [conLimite, '--', process.execPath, comando, estado], {
    cwd: RAIZ,
    env: entorno(estado),
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  vigilar(proceso);
  let errores = '';
  proceso.stderr.on('data', (trozo) => { errores += trozo; });
  const cerrado = new Promise((resolver) => proceso.on('close', resolver));
  const registro = async () => (await registrosDe(estado))[0]?.datos ?? null;
  const pedir = async (orden, quien) => {
    await fsp.writeFile(path.join(estado, orden), '');
    const lanzado = await vigilarProceso(await leerPid(path.join(estado, `${quien}.pid`)));
    assert.ok(lanzado, `${quien} no esta vivo`);
    return lanzado;
  };
  return {
    proceso,
    registro,
    avisos: () => errores.split(/\r?\n/).filter((linea) => /el job no dice/.test(linea)).length,
    lanzarNieto: () => pedir('lanzar', 'nieto'),
    lanzarHijo: () => pedir('hijo', 'hijo'),
    esperarRegistro: (condicion, descripcion) =>
      esperar(async () => condicion((await registro())?.descendientes ?? []), { limiteMs: 60000, descripcion }),
    async terminar() {
      await fsp.writeFile(path.join(estado, 'seguir'), '');
      assert.equal(await esperarCierre(cerrado, { limiteMs: 60000 }), 3, errores);
      return errores;
    },
  };
}

const observadorDe = (proceso) => buscarEnArbol(proceso, (uno) => /ReadLine/.test(uno.comando));

test('con job se apaga el observador, y el registro nombra al que dejo un intermediario que ya murio', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const corrida = await arrancar(estado);
    await corrida.esperarRegistro((uno) => uno.length > 0, 'que el registro traiga al comando');
    await esperar(async () => !(await observadorDe(corrida.proceso)), { limiteMs: 30000, descripcion: 'que se apague el observador' });
    const nieto = await corrida.lanzarNieto();
    await corrida.esperarRegistro((uno) => uno.some((otro) => mismaIdentidad(otro, nieto)), 'que el registro traiga al nieto');

    // Un navegador asi, de una corrida viva, no lo cierra otra sesion.
    const datos = await corrida.registro();
    const lista = await procesos();
    const navegador = { ...nieto, nombre: 'chrome.exe', comando: 'chrome.exe --headless' };
    const conNavegador = lista.map((uno) => (uno.pid === nieto.pid ? navegador : uno));
    const opciones = { procesos: conNavegador, ahoraMs: Date.now() + 3600000, edadNavegadorMs: 600000 };
    const elegidos = (registros) => elegirHuerfanos({ ...opciones, registros }).some(({ pid }) => pid === nieto.pid);
    assert.deepEqual([elegidos([datos]), elegidos([])], [false, true]);

    await corrida.terminar();
    assert.equal(await estaVivo(nieto), false);
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

// Si el ayudante se cayera, Windows cerraria la corrida y no saldria 3.
for (const [caso, cambio] of [
  ['deja de contestar', 'return;'],
  ['empieza a fallar', 'throw new InvalidOperationException();'],
]) {
  test(`si el job ${caso} a mitad de la corrida, la corrida sigue y vuelve el observador`, SOLO_WINDOWS, async () => {
    await conEstado(async (estado) => {
      const fallar = path.join(estado, 'fallar');
      const mirar = 'static void Mirar(IntPtr job) {';
      const corrida = await arrancar(estado, [mirar, `${mirar} if (File.Exists(@"${fallar}")) ${cambio}`]);
      await corrida.esperarRegistro((uno) => uno.length > 0, 'que el registro traiga al comando');
      await esperar(async () => !(await observadorDe(corrida.proceso)), { limiteMs: 30000, descripcion: 'que se apague el observador' });
      assert.equal(corrida.avisos(), 0);

      await fsp.writeFile(fallar, '');
      await esperar(() => corrida.avisos() > 0, { limiteMs: 30000, descripcion: 'el aviso' });
      assert.ok(await observadorDe(corrida.proceso), 'no volvio el observador');
      // Uno nuevo, que el job ya no dijo: si esta en el registro, lo vio el observador.
      const nuevo = await corrida.lanzarHijo();
      await corrida.esperarRegistro((uno) => uno.some((otro) => mismaIdentidad(otro, nuevo)), 'que el registro traiga al nuevo');
      const nieto = await corrida.lanzarNieto();
      await corrida.terminar();
      assert.equal(corrida.avisos(), 1);
      assert.equal(await estaVivo(nieto), false);
    });
  });
}

test('mirar da lo mismo que la lista de procesos', SOLO_WINDOWS, async () => {
  const raros = ['con espacio', 'comillas " y \\', 'tilde ñ 漢 😀', '', '--x=%PATH%', 'largo'.repeat(4000)];
  let job = null;
  try {
    job = await arrancarJob({});
    vigilar(job);
    const hijos = [[], raros].map((argumentos) => {
      const hijo = spawn(process.execPath, ['-e', DUERME, ...argumentos], { stdio: 'ignore', windowsHide: true });
      vigilar(hijo);
      return hijo;
    });
    for (const { pid } of hijos) assert.equal(await job.asignar(pid), true);
    const vivos = await job.mirar();
    const lista = await procesos();
    for (const { pid } of hijos) {
      const enLista = lista.find((uno) => uno.pid === pid);
      assert.ok(enLista, `${pid} no esta en la lista`);
      assert.deepEqual(vivos.find((uno) => uno.pid === pid), enLista);
    }
    // El segundo pedido no arrastra al que ya murio.
    const cerrado = new Promise((resolver) => hijos[0].on('close', resolver));
    hijos[0].kill();
    await cerrado;
    const despues = (await job.mirar()).map(({ pid }) => pid);
    assert.deepEqual([despues.includes(hijos[0].pid), despues.includes(hijos[1].pid)], [false, true]);
  } finally {
    if (job) assert.ok((await job.cerrar()).length > 0);
  }
  assert.equal(await job.mirar(), null);
});

const AYUDANTE = `
console.log('listo');
require('node:readline').createInterface({ input: process.stdin }).on('line', (linea) => {
  if (linea === 'mirar') RESPUESTA;
  if (linea === 'cerrar') console.log('cerrados 5');
});
`;

for (const [caso, respuesta] of [
  ['faltan lineas', "console.log('vivo 7 1 1000 - a.exe\\nvistos 2')"],
  ['falla la consulta', "console.log('error')"],
  ['no contesta', "console.log('vivo 7 1 1000 - a.exe')"],
]) {
  test(`mirar no da nada si ${caso}`, SOLO_WINDOWS, async () => {
    const job = await arrancarJob({ ayudante: [process.execPath, '-e', AYUDANTE.replace('RESPUESTA', respuesta)], plazoMs: 1000 });
    vigilar(job);
    assert.equal(await job.mirar(), null);
    assert.equal(job.vivo, true);
    assert.deepEqual(await job.cerrar(), [5]);
  });
}

test('cerrar no espera a que termine de mirar', SOLO_WINDOWS, async () => {
  const job = await arrancarJob({ ayudante: [process.execPath, '-e', AYUDANTE.replace('RESPUESTA', '{}')], plazoMs: 20000 });
  vigilar(job);
  const mirando = job.mirar();
  await new Promise((resolver) => setTimeout(resolver, 200));
  const inicio = performance.now();
  assert.deepEqual(await job.cerrar(), [5]);
  assert.ok(performance.now() - inicio < 5000);
  assert.equal(await mirando, null);
});
