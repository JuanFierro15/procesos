import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  crearPropios,
  edadNavegadorMs,
  elegirHuerfanos,
  esHostDeConsola,
  esNavegadorHeadless,
  intervaloPollMs,
  leerRegistro,
  leerRegistros,
  mismoInicio,
  parsearPs,
  propiosDe,
} from '../lib/procesos.mjs';
import { RAIZ, borrarEstado, crearEstado } from './ayudas.mjs';

function proceso(pid, ppid, inicioMs, nombre = 'node.exe', comando = `comando ${pid}`) {
  return { pid, ppid, nombre, comando, inicioMs };
}

test('mismoInicio acepta 2 s de diferencia y rechaza mas', () => {
  assert.equal(mismoInicio(1000, 3000), true);
  assert.equal(mismoInicio(3000, 1000), true);
  assert.equal(mismoInicio(1000, 3001), false);
  assert.equal(mismoInicio(Number.NaN, 1000), false);
  assert.equal(mismoInicio(1000, Number.NaN), false);
});

test('intervaloPollMs usa 2000 con valores no numericos, 0 o negativos', () => {
  assert.equal(intervaloPollMs(undefined), 2000);
  assert.equal(intervaloPollMs('abc'), 2000);
  assert.equal(intervaloPollMs('0'), 2000);
  assert.equal(intervaloPollMs('-5'), 2000);
  assert.equal(intervaloPollMs('250'), 250);
  assert.equal(intervaloPollMs(300), 300);
});

test('edadNavegadorMs convierte minutos y usa 10 por defecto', () => {
  assert.equal(edadNavegadorMs(undefined), 600000);
  assert.equal(edadNavegadorMs('abc'), 600000);
  assert.equal(edadNavegadorMs('5'), 300000);
  assert.equal(edadNavegadorMs('0'), 0);
  assert.equal(edadNavegadorMs('1000000'), 60000000000);
});

// PID que reconoce la regla tras ver las listas en orden.
function reconocidos(comando, ...listas) {
  const { propios, agregarLista } = crearPropios({ windows: true });
  for (const lista of listas) agregarLista(lista, comando, 1);
  return [...propios.keys()].sort((a, b) => a - b);
}

const COMANDO = { pid: 10, desdeMs: 1000, lanzadoMs: 1000, existeMs: 0, hastaMs: null };

test('crearPropios sigue la cadena completa aunque el intermedio muera despues', () => {
  const antes = [proceso(10, 1, 1000), proceso(20, 10, 2000), proceso(30, 20, 3000), proceso(40, 99, 4000)];
  assert.deepEqual(reconocidos(COMANDO, antes), [10, 20, 30]);
  assert.deepEqual(reconocidos(COMANDO, antes, antes.filter(({ pid }) => pid !== 20)), [10, 30]);
});

test('crearPropios conserva al hijo cuando el PID de su padre se reutilizo', () => {
  const antes = [proceso(10, 1, 1000), proceso(20, 10, 2000), proceso(30, 20, 3000)];
  // El PID 20 se reutilizo despues, tambien en la corrida: es otro proceso nuestro.
  const despues = [proceso(10, 1, 1000), proceso(20, 10, 9000), proceso(30, 20, 3000)];
  assert.deepEqual(reconocidos(COMANDO, antes, despues), [10, 20, 30]);
});

test('crearPropios no reconoce al hijo cuando el unico padre nacio despues', () => {
  const lista = [proceso(10, 1, 1000), proceso(20, 10, 9000), proceso(30, 20, 3000)];
  assert.deepEqual(reconocidos(COMANDO, lista), [10, 20]);
});

test('crearPropios no incluye procesos que no descienden del comando', () => {
  const lista = [proceso(10, 1, 1000), proceso(50, 2, 1500), proceso(60, 50, 1600)];
  assert.deepEqual(reconocidos(COMANDO, lista), [10]);
});

test('crearPropios no reconoce a nadie si todavia no se lanzo el comando', () => {
  assert.deepEqual(reconocidos(null, [proceso(20, 10, 2000)]), []);
  assert.deepEqual(reconocidos(undefined, [proceso(10, 1, 1000), proceso(20, 10, 2000)]), []);
});

test('crearPropios reconoce a los hijos de un comando que ninguna lista vio', () => {
  const lista = [proceso(20, 10, 1100), proceso(30, 20, 1200)];
  assert.deepEqual(reconocidos({ ...COMANDO, hastaMs: 1150 }, lista), [20, 30]);
});

test('crearPropios no cuenta un PID viejo ni a sus hijos', () => {
  const lista = [
    // Un proceso con el PID del comando nacio 7 s antes: no es el comando.
    proceso(10, 1, 3000),
    proceso(20, 10, 4000),
    proceso(30, 20, 5000),
  ];
  assert.deepEqual(reconocidos({ pid: 10, desdeMs: 10000, lanzadoMs: 10000, existeMs: 0, hastaMs: null }, lista), []);
});

test('elegirHuerfanos toma los descendientes vivos de un registro abandonado', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node trabajo.mjs',
    etiqueta: 'mi etiqueta',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node nieto.mjs', inicioMs: 5000 }],
  };
  const procesos = [proceso(200, 100, 5000)];
  const resultado = elegirHuerfanos({ registros: [registro], procesos, ahoraMs: 10000, edadNavegadorMs: 600000 });
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].pid, 200);
  assert.equal(resultado[0].origen, 'mi etiqueta');
});

test('elegirHuerfanos usa el comando del registro cuando no hay etiqueta', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node trabajo.mjs',
    etiqueta: '',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node nieto.mjs', inicioMs: 5000 }],
  };
  const resultado = elegirHuerfanos({ registros: [registro], procesos: [proceso(200, 100, 5000)] });
  assert.equal(resultado[0].origen, 'node trabajo.mjs');
});

test('elegirHuerfanos ignora registros cuyo con-limite sigue vivo', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'con-limite',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const procesos = [proceso(100, 1, 1000), proceso(200, 100, 5000)];
  assert.deepEqual(elegirHuerfanos({ registros: [registro], procesos }), []);
});

test('elegirHuerfanos exige el mismo PID e inicio (exacto en Windows, 2 s en los demas)', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'con-limite',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const conInicio = (inicioMs, windows) =>
    elegirHuerfanos({ registros: [registro], procesos: [proceso(200, 100, inicioMs)], windows }).map((item) => item.pid);
  assert.deepEqual(conInicio(5000, true), [200]);
  assert.deepEqual(conInicio(5001, true), []);
  assert.deepEqual(conInicio(7000, false), [200]);
  assert.deepEqual(conInicio(7001, false), []);
});

test('elegirHuerfanos no devuelve procesos que no estan en ningun registro', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'con-limite',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const procesos = [proceso(300, 1, 5000, 'node.exe', 'otro')];
  assert.deepEqual(elegirHuerfanos({ registros: [registro], procesos }), []);
});

test('elegirHuerfanos nunca devuelve los procesos propios ni sus ancestros', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'con-limite',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const procesos = [proceso(200, 100, 5000)];
  const resultado = elegirHuerfanos({ registros: [registro], procesos, propios: [200, 999] });
  assert.deepEqual(resultado, []);
});

test('elegirHuerfanos devuelve el comando lanzado que sigue vivo con el origen del registro', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs -- node lanza.mjs',
    etiqueta: 'comando vivo',
    descendientes: [
      { pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node lanza.mjs', inicioMs: 5000 },
      { pid: 300, ppid: 200, nombre: 'node.exe', comando: 'node nieto.mjs', inicioMs: 6000 },
    ],
  };
  const procesos = [proceso(200, 100, 5000), proceso(300, 200, 6000)];
  const resultado = elegirHuerfanos({ registros: [registro], procesos });
  assert.deepEqual(
    resultado.map((item) => [item.pid, item.origen]),
    [
      [200, 'comando vivo'],
      [300, 'comando vivo'],
    ],
  );
});

test('elegirHuerfanos no devuelve el comando si su con-limite sigue vivo', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node lanza.mjs', inicioMs: 5000 }],
  };
  const procesos = [proceso(100, 1, 1000), proceso(200, 100, 5000)];
  assert.deepEqual(elegirHuerfanos({ registros: [registro], procesos }), []);
});

test('elegirHuerfanos no devuelve el comando si el PID vive con otro inicio', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node lanza.mjs', inicioMs: 5000 }],
  };
  const conInicio = (inicioMs, windows) =>
    elegirHuerfanos({ registros: [registro], procesos: [proceso(200, 100, inicioMs)], windows }).map((item) => item.pid);
  assert.deepEqual(conInicio(5000, true), [200]);
  assert.deepEqual(conInicio(4999, true), []);
  assert.deepEqual(conInicio(7000, false), [200]);
  assert.deepEqual(conInicio(7001, false), []);
});

function navegador({ pid = 500, ppid = 1, nombre = 'chrome.exe', comando = 'chrome --headless', inicioMs = 0 } = {}) {
  return { pid, ppid, nombre, comando, inicioMs };
}

test('elegirHuerfanos reconoce los cuatro navegadores headless y sus rutas', () => {
  const ahora = 1000000;
  const inicio = ahora - 600001;
  const nombres = [
    'chrome',
    'chrome.exe',
    'msedge.exe',
    'chromium',
    'headless_shell.exe',
    'C:\\Program Files\\Google\\Chrome\\chrome.exe',
  ];
  const procesos = nombres.map((nombre, indice) =>
    navegador({ pid: 500 + indice, nombre, comando: '"chrome" --headless=new --remote-debugging-port=0', inicioMs: inicio }),
  );
  const resultado = elegirHuerfanos({ procesos, ahoraMs: ahora, edadNavegadorMs: 600000 });
  assert.equal(resultado.length, nombres.length);
  for (const item of resultado) assert.equal(item.origen, 'navegador headless');
});

test('elegirHuerfanos respeta el limite exacto de edadNavegadorMs', () => {
  const edad = 600000;
  const ahora = 1000000;
  const justoEnElLimite = elegirHuerfanos({
    procesos: [navegador({ inicioMs: ahora - edad })],
    ahoraMs: ahora,
    edadNavegadorMs: edad,
  });
  assert.deepEqual(justoEnElLimite, []);
  const unMilisegundoMas = elegirHuerfanos({
    procesos: [navegador({ inicioMs: ahora - edad - 1 })],
    ahoraMs: ahora,
    edadNavegadorMs: edad,
  });
  assert.deepEqual(unMilisegundoMas.map((item) => item.pid), [500]);
});

test('elegirHuerfanos toma por padre al que nacio en el mismo milisegundo', () => {
  const procesos = (padreMs) => [proceso(77, 1, padreMs), navegador({ ppid: 77, inicioMs: 5000 })];
  const pids = (padreMs) => elegirHuerfanos({ procesos: procesos(padreMs), ahoraMs: 9000 }).map(({ pid }) => pid);
  assert.deepEqual(pids(5000), []);
  assert.deepEqual(pids(5001), [500]);
});

test('elegirHuerfanos no marca navegadores cuyo padre sigue vivo', () => {
  const ahora = 1000000;
  const procesos = [
    navegador({ inicioMs: ahora - 700000 }),
    proceso(1, 0, ahora - 900000, 'explorer.exe', 'explorer'),
  ];
  assert.deepEqual(elegirHuerfanos({ procesos, ahoraMs: ahora, edadNavegadorMs: 600000 }), []);
});

test('elegirHuerfanos marca navegadores cuyo padre nacio despues', () => {
  const ahora = 1000000;
  const procesos = [
    navegador({ inicioMs: ahora - 700000 }),
    proceso(1, 0, ahora - 100000, 'otro.exe', 'otro'),
  ];
  const resultado = elegirHuerfanos({ procesos, ahoraMs: ahora, edadNavegadorMs: 600000 });
  assert.deepEqual(resultado.map((item) => item.pid), [500]);
});

test('elegirHuerfanos descarta navegadores con --type= o sin --headless', () => {
  const ahora = 1000000;
  const inicio = ahora - 700000;
  const procesos = [
    navegador({ pid: 500, inicioMs: inicio, comando: 'chrome --headless --type=renderer' }),
    navegador({ pid: 501, inicioMs: inicio, comando: 'chrome --remote-debugging-port=0' }),
    navegador({ pid: 502, inicioMs: inicio, nombre: 'otro.exe', comando: 'otro.exe --headless' }),
  ];
  assert.deepEqual(elegirHuerfanos({ procesos, ahoraMs: ahora, edadNavegadorMs: 600000 }), []);
});

test('esNavegadorHeadless acepta --headless=new y nombres con .exe', () => {
  assert.equal(esNavegadorHeadless(navegador({ comando: 'msedge.exe --headless=new' })), true);
  assert.equal(esNavegadorHeadless(navegador({ comando: 'msedge.exe --headless' })), true);
  assert.equal(esNavegadorHeadless(navegador({ nombre: 'firefox.exe', comando: 'firefox --headless' })), false);
  assert.equal(esNavegadorHeadless(navegador({ comando: 'msedge.exe --headless --type=gpu-process' })), false);
});

test('esHostDeConsola acepta conhost.exe con y sin prefijo y ruta absoluta', () => {
  const trueComandos = [
    '\\??\\C:\\windows\\system32\\conhost.exe 0x4',
    'C:\\Windows\\System32\\CONHOST.EXE 0xffffffff',
    'conhost.exe 0x4',
    '\\??\\D:\\x\\conhost.exe 0xA',
    '  conhost.exe 0x4  ',
  ];
  for (const comando of trueComandos) {
    assert.equal(esHostDeConsola({ nombre: 'conhost.exe', comando }), true, comando);
  }
  assert.equal(esHostDeConsola({ nombre: 'CONHOST.EXE', comando: 'conhost.exe 0x4' }), true);
});

test('esHostDeConsola rechaza formas que no cumplen exactamente el comando', () => {
  const falsosComandos = [
    'conhost.exe --headless cmd.exe',
    '\\??\\C:\\windows\\system32\\conhost.exe 0x4 extra',
    'conhost.exe 0x',
    'conhost.exe 0xG',
    'conhost.exe  0x4',
    'C:\\x\\miconhost.exe 0x4',
    'C:/windows/system32/conhost.exe 0x4',
    'C:\\windows\\system32\\conhost.exe0x4',
    '',
    // Un conhost --headless que lanza otro comando no pasa por una ruta.
    'C:\\Windows\\System32\\conhost.exe --headless C:\\app\\conhost.exe 0x4',
    'C:\\Windows\\System32\\conhost.exe --headless sub\\conhost.exe 0x4',
    // \??\ solo va delante de una unidad.
    '\\??\\conhost.exe 0x4',
    '\\??\\x\\conhost.exe 0x4',
    // Carpetas con espacios o caracteres invalidos.
    'C:\\Program Files\\conhost.exe 0x4',
    'C:\\a|b\\conhost.exe 0x4',
    'C:\\a\\\\conhost.exe 0x4',
    'CC:\\conhost.exe 0x4',
  ];
  for (const comando of falsosComandos) {
    assert.equal(esHostDeConsola({ nombre: 'conhost.exe', comando }), false, comando);
  }
  assert.equal(esHostDeConsola({ nombre: 'node.exe', comando: 'conhost.exe 0x4' }), false);
  assert.equal(esHostDeConsola({ nombre: 'conhost.exe' }), false);
  assert.equal(esHostDeConsola({ comando: 'conhost.exe 0x4' }), false);
  assert.equal(esHostDeConsola(null), false);
  assert.equal(esHostDeConsola(undefined), false);
  assert.equal(esHostDeConsola({}), false);
});

test('propiosDe sube por la cadena de padres', () => {
  const procesos = [proceso(300, 200, 1000), proceso(200, 100, 500), proceso(100, 0, 100)];
  const propios = propiosDe(300, procesos);
  assert.deepEqual([...propios].sort((a, b) => a - b), [100, 200, 300]);
});

test('parsearPs entiende el formato de ps con lstart', () => {
  const texto = '  123   45 Mon Dec  7 10:20:00 2026 /usr/bin/node script.mjs\n';
  const [procesoParseado] = parsearPs(texto);
  assert.equal(procesoParseado.pid, 123);
  assert.equal(procesoParseado.ppid, 45);
  assert.equal(procesoParseado.nombre, 'node');
  assert.equal(procesoParseado.comando, '/usr/bin/node script.mjs');
  assert.equal(procesoParseado.inicioMs, Date.parse('Mon Dec  7 10:20:00 2026'));
});

test('elegirHuerfanos protege los navegadores de un registro con con-limite vivo', () => {
  const ahora = 5000000;
  const inicioViejo = ahora - 700000;
  const conLimite = proceso(100, 1, 1000, 'node.exe', 'node con-limite.mjs');
  const protegido = navegador({ pid: 600, ppid: 42, inicioMs: inicioViejo });
  const ajeno = navegador({ pid: 601, ppid: 43, inicioMs: inicioViejo });
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs',
    descendientes: [
      {
        pid: 600,
        ppid: 42,
        nombre: 'chrome.exe',
        comando: 'chrome --headless',
        // Mismo PID e inicio con la tolerancia de mismoInicio.
        inicioMs: inicioViejo + 1500,
      },
    ],
  };

  const conVivo = elegirHuerfanos({
    registros: [registro],
    procesos: [conLimite, protegido, ajeno],
    ahoraMs: ahora,
    edadNavegadorMs: 600000,
  });
  assert.deepEqual(conVivo.map((item) => item.pid), [601]);

  // Con el con-limite muerto, el navegador se marca una sola vez como
  // descendiente del registro (no tambien como navegador headless).
  // Para cerrarlo la hora tiene que ser la suya: la tolerancia solo protege.
  const exacto = { ...registro, descendientes: [{ ...registro.descendientes[0], inicioMs: inicioViejo }] };
  const conMuerto = elegirHuerfanos({
    registros: [exacto],
    procesos: [protegido, ajeno],
    ahoraMs: ahora,
    edadNavegadorMs: 600000,
  });
  assert.deepEqual(
    conMuerto.map((item) => [item.pid, item.origen]),
    [
      [600, 'node con-limite.mjs'],
      [601, 'navegador headless'],
    ],
  );
});

test('leerRegistro devuelve null si el archivo no existe', async () => {
  const estado = await crearEstado();
  try {
    assert.equal(await leerRegistro(path.join(estado, '123-456.json')), null);

    const valido = path.join(estado, '100-1000.json');
    await fsp.writeFile(
      valido,
      JSON.stringify({ pid: 100, inicioMs: 1000, descendientes: [] }),
      'utf8',
    );
    const invalido = path.join(estado, '200-2000.json');
    await fsp.writeFile(invalido, '{ esto no es json', 'utf8');

    const { registros, errores } = await leerRegistros(estado);
    assert.equal(registros.length, 1);
    assert.equal(registros[0].pid, 100);
    assert.equal(registros[0].archivo, valido);
    assert.equal(errores.length, 1);
    assert.ok(errores[0].startsWith(`registro invalido: ${invalido} (`), errores[0]);
  } finally {
    await borrarEstado(estado);
  }
});

test('README describe el sondeo, la variable de prueba y los limites de Linux y macOS', async () => {
  const texto = await fsp.readFile(path.join(RAIZ, 'README.md'), 'utf8');
  assert.ok(texto.includes('min(PROCESOS_POLL_MS, 250)'), texto);
  assert.ok(texto.includes('mínimo de 50 ms en Windows y de 100 ms en los demás'), texto);
  assert.ok(texto.includes('PROCESOS_PRUEBA_FALLA_LISTA'), texto);
  assert.ok(texto.includes('solo para pruebas'), texto);
  assert.match(texto, /Probada en\s+Windows 11/, texto);
  assert.ok(texto.includes('precisión de segundos'), texto);
  assert.ok(texto.includes('ruta de un navegador tiene espacios'), texto);
  assert.ok(texto.includes('no su subárbol'), texto);
});
