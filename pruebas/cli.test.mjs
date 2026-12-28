import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  HUERFANOS,
  borrarEstado,
  crearEstado,
  entorno,
  escribirRegistroFalso,
  ejecutarArchivo,
} from './ayudas.mjs';

const USO =
  'uso: node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] [--turno <turno>[,<turno>] [--espera <min>]] -- <comando> [args...]';

let estado;

before(async () => {
  estado = await crearEstado();
});

after(async () => {
  await borrarEstado(estado);
});

test('sin -- ni comando termina con 2 y el mensaje de uso', async () => {
  const resultado = await ejecutarArchivo(CON_LIMITE, [], { env: entorno(estado) });
  assert.equal(resultado.codigo, 2);
  assert.equal(resultado.errores.trim(), USO);
});

test('con -- pero sin comando termina con 2 y el mensaje de uso', async () => {
  const resultado = await ejecutarArchivo(CON_LIMITE, ['--'], { env: entorno(estado) });
  assert.equal(resultado.codigo, 2);
  assert.equal(resultado.errores.trim(), USO);
});

test('un --minutos invalido termina con 2 y su mensaje', async () => {
  for (const valor of ['0', '-1', 'abc', '']) {
    const resultado = await ejecutarArchivo(
      CON_LIMITE,
      ['--minutos', valor, '--', process.execPath, '-e', 'process.exit(0)'],
      { env: entorno(estado) },
    );
    assert.equal(resultado.codigo, 2, `codigo con --minutos ${JSON.stringify(valor)}`);
    assert.equal(resultado.errores.trim(), '--minutos debe ser un numero mayor que 0');
  }
});

test('un --minutos sin valor termina con 2 y su mensaje', async () => {
  const resultado = await ejecutarArchivo(CON_LIMITE, ['--minutos'], { env: entorno(estado) });
  assert.equal(resultado.codigo, 2);
  assert.equal(resultado.errores.trim(), '--minutos debe ser un numero mayor que 0');
});

test('con un solo argumento corre en la shell del sistema', async () => {
  const resultado = await ejecutarArchivo(CON_LIMITE, ['--', 'echo hola-consola'], {
    env: entorno(estado),
  });
  assert.equal(resultado.codigo, 0);
  assert.match(resultado.salida, /hola-consola/);
});

test('con varios argumentos corre sin shell', async () => {
  const resultado = await ejecutarArchivo(
    CON_LIMITE,
    ['--', process.execPath, '-e', "console.log('sin-shell:' + process.argv.length)"],
    { env: entorno(estado) },
  );
  assert.equal(resultado.codigo, 0);
  assert.match(resultado.salida, /sin-shell:1/);
});

test('arranca el comando con la entrada estandar cerrada', async () => {
  const resultado = await ejecutarArchivo(
    CON_LIMITE,
    [
      '--',
      process.execPath,
      '-e',
      "process.stdin.resume(); process.stdin.on('end', () => console.log('entrada-cerrada'));",
    ],
    { env: entorno(estado) },
  );
  assert.equal(resultado.codigo, 0);
  assert.match(resultado.salida, /entrada-cerrada/);
});

test('sin --log la salida y los errores salen por los del comando', async () => {
  const resultado = await ejecutarArchivo(
    CON_LIMITE,
    ['--', process.execPath, '-e', "console.log('a-la-salida'); console.error('a-los-errores')"],
    { env: entorno(estado) },
  );
  assert.equal(resultado.codigo, 0);
  assert.match(resultado.salida, /a-la-salida/);
  assert.match(resultado.errores, /a-los-errores/);
  assert.doesNotMatch(resultado.salida, /\[con-limite\] fin/);
});

test('con --log la salida, los errores y la linea final van al archivo', async () => {
  const log = path.join(estado, 'log-final.txt');
  await fsp.writeFile(log, 'contenido viejo que debe desaparecer\n', 'utf8');
  const resultado = await ejecutarArchivo(
    CON_LIMITE,
    [
      '--log',
      log,
      '--',
      process.execPath,
      '-e',
      "console.log('linea-salida'); console.error('linea-error')",
    ],
    { env: entorno(estado) },
  );
  assert.equal(resultado.codigo, 0);
  assert.equal(resultado.salida, '');
  assert.equal(resultado.errores, '');
  const contenido = await fsp.readFile(log, 'utf8');
  assert.ok(contenido.includes('linea-salida'));
  assert.ok(contenido.includes('linea-error'));
  assert.ok(!contenido.includes('contenido viejo'));
  const lineas = contenido.trimEnd().split(/\r?\n/);
  assert.match(lineas[lineas.length - 1], /^\[con-limite\] fin codigo=0 segundos=\d+ cerrados=0$/);
});

test('termina con el codigo del comando', async () => {
  const resultado = await ejecutarArchivo(
    CON_LIMITE,
    ['--', process.execPath, '-e', 'process.exit(7)'],
    { env: entorno(estado) },
  );
  assert.equal(resultado.codigo, 7);
});

test('huerfanos rechaza argumentos desconocidos y la combinacion de modos', async () => {
  const uso = 'uso: node huerfanos.mjs [--cerrar | --resumen]';
  const estadoPropio = await crearEstado();
  try {
    const archivo = await escribirRegistroFalso(estadoPropio, {
      pid: 2147483999,
      inicioMs: 1,
      comando: 'viejo',
      descendientes: [],
    });

    const desconocido = await ejecutarArchivo(HUERFANOS, ['--cerar'], {
      env: entorno(estadoPropio),
    });
    assert.equal(desconocido.codigo, 2);
    assert.equal(desconocido.salida, '');
    assert.deepEqual(desconocido.errores.trimEnd().split(/\r?\n/), [
      'huerfanos: argumento desconocido: --cerar',
      uso,
    ]);

    const juntos = await ejecutarArchivo(HUERFANOS, ['--cerrar', '--resumen'], {
      env: entorno(estadoPropio),
    });
    assert.equal(juntos.codigo, 2);
    assert.equal(juntos.salida, '');
    assert.deepEqual(juntos.errores.trimEnd().split(/\r?\n/), [
      'huerfanos: --cerrar y --resumen no van juntos',
      uso,
    ]);

    // Ni el listado ni el cierre tocaron el registro.
    assert.ok(await fsp.stat(archivo));
  } finally {
    await borrarEstado(estadoPropio);
  }
});
