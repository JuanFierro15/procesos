import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  armarArbol,
  cerrarArbolPosix,
  edadNavegadorMs,
  elegirHuerfanos,
  esNavegadorHeadless,
  intervaloPollMs,
  leerRegistro,
  leerRegistros,
  listarPosix,
  mismoInicio,
  parsearComm,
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

test('armarArbol arma la cadena completa aunque el intermedio ya este muerto', () => {
  const raiz = { pid: 10, inicioMs: 1000 };
  const observados = [
    proceso(10, 1, 1000),
    proceso(20, 10, 2000),
    proceso(30, 20, 3000),
    proceso(40, 99, 4000),
  ];
  const descendientes = armarArbol({ raiz, procesos: observados });
  assert.deepEqual(
    descendientes.map((item) => item.pid),
    [20, 30],
  );
});

test('armarArbol usa la instancia de padre anterior al hijo cuando el PID se reutilizo', () => {
  const raiz = { pid: 10, inicioMs: 1000 };
  const observados = [
    proceso(10, 1, 1000),
    proceso(20, 10, 2000),
    proceso(30, 20, 3000),
    // El PID 20 se reutilizo despues: no puede ser el padre del hijo 30.
    proceso(20, 10, 9000),
  ];
  const descendientes = armarArbol({ raiz, procesos: observados });
  assert.deepEqual(
    descendientes.map((item) => item.pid),
    [20, 20, 30],
  );
});

test('armarArbol corta la cadena cuando el unico padre nacio despues del hijo', () => {
  const raiz = { pid: 10, inicioMs: 1000 };
  const observados = [
    proceso(10, 1, 1000),
    // El PID 20 se reutilizo despues del hijo 30: no puede ser su padre.
    proceso(20, 10, 9000),
    proceso(30, 20, 3000),
  ];
  const descendientes = armarArbol({ raiz, procesos: observados });
  assert.deepEqual(
    descendientes.map((item) => item.pid),
    [20],
  );
});

test('armarArbol no incluye procesos que no descienden de la raiz', () => {
  const raiz = { pid: 10, inicioMs: 1000 };
  const observados = [proceso(10, 1, 1000), proceso(50, 2, 1500), proceso(60, 50, 1600)];
  assert.deepEqual(armarArbol({ raiz, procesos: observados }), []);
});

test('armarArbol devuelve nada si la raiz no esta en lo observado', () => {
  const raiz = { pid: 10, inicioMs: 1000 };
  const observados = [proceso(20, 10, 2000)];
  assert.deepEqual(armarArbol({ raiz, procesos: observados }), []);
});

test('armarArbol reconoce a los hijos del comando con una raiz provisional', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  const observados = [
    // Proceso provisional que agrega con-limite antes de la primera observacion.
    proceso(10, 1, 10000),
    proceso(20, 10, 10100),
    proceso(30, 20, 10200),
  ];
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados }).map((item) => item.pid),
    [20, 30],
  );
});

test('armarArbol con una raiz provisional no cuenta un PID viejo ni a sus hijos', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  const observados = [
    // Un proceso con el PID de la raiz nacio 7 s antes: no es el comando.
    proceso(10, 1, 3000),
    proceso(20, 10, 4000),
    proceso(30, 20, 5000),
    // El proceso provisional de la raiz, nacido en el lanzamiento.
    proceso(10, 1, 10000),
  ];
  assert.deepEqual(armarArbol({ raiz, procesos: observados }), []);
});

test('elegirHuerfanos toma los descendientes vivos de un registro abandonado', () => {
  const registro = {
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
    pid: 100,
    inicioMs: 1000,
    comando: 'con-limite',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const procesos = [proceso(100, 1, 1000), proceso(200, 100, 5000)];
  assert.deepEqual(elegirHuerfanos({ registros: [registro], procesos }), []);
});

test('elegirHuerfanos exige el mismo PID e inicio (2 s de tolerancia)', () => {
  const registro = {
    pid: 100,
    inicioMs: 1000,
    comando: 'con-limite',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const conOtraHora = elegirHuerfanos({
    registros: [registro],
    procesos: [proceso(200, 100, 7001)],
  });
  assert.deepEqual(conOtraHora, []);
  const enElLimite = elegirHuerfanos({
    registros: [registro],
    procesos: [proceso(200, 100, 7000)],
  });
  assert.deepEqual(enElLimite.map((item) => item.pid), [200]);
});

test('elegirHuerfanos no devuelve procesos que no estan en ningun registro', () => {
  const registro = {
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
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node lanza.mjs', inicioMs: 5000 }],
  };
  const procesos = [proceso(100, 1, 1000), proceso(200, 100, 5000)];
  assert.deepEqual(elegirHuerfanos({ registros: [registro], procesos }), []);
});

test('elegirHuerfanos no devuelve el comando si el PID vive con un inicio a mas de 2 s', () => {
  const registro = {
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node lanza.mjs', inicioMs: 5000 }],
  };
  const lejano = elegirHuerfanos({
    registros: [registro],
    procesos: [proceso(200, 100, 7001)],
  });
  assert.deepEqual(lejano, []);
  const enElLimite = elegirHuerfanos({
    registros: [registro],
    procesos: [proceso(200, 100, 7000)],
  });
  assert.deepEqual(enElLimite.map((item) => item.pid), [200]);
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
  const conMuerto = elegirHuerfanos({
    registros: [registro],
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
  assert.match(texto, /nació hasta 1 s\s+antes que él se toma por el comando/, texto);
  assert.match(texto, /un hijo que nace después de la lista no se alcanza/, texto);
  assert.match(texto, /`Google Chrome for Testing`/, texto);
});

test('armarArbol reconoce hijos de la raiz provisional con toleranciaRaizMs de 1000', () => {
  const raiz = { pid: 10, inicioMs: 10400 };
  const observados = [
    proceso(10, 1, 10400),
    proceso(20, 10, 10000),
    proceso(30, 20, 10000),
  ];
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 1000 }).map((item) => item.pid),
    [20, 30],
  );
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 0 }).map((item) => item.pid),
    [],
  );
});

test('armarArbol aplica la tolerancia de la raiz en el limite exacto de 1000 ms', () => {
  const raiz = { pid: 10, inicioMs: 10400 };
  const enElLimite = [proceso(10, 1, 10400), proceso(20, 10, 9400)];
  const unMsAntes = [proceso(10, 1, 10400), proceso(20, 10, 9399)];
  assert.deepEqual(
    armarArbol({ raiz, procesos: enElLimite, toleranciaRaizMs: 1000 }).map((item) => item.pid),
    [20],
  );
  assert.deepEqual(
    armarArbol({ raiz, procesos: unMsAntes, toleranciaRaizMs: 1000 }).map((item) => item.pid),
    [],
  );
});

test('armarArbol no aplica la tolerancia a un eslabon que no es la raiz', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  const observados = [
    proceso(10, 1, 10000),
    proceso(40, 10, 11000),
    proceso(50, 40, 10500),
  ];
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 1000 }).map((item) => item.pid),
    [40],
  );
});

test('armarArbol con toleranciaRaizMs no cuenta un PID viejo ni a sus hijos', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  const observados = [
    proceso(10, 1, 3000),
    proceso(20, 10, 4000),
    proceso(30, 20, 5000),
    proceso(10, 1, 10000),
  ];
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 1000 }),
    [],
  );
});

test('armarArbol usa tolerancia 0 en Windows y 1000 fuera de Windows por defecto', () => {
  const raiz = { pid: 10, inicioMs: 10400 };
  const observados = [
    proceso(10, 1, 10400),
    proceso(20, 10, 10000),
    proceso(30, 20, 10000),
  ];
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    assert.deepEqual(
      armarArbol({ raiz, procesos: observados }).map((item) => item.pid),
      [],
    );
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    assert.deepEqual(
      armarArbol({ raiz, procesos: observados }).map((item) => item.pid),
      [20, 30],
    );
    assert.deepEqual(
      armarArbol({ raiz, procesos: [proceso(10, 1, 10400), proceso(20, 10, 9400)] }).map(
        (item) => item.pid,
      ),
      [20],
    );
    assert.deepEqual(
      armarArbol({ raiz, procesos: [proceso(10, 1, 10400), proceso(20, 10, 9399)] }),
      [],
    );
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    assert.deepEqual(
      armarArbol({ raiz, procesos: observados }).map((item) => item.pid),
      [20, 30],
    );
    assert.deepEqual(
      armarArbol({ raiz, procesos: [proceso(10, 1, 10400), proceso(20, 10, 9400)] }).map(
        (item) => item.pid,
      ),
      [20],
    );
    assert.deepEqual(
      armarArbol({ raiz, procesos: [proceso(10, 1, 10400), proceso(20, 10, 9399)] }),
      [],
    );
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
});

test('parsearComm lee pid y comm con espacios e ignora lineas invalidas', () => {
  const texto = [
    '',
    '   1 /sbin/launchd',
    '  812 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome   ',
    '  abc no-es-pid',
    '   0 /cero',
    '  -5 /negativo',
    '',
  ].join('\n');
  const nombres = parsearComm(texto);
  assert.ok(nombres instanceof Map);
  assert.equal(nombres.size, 2);
  assert.equal(nombres.get(1), '/sbin/launchd');
  assert.equal(nombres.get(812), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
});

test('parsearPs usa el nombre de ps comm con basename y el primer token si falta', () => {
  const lineaPs =
    '  812     1 Fri Dec 18 10:20:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless\n';
  const nombres = parsearComm('  812 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n');
  const conNombres = parsearPs(lineaPs, nombres);
  assert.equal(conNombres[0].nombre, 'Google Chrome');
  assert.equal(
    conNombres[0].comando,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless',
  );
  const sinMapa = parsearPs(lineaPs, new Map());
  assert.equal(sinMapa[0].nombre, 'Google');
  const sinSegundo = parsearPs(lineaPs);
  assert.equal(sinSegundo[0].nombre, 'Google');
  const mixta =
    lineaPs + '  900     1 Fri Dec 18 10:20:00 2026 /usr/bin/node script.mjs\n';
  const procesos = parsearPs(mixta, nombres);
  assert.equal(procesos[0].nombre, 'Google Chrome');
  assert.equal(procesos[1].nombre, 'node');
});

test('esNavegadorHeadless reconoce los nombres de macOS con espacios y mayusculas', () => {
  const aceptados = [
    'Google Chrome',
    'google chrome',
    'GOOGLE CHROME',
    'Google Chrome for Testing',
    'google chrome for testing',
    'Microsoft Edge',
    'MICROSOFT EDGE',
    'Chromium',
  ];
  for (const nombre of aceptados) {
    assert.equal(
      esNavegadorHeadless({ nombre, comando: `${nombre} --headless` }),
      true,
      nombre,
    );
  }
  for (const nombre of ['Google Chrome Helper', 'Google']) {
    assert.equal(
      esNavegadorHeadless({ nombre, comando: `${nombre} --headless` }),
      false,
      nombre,
    );
  }
  for (const nombre of ['Google Chrome', 'Google Chrome for Testing', 'Microsoft Edge']) {
    assert.equal(
      esNavegadorHeadless({ nombre, comando: `${nombre} --headless --type=renderer` }),
      false,
      nombre,
    );
  }
});

test('listarPosix corre ps de args y comm con LC_ALL=C y usa los nombres', async () => {
  const llamadas = [];
  const salidaPs =
    '  812     1 Fri Dec 18 10:20:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless\n';
  const ejecutarFn = async (programa, argumentos, opciones) => {
    llamadas.push({ programa, argumentos, opciones });
    if (argumentos.includes('pid=,ppid=,lstart=,args=')) return salidaPs;
    if (argumentos.includes('pid=,comm=')) {
      return '  812 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n';
    }
    throw new Error('argumentos inesperados');
  };
  const procesos = await listarPosix(ejecutarFn);
  assert.equal(llamadas.length, 2);
  assert.equal(llamadas[0].programa, 'ps');
  assert.deepEqual(llamadas[0].argumentos, ['-eo', 'pid=,ppid=,lstart=,args=']);
  assert.equal(llamadas[0].opciones.entorno.LC_ALL, 'C');
  assert.equal(llamadas[0].opciones.entorno.LANG, 'C');
  assert.equal(llamadas[1].programa, 'ps');
  assert.deepEqual(llamadas[1].argumentos, ['-eo', 'pid=,comm=']);
  assert.equal(llamadas[1].opciones.entorno.LC_ALL, 'C');
  assert.equal(llamadas[1].opciones.entorno.LANG, 'C');
  assert.equal(procesos.length, 1);
  assert.equal(procesos[0].nombre, 'Google Chrome');
});

test('listarPosix sigue con el primer token si ps comm falla', async () => {
  const salidaPs =
    '  812     1 Fri Dec 18 10:20:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless\n';
  const ejecutarFn = async (programa, argumentos) => {
    if (argumentos.includes('pid=,comm=')) throw new Error('comm fallo');
    return salidaPs;
  };
  const procesos = await listarPosix(ejecutarFn);
  assert.equal(procesos.length, 1);
  assert.equal(procesos[0].nombre, 'Google');
});

test('listarPosix rechaza con el error del primer ps', async () => {
  const errorPs = new Error('ps fallo');
  let llamadas = 0;
  const ejecutarFn = async (programa, argumentos) => {
    llamadas++;
    if (argumentos.includes('pid=,comm=')) return '';
    throw errorPs;
  };
  await assert.rejects(listarPosix(ejecutarFn), (error) => error === errorPs);
  assert.equal(llamadas, 1);
});

test('cerrarArbolPosix mata la raiz y su subarbol segun una sola lista', async () => {
  const lista = [
    proceso(100, 1, 1000),
    proceso(103, 100, 1200),
    proceso(101, 100, 1100),
    proceso(102, 101, 1300),
    proceso(104, 102, 1400),
    proceso(200, 1, 1500),
    proceso(201, 200, 1600),
  ];
  let vecesLista = 0;
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => {
      vecesLista++;
      return lista;
    },
    matar: (p) => {
      muertos.push(p);
    },
  });
  assert.equal(vecesLista, 1);
  assert.equal(resultado, true);
  assert.deepEqual(muertos, [100, 101, 102, 103, 104]);
});

test('cerrarArbolPosix no repite PIDs ni entra en un ciclo de ppid', async () => {
  const lista = [
    proceso(100, 101, 1000),
    proceso(101, 100, 1100),
    proceso(101, 100, 1100),
    proceso(102, 101, 1200),
  ];
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => lista,
    matar: (p) => {
      muertos.push(p);
    },
  });
  assert.equal(resultado, true);
  assert.deepEqual(muertos, [100, 101, 102]);
});

test('cerrarArbolPosix mata solo la raiz si listar falla y devuelve si pudo', async () => {
  const muertos = [];
  const conLista = await cerrarArbolPosix(100, {
    listar: async () => {
      throw new Error('sin lista');
    },
    matar: (p) => {
      muertos.push(p);
    },
  });
  assert.equal(conLista, true);
  assert.deepEqual(muertos, [100]);
  const rechaza = await cerrarArbolPosix(100, {
    listar: async () => {
      throw new Error('sin lista');
    },
    matar: () => {
      throw new Error('ESRCH');
    },
  });
  assert.equal(rechaza, false);
});

test('cerrarArbolPosix sigue con los descendientes si matar lanza', async () => {
  const lista = [
    proceso(100, 1, 1000),
    proceso(101, 100, 1100),
    proceso(102, 101, 1200),
    proceso(103, 100, 1300),
  ];
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => lista,
    matar: (p) => {
      muertos.push(p);
      if (p === 100) throw new Error('ESRCH');
      if (p === 102) throw new Error('EPERM');
    },
  });
  assert.equal(resultado, false);
  assert.deepEqual(muertos, [100, 101, 102, 103]);
});

test('cerrarArbolPosix nunca mata process.pid', async () => {
  const lista = [
    proceso(100, 1, 1000),
    proceso(101, 100, 1100),
    proceso(process.pid, 100, 1200),
  ];
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => lista,
    matar: (p) => {
      muertos.push(p);
    },
  });
  assert.equal(resultado, true);
  assert.deepEqual(muertos, [100, 101]);
  assert.equal(muertos.includes(process.pid), false);

  const conPropioPid = [];
  const resultadoPropio = await cerrarArbolPosix(process.pid, {
    listar: async () => [proceso(process.pid, 1, 1000), proceso(101, process.pid, 1100)],
    matar: (p) => {
      conPropioPid.push(p);
    },
  });
  assert.equal(resultadoPropio, false);
  assert.equal(conPropioPid.includes(process.pid), false);
  assert.deepEqual(conPropioPid, [101]);
});

test('cerrarArbolPosix devuelve false sin tocar nada si el pid no es entero positivo', async () => {
  let llamadas = 0;
  for (const pid of [0, -5, 1.5, Number.NaN, '100', null, undefined]) {
    const resultado = await cerrarArbolPosix(pid, {
      listar: async () => {
        llamadas++;
        return [];
      },
      matar: () => {
        llamadas++;
      },
    });
    assert.equal(resultado, false, String(pid));
  }
  assert.equal(llamadas, 0);
});

test('armarArbol no toma a un proceso como su propio padre', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  const observados = [
    proceso(10, 1, 10000),
    proceso(10, 10, 15000),
  ];
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 1000 }),
    [proceso(10, 10, 15000)],
  );
});

test('cerrarArbolPosix ignora entradas nulas en la lista', async () => {
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => [null, proceso(100, 1, 1000)],
    matar: (p) => {
      muertos.push(p);
    },
  });
  assert.equal(resultado, true);
  assert.deepEqual(muertos, [100]);
});

test('cerrarArbolPosix ignora procesos con pid o ppid invalidos en la lista', async () => {
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => [
      proceso(0, 100, 1100),
      proceso(100, 1, 1000),
      proceso(-5, 100, 1200),
      proceso(102, 'no-num', 1300),
    ],
    matar: (p) => {
      muertos.push(p);
    },
  });
  assert.equal(resultado, true);
  assert.deepEqual(muertos, [100]);
});

test('cerrarArbolPosix no entra al subarbol de process.pid', async () => {
  const lista = [
    proceso(100, 1, 1000),
    proceso(process.pid, 100, 1100),
    proceso(300, process.pid, 1200),
    proceso(101, 100, 1300),
  ];
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => lista,
    matar: (p) => {
      muertos.push(p);
    },
  });
  assert.equal(resultado, true);
  assert.deepEqual(muertos, [100, 101]);
  assert.equal(muertos.includes(process.pid), false);
  assert.equal(muertos.includes(300), false);
});
