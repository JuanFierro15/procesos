// Pruebas del verificador del bloque o4d (revision del PR) (C1 a C7).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { leerRegistro, leerRegistros, elegirHuerfanos } from '../lib/procesos.mjs';
import {
  CON_LIMITE,
  HUERFANOS,
  RAIZ,
  borrarEstado,
  crearEstado,
  dormir,
  escribirScript,
  ejecutarArchivo,
  entorno,
  estaVivo,
  limpiarVigilados,
  registrosDe,
  vigilar,
} from '../pruebas/ayudas.mjs';

const MENSAJE_FALLA_LISTA =
  '[con-limite] no se pudo listar procesos al terminar; el registro queda para huerfanos.mjs';

// Escribe su propio PID en <argv[2]> y sigue vivo a la espera de que lo cierren.
const ESCRIBE_PID_Y_VIVE = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

function navegador({ pid, ppid, nombre = 'chrome.exe', comando = 'chrome --headless', inicioMs }) {
  return { pid, ppid, nombre, comando, inicioMs };
}

test('C1+C3: la lista final fallida deja el registro y huerfanos --cerrar lo procesa', { timeout: 150000 }, async () => {
  const estado = await crearEstado();
  try {
    const script = await escribirScript(estado, 'vive.mjs', ESCRIBE_PID_Y_VIVE);
    const archivoPid = path.join(estado, 'comando.pid');
    const r = await ejecutarArchivo(
      CON_LIMITE,
      ['--minutos', '0.05', '--', process.execPath, script, archivoPid],
      { env: entorno(estado, { PROCESOS_PRUEBA_FALLA_LISTA: '1' }) },
    );

    // Vigilar primero: si falla una asercion, el finally igual lo cierra.
    const pidComando = Number((await fsp.readFile(archivoPid, 'utf8')).trim());
    assert.ok(Number.isInteger(pidComando) && pidComando > 0);
    vigilar(pidComando);

    // C1: codigo 124 y el mensaje exacto en los errores.
    assert.equal(r.codigo, 124, r.errores);
    assert.ok(r.errores.includes(MENSAJE_FALLA_LISTA), r.errores);

    // C1: el script queda muerto a mas tardar 10 s despues de que termina con-limite.
    const tope = Date.now() + 10000;
    while (await estaVivo(pidComando)) {
      assert.ok(Date.now() <= tope, 'el script siguio vivo 10 s despues de con-limite');
      await dormir(200);
    }

    // C1: el registro sigue en PROCESOS_ESTADO.
    const registros = await registrosDe(estado);
    assert.equal(registros.length, 1);
    assert.ok(
      registros[0].datos &&
        Array.isArray(registros[0].datos.descendientes) &&
        registros[0].datos.descendientes.some((d) => d.pid === pidComando),
      JSON.stringify(registros[0].datos),
    );

    // C3: huerfanos.mjs --cerrar procesa el registro y despues ya no esta.
    const cerrando = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
    assert.equal(cerrando.codigo, 0, cerrando.errores);
    assert.match(cerrando.salida, /^cerrados: \d+$/m);
    assert.equal((await registrosDe(estado)).length, 0);

    // Repetir la accion: un segundo --cerrar no falla.
    const deNuevo = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
    assert.equal(deNuevo.codigo, 0, deNuevo.errores);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
});

test('C2: con la falla simulada el registro queda con exito 3; sin la variable se borra', { timeout: 150000 }, async () => {
  const estadoConFalla = await crearEstado();
  const estadoSinFalla = await crearEstado();
  const estadoNormal0 = await crearEstado();
  try {
    const conFalla = await ejecutarArchivo(
      CON_LIMITE,
      ['--', process.execPath, '-e', 'process.exit(3)'],
      { env: entorno(estadoConFalla, { PROCESOS_PRUEBA_FALLA_LISTA: '1' }) },
    );
    assert.equal(conFalla.codigo, 3, conFalla.errores);
    assert.equal((await registrosDe(estadoConFalla)).length, 1);

    const sinFalla = await ejecutarArchivo(
      CON_LIMITE,
      ['--', process.execPath, '-e', 'process.exit(3)'],
      { env: entorno(estadoSinFalla) },
    );
    assert.equal(sinFalla.codigo, 3, sinFalla.errores);
    assert.equal((await registrosDe(estadoSinFalla)).length, 0);

    // Intento de romper: comando exitoso con la falla simulada; el registro tambien se queda.
    const exito = await ejecutarArchivo(
      CON_LIMITE,
      ['--', process.execPath, '-e', 'process.exit(0)'],
      { env: entorno(estadoNormal0, { PROCESOS_PRUEBA_FALLA_LISTA: '1' }) },
    );
    assert.equal(exito.codigo, 0, exito.errores);
    assert.equal((await registrosDe(estadoNormal0)).length, 1);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estadoConFalla);
    await borrarEstado(estadoSinFalla);
    await borrarEstado(estadoNormal0);
  }
});

test('C4: elegirHuerfanos protege a los descendientes de un con-limite vivo', () => {
  const ahora = 50000000;
  const inicioViejo = ahora - 700000;
  const conLimite = { pid: 100, ppid: 1, nombre: 'node.exe', comando: 'node con-limite.mjs', inicioMs: 1000 };
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs',
    descendientes: [navegador({ pid: 600, ppid: 42, inicioMs: inicioViejo + 2000 })], // dentro de la tolerancia
  };
  const protegido = navegador({ pid: 600, ppid: 42, inicioMs: inicioViejo });
  const ajeno = navegador({ pid: 601, ppid: 43, inicioMs: inicioViejo });

  // Con-limite vivo: el navegador del registro no se marca, el ajeno si.
  const conVivo = elegirHuerfanos({
    registros: [registro],
    procesos: [conLimite, protegido, ajeno],
    ahoraMs: ahora,
    edadNavegadorMs: 600000,
  });
  assert.deepEqual(conVivo.map((r) => [r.pid, r.origen]), [[601, 'navegador headless']]);

  // Fuera del limite exacto de la tolerancia: el navegador ya no esta protegido.
  const registroLejano = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs',
    descendientes: [navegador({ pid: 600, ppid: 42, inicioMs: inicioViejo + 2001 })],
  };
  const fuera = elegirHuerfanos({
    registros: [registroLejano],
    procesos: [conLimite, protegido],
    ahoraMs: ahora,
    edadNavegadorMs: 600000,
  });
  assert.deepEqual(fuera.map((r) => r.pid), [600]);

  // Con-limite muerto: el descendiente se marca una sola vez, no duplicado.
  // Para cerrarlo la hora tiene que ser la suya: la tolerancia solo protege.
  const exacto = { ...registro, descendientes: [{ ...registro.descendientes[0], inicioMs: inicioViejo }] };
  const conMuerto = elegirHuerfanos({
    registros: [exacto],
    procesos: [protegido, ajeno],
    ahoraMs: ahora,
    edadNavegadorMs: 600000,
  });
  assert.deepEqual(
    conMuerto.map((r) => [r.pid, r.origen]),
    [
      [600, 'node con-limite.mjs'],
      [601, 'navegador headless'],
    ],
  );
  assert.equal(conMuerto.filter((r) => r.pid === 600).length, 1);
});

test('C5: leerRegistro devuelve null con ENOENT y leerRegistros sigue informando lo invalido', async () => {
  const estado = await crearEstado();
  try {
    const faltante = path.join(estado, '999-9999.json');
    assert.equal(await leerRegistro(faltante), null);

    const valido = path.join(estado, '100-1000.json');
    await fsp.writeFile(valido, JSON.stringify({ pid: 100, inicioMs: 1000, descendientes: [] }), 'utf8');
    const invalido = path.join(estado, '200-2000.json');
    await fsp.writeFile(invalido, '{ esto no es json', 'utf8');

    const { registros, errores } = await leerRegistros(estado);
    assert.equal(registros.length, 1);
    assert.equal(registros[0].pid, 100);
    assert.equal(errores.length, 1);
    assert.ok(errores[0].startsWith(`registro invalido: ${invalido} (`), errores[0]);
  } finally {
    await borrarEstado(estado);
  }
});

test('C6: huerfanos rechaza argumentos desconocidos y modos combinados', async () => {
  const estado = await crearEstado();
  try {
    await fsp.writeFile(
      path.join(estado, '5-1.json'),
      JSON.stringify({ pid: 5, inicioMs: 1, comando: 'viejo', descendientes: [] }),
      'utf8',
    );

    const cerar = await ejecutarArchivo(HUERFANOS, ['--cerar'], { env: entorno(estado) });
    assert.equal(cerar.codigo, 2);
    assert.equal(cerar.salida, '');
    assert.deepEqual(cerar.errores.trimEnd().split(/\r?\n/), [
      'huerfanos: argumento desconocido: --cerar',
      'uso: node huerfanos.mjs [--cerrar | --resumen]',
    ]);

    const juntos = await ejecutarArchivo(HUERFANOS, ['--cerrar', '--resumen'], { env: entorno(estado) });
    assert.equal(juntos.codigo, 2);
    assert.equal(juntos.salida, '');
    assert.deepEqual(juntos.errores.trimEnd().split(/\r?\n/), [
      'huerfanos: --cerrar y --resumen no van juntos',
      'uso: node huerfanos.mjs [--cerrar | --resumen]',
    ]);

    // Sin argumentos y con --resumen siguen funcionando como hoy.
    const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(estado) });
    assert.equal(listado.codigo, 0);
    assert.match(listado.salida, /^0 procesos huerfanos$/m);

    const resumen = await ejecutarArchivo(HUERFANOS, ['--resumen'], { env: entorno(estado) });
    assert.equal(resumen.codigo, 0);
    assert.equal(resumen.salida, '');
  } finally {
    await borrarEstado(estado);
  }
});

test('C7: el README describe el sondeo, la variable de prueba y los limites', async () => {
  const texto = await fsp.readFile(path.join(RAIZ, 'README.md'), 'utf8');
  // C7a: el sondeo de procesos.
  assert.match(texto, /min\(PROCESOS_POLL_MS, 250\)/);
  assert.match(texto, /mínimo de 50 ms en Windows y de 100 ms en los demás sistemas/);
  assert.match(texto, /se reescribe el registro/);
  assert.match(texto, /No controla la\s+observación de procesos/);
  // C7b: la variable solo para pruebas.
  assert.match(texto, /PROCESOS_PRUEBA_FALLA_LISTA.*solo para pruebas/s);
  // C7c: Windows 11 y los tres limites de Linux y macOS.
  assert.match(texto, /Probada en Windows 11/);
  assert.match(texto, /precisión de segundos/);
  assert.match(texto, /ruta de un navegador tiene espacios/);
  assert.match(texto, /cierra cada proceso registrado, no su subárbol/);
});
