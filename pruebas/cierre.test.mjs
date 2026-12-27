// Cerrar por identidad: solo al proceso que tiene ese PID y ese inicio.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  cerrarPorIdentidad,
  conLimiteVivo,
  ejecutar,
  elegirHuerfanos,
  elegirSinComprobar,
  esWindows,
  mismaIdentidad,
  vivosDeRegistro,
} from '../lib/procesos.mjs';
import {
  HUERFANOS,
  borrarEstado,
  buscarEnArbol,
  crearEstado,
  durmiente,
  ejecutarArchivo,
  entorno,
  escribirRegistroFalso,
  esperar,
  estaVivo,
  limpiarVigilados,
  procesos,
  registrosDe,
  vigilar,
  vigilarProceso,
} from './ayudas.mjs';

const SOLO_WINDOWS = { skip: !esWindows() && 'solo Windows', timeout: 120000 };
const EN_TODOS = { timeout: 120000 };

afterEach(limpiarVigilados);

function proceso(pid, ppid, inicioMs, nombre = 'node.exe', comando = `comando ${pid}`) {
  return { pid, ppid, nombre, comando, inicioMs };
}

// Lanza procesos que duermen y los devuelve como los trae una lista.
async function durmientes(cuantos) {
  const hijos = Array.from({ length: cuantos }, () => vigilar(durmiente()));
  const vistos = [];
  for (const hijo of hijos) {
    const visto = await vigilarProceso(hijo);
    assert.ok(visto, `${hijo.pid} no salio en la lista`);
    vistos.push(visto);
  }
  return vistos;
}

const vivosDe = async (lista) => {
  const vivos = [];
  for (const visto of lista) if (await estaVivo(visto)) vivos.push(visto.pid);
  return vivos;
};

test('mismaIdentidad: exacta en Windows, hasta 2 s en los demas', () => {
  const uno = { pid: 7, inicioMs: 5000 };
  const casos = [
    [{ pid: 7, inicioMs: 5000 }, true, true],
    [{ pid: 7, inicioMs: 5001 }, false, true],
    [{ pid: 7, inicioMs: 3000 }, false, true],
    [{ pid: 7, inicioMs: 7000 }, false, true],
    [{ pid: 7, inicioMs: 7001 }, false, false],
    [{ pid: 8, inicioMs: 5000 }, false, false],
    [null, false, false],
    [undefined, false, false],
  ];
  for (const [otro, enWindows, enLosDemas] of casos) {
    const caso = JSON.stringify(otro);
    assert.equal(mismaIdentidad(uno, otro, true), enWindows, caso);
    assert.equal(mismaIdentidad(otro, uno, true), enWindows, caso);
    assert.equal(mismaIdentidad(uno, otro, false), enLosDemas, caso);
    assert.equal(mismaIdentidad(otro, uno, false), enLosDemas, caso);
  }
  // Sin hora no hay identidad.
  for (const windows of [true, false]) assert.equal(mismaIdentidad({ pid: 7 }, { pid: 7 }, windows), false);
});

test('en Windows cierra solo a los que tienen el inicio pedido, y uno que falla no corta a los demas', SOLO_WINDOWS, async () => {
  const [antes, despues, primero, segundo, ultimo] = await durmientes(5);
  const sistema = (await procesos()).find((uno) => uno.pid === 4);
  const pedidos = [
    // Sin permiso para cerrarlo.
    sistema,
    { ...antes, inicioMs: antes.inicioMs - 1 },
    primero,
    { pid: 2147483587, inicioMs: 1000 },
    segundo,
    { ...despues, inicioMs: despues.inicioMs + 1 },
    ultimo,
  ];
  assert.deepEqual(await cerrarPorIdentidad(pedidos), [primero, segundo, ultimo]);
  assert.deepEqual(await vivosDe([antes, despues, primero, segundo, ultimo]), [antes.pid, despues.pid]);
});

test('en Windows, si un PID viene con dos horas solo cuenta la que era', SOLO_WINDOWS, async () => {
  const [uno] = await durmientes(1);
  const otraHora = { ...uno, inicioMs: uno.inicioMs - 60000 };
  assert.deepEqual(await cerrarPorIdentidad([otraHora, uno]), [uno]);
  assert.deepEqual(await vivosDe([uno]), []);
});

test('no cierra a los hijos del que cierra', EN_TODOS, async () => {
  const script =
    "const h = require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], " +
    "{ detached: true, stdio: 'ignore', windowsHide: true }); h.unref(); console.log(h.pid); setInterval(()=>{},1000)";
  const padre = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  vigilar(padre);
  const pidHijo = Number(await new Promise((resolver) => padre.stdout.once('data', resolver)));
  const vistoHijo = await buscarEnArbol(padre, (uno) => uno.pid === pidHijo);
  assert.ok(vistoHijo, 'el hijo no esta vivo');
  vigilar(vistoHijo);
  const vistoPadre = await vigilarProceso(padre);
  assert.ok(vistoPadre, 'el padre no esta vivo');
  assert.deepEqual(await cerrarPorIdentidad([vistoPadre]), [vistoPadre]);
  // En Linux sigue en la lista hasta que Node lo recoge.
  await esperar(async () => !(await estaVivo(padre)), { limiteMs: 10000, descripcion: 'que muera el padre' });
  assert.deepEqual(await vivosDe([vistoPadre, vistoHijo]), [pidHijo]);
});

test('en Windows, si el cierre se corta a la mitad cuentan los que ya cerro', SOLO_WINDOWS, async () => {
  const original = childProcess.spawn;
  // Repite la primera linea que recibe y se cuelga.
  const falso =
    "process.stdin.once('data', (d) => process.stdout.write(String(d).split('\\n')[0] + '\\n')); setInterval(() => {}, 1000)";
  childProcess.spawn = (programa, argumentos, opciones) => original(process.execPath, ['-e', falso], opciones);
  syncBuiltinESMExports();
  try {
    const pedidos = [proceso(11, 1, 1000), proceso(12, 1, 2000)];
    const avisos = [];
    const onAviso = ({ message }) => avisos.push(message);
    assert.deepEqual(await cerrarPorIdentidad(pedidos, { limiteMs: 3000, onAviso }), [pedidos[0]]);
    assert.deepEqual(avisos, ['powershell.exe no respondio a tiempo: sin stderr']);
  } finally {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  }
});

test('PROCESOS_PRUEBA_FALLA_CIERRE: no cierra ninguno', { timeout: 60000 }, async () => {
  const [uno] = await durmientes(1);
  process.env.PROCESOS_PRUEBA_FALLA_CIERRE = '1';
  try {
    assert.deepEqual(await cerrarPorIdentidad([uno]), []);
  } finally {
    delete process.env.PROCESOS_PRUEBA_FALLA_CIERRE;
  }
  assert.deepEqual(await vivosDe([uno]), [uno.pid]);
});

// El camino de Linux y macOS, con la lista y el cierre falsos.
async function cerrarEnLosDemas(pedidos, { lista = [], limiteMs = 5000, matar = () => {} } = {}) {
  const limites = [];
  const senales = [];
  const avisos = [];
  const cerrados = await cerrarPorIdentidad(pedidos, {
    limiteMs,
    onAviso: ({ message }) => avisos.push(message),
    windows: false,
    async listar(opciones) {
      limites.push(opciones.limiteMs);
      if (lista === null) throw new Error('falla');
      return lista;
    },
    matar(pid, senal) {
      senales.push([pid, senal]);
      matar(pid);
    },
  });
  assert.deepEqual(avisos, lista === null ? ['falla'] : []);
  return { cerrados, limites, senales };
}

test('en los demas compara con una lista fresca, con 2 s de margen, y manda SIGKILL', async () => {
  const pedidos = [proceso(11, 1, 5000), proceso(12, 1, 5000), proceso(13, 1, 5000), proceso(14, 1, 5000), proceso(15, 1, 5000)];
  const lista = [proceso(11, 1, 7001), proceso(12, 1, 7000), proceso(14, 1, 5000), proceso(15, 1, 3000)];
  const { cerrados, limites, senales } = await cerrarEnLosDemas(pedidos, { lista });
  assert.deepEqual(cerrados.map(({ pid }) => pid), [12, 14, 15]);
  assert.deepEqual(senales, [[12, 'SIGKILL'], [14, 'SIGKILL'], [15, 'SIGKILL']]);
  assert.deepEqual(limites, [5000]);
});

test('en los demas, uno que no se deja cerrar no cuenta ni corta a los que siguen', async () => {
  const pedidos = [proceso(11, 1, 5000), proceso(12, 1, 5000)];
  const matar = (pid) => {
    if (pid === 11) throw new Error('EPERM');
  };
  const { cerrados } = await cerrarEnLosDemas(pedidos, { lista: pedidos, matar });
  assert.deepEqual(cerrados, [pedidos[1]]);
});

test('en los demas, sin lista no se cierra nada; sin tiempo o sin pedidos ni se lista', async () => {
  const pedidos = [proceso(11, 1, 5000)];
  assert.deepEqual(await cerrarEnLosDemas(pedidos, { lista: null }), { cerrados: [], limites: [5000], senales: [] });
  for (const limiteMs of [0, -1, NaN]) {
    assert.deepEqual(await cerrarEnLosDemas(pedidos, { lista: pedidos, limiteMs }), { cerrados: [], limites: [], senales: [] });
  }
  assert.deepEqual(await cerrarEnLosDemas([], { lista: pedidos }), { cerrados: [], limites: [], senales: [] });
});

// Registros con version y sin version.

const registroDe = (pid, descendientes, extra = {}) => ({ version: 2, pid, inicioMs: 1000, comando: 'trabajo', descendientes, ...extra });
const SIN_VERSION = { version: undefined };

test('un registro sin version no da huerfanos: sus vivos salen aparte', () => {
  const lista = [proceso(200, 1, 5000), proceso(201, 1, 5000), proceso(202, 1, 5000)];
  const registros = [
    registroDe(100, [proceso(202, 100, 5000), proceso(200, 100, 5000), proceso(209, 100, 5000)], SIN_VERSION),
    registroDe(101, [proceso(201, 100, 5000)], { etiqueta: 'nuevo' }),
    // Una version que no se conoce tampoco vale.
    registroDe(102, [proceso(200, 100, 5000)], { version: 1 }),
  ];
  const pids = (elegidos) => elegidos.map(({ pid }) => pid);
  assert.deepEqual(pids(elegirHuerfanos({ registros, procesos: lista })), [201]);
  assert.deepEqual(pids(elegirSinComprobar({ registros, procesos: lista })), [200, 202]);
  assert.deepEqual(pids(elegirSinComprobar({ registros, procesos: lista, propios: [200] })), [202]);
  const [primero] = elegirSinComprobar({ registros, procesos: lista });
  assert.deepEqual(primero, { ...lista[0], origen: 'trabajo' });
  // Con su con-limite vivo no se informa nada.
  assert.deepEqual(elegirSinComprobar({ registros, procesos: [...lista, proceso(100, 1, 3000), proceso(102, 1, 1000)] }), []);
});

test('un navegador headless de un registro sin version no se cierra por ser navegador', () => {
  const navegador = (pid) => proceso(pid, 1, 5000, 'chrome.exe', 'chrome --headless');
  const opciones = { procesos: [navegador(300), navegador(301)], ahoraMs: 9000000, edadNavegadorMs: 600000 };
  const registros = [registroDe(100, [navegador(300)], SIN_VERSION)];
  assert.deepEqual(elegirHuerfanos({ registros, ...opciones }).map(({ pid }) => pid), [301]);
  assert.deepEqual(elegirHuerfanos(opciones).map(({ pid }) => pid), [300, 301]);
});

test('la hora con que se cierra es la del registro', () => {
  const [elegido] = elegirHuerfanos({
    registros: [registroDe(100, [proceso(200, 100, 5000)])],
    procesos: [proceso(200, 1, 6000)],
    windows: false,
  });
  assert.equal(elegido.inicioMs, 5000);
});

test('vivosDeRegistro: exacto con version en Windows; sin version admite 2 s', () => {
  const vivos = (version, windows, inicioMs) =>
    vivosDeRegistro(registroDe(100, [null, proceso(200, 100, 5000)], { version }), [proceso(200, 1, inicioMs)], windows).length;
  assert.deepEqual([5000, 5001].map((hora) => vivos(2, true, hora)), [1, 0]);
  assert.deepEqual([7000, 7001].map((hora) => vivos(2, false, hora)), [1, 0]);
  assert.deepEqual([7000, 7001].map((hora) => vivos(undefined, true, hora)), [1, 0]);
});

test('un con-limite vivo se reconoce con hasta 2 s de diferencia', () => {
  const registro = registroDe(100, []);
  for (const [inicioMs, vivo] of [[1000, true], [3000, true], [3001, false]]) {
    assert.equal(conLimiteVivo(registro, [proceso(5, 1, 1000), proceso(100, 1, inicioMs)]), vivo, `${inicioMs}`);
  }
  assert.equal(conLimiteVivo(registro, [proceso(101, 1, 1000)]), false);
});

test('un programa que termina sin leer su entrada no tumba a quien lo lanzo', { timeout: 60000 }, async () => {
  const entrada = 'x'.repeat(5_000_000);
  assert.equal(await ejecutar(process.execPath, ['-e', "console.log('listo')"], { entrada }), 'listo\n');
});

async function conEstado(accion) {
  const estado = await crearEstado();
  try {
    await accion(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

// Ningun sistema llega a estos PID: esos con-limite estan muertos.
const MUERTO = 2147483990;
const huerfanos = (estado, ...argumentos) => ejecutarArchivo(HUERFANOS, argumentos, { env: entorno(estado) });

test('huerfanos informa los de un registro sin version y no los cierra', { timeout: 180000 }, async () => {
  await conEstado(async (estado) => {
    const [viejo, nuevo] = await durmientes(2);
    await escribirRegistroFalso(estado, registroDe(MUERTO, [viejo], { ...SIN_VERSION, comando: 'trabajo-viejo' }));
    await escribirRegistroFalso(estado, registroDe(MUERTO + 1, [viejo.pid + 1].map((pid) => proceso(pid, 1, 1)), SIN_VERSION));
    await escribirRegistroFalso(estado, registroDe(MUERTO + 2, [nuevo], { comando: 'trabajo-nuevo' }));

    const listado = (await huerfanos(estado)).salida.trimEnd().split('\n');
    assert.equal(listado.length, 4);
    assert.match(listado[0], new RegExp(`^${nuevo.pid} \\S+ \\d+ min trabajo-nuevo `));
    assert.equal(listado[1], '1 procesos huerfanos');
    assert.equal(listado[2], 'De registros viejos, sin comprobar (pueden ser ajenos; --cerrar no los cierra):');
    assert.match(listado[3], new RegExp(`^${viejo.pid} \\S+ \\d+ min trabajo-viejo `));

    const resumen = (await huerfanos(estado, '--resumen')).salida.trimEnd().split('\n');
    assert.equal(resumen.length, 2);
    assert.match(resumen[0], /^Procesos huerfanos de corridas anteriores: 1 \(.*\)\. Cierralos con: node ".*huerfanos\.mjs" --cerrar$/);
    assert.equal(resumen[1], `Procesos de registros viejos, sin comprobar: 1 (${viejo.nombre}). Miralos con: node "${HUERFANOS}"`);

    const cierre = await huerfanos(estado, '--cerrar');
    assert.equal(cierre.salida, 'cerrados: 1\n');
    assert.equal(
      cierre.errores,
      `de un registro viejo, sin comprobar: no se cierran y su registro queda: ${viejo.pid} ${viejo.nombre}\n`,
    );
    assert.deepEqual(await vivosDe([viejo, nuevo]), [viejo.pid]);
    // El que ya no tenia vivos se borro.
    assert.deepEqual((await registrosDe(estado)).map(({ datos }) => datos.pid), [MUERTO]);

    // Solo con los viejos, el resumen no invita a cerrar nada.
    const soloViejos = (await huerfanos(estado, '--resumen')).salida;
    assert.match(soloViejos, /^Procesos de registros viejos, sin comprobar: 1 \(.*\)\. Miralos con: node "[^"]+"\n$/);
  });
});

test('huerfanos con un registro sin version avisa si falla el listado y conserva el registro', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    await escribirRegistroFalso(estado, registroDe(MUERTO, [proceso(MUERTO + 1, 1, 1)], SIN_VERSION));
    for (const [argumentos, salida] of [[[], '0 procesos huerfanos\n'], [['--resumen'], ''], [['--cerrar'], 'cerrados: 0\n']]) {
      const corrida = await ejecutarArchivo(HUERFANOS, argumentos, {
        env: entorno(estado, { PROCESOS_PRUEBA_LISTADO: 'falla,falla' }),
      });
      assert.equal(corrida.codigo, 0, corrida.errores);
      assert.equal(corrida.salida, salida);
      assert.match(corrida.errores, /^no se pudo obtener la lista de procesos: .+ termino con codigo 1: falla simulada\nsegunda linea\n$/);
    }
    assert.equal((await registrosDe(estado)).length, 1);
  });
});

test('huerfanos --cerrar no toca a un vivo con el mismo PID y 1 ms de diferencia', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const [antes, despues, igual] = await durmientes(3);
    await escribirRegistroFalso(
      estado,
      registroDe(MUERTO, [
        { ...antes, inicioMs: antes.inicioMs - 1 },
        { ...despues, inicioMs: despues.inicioMs + 1 },
        igual,
      ]),
    );
    const cierre = await huerfanos(estado, '--cerrar');
    assert.equal(cierre.salida, 'cerrados: 1\n');
    assert.equal(cierre.errores, '');
    assert.deepEqual(await vivosDe([antes, despues, igual]), [antes.pid, despues.pid]);
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

test('huerfanos --cerrar no trata como abandonado al con-limite vivo cuya hora difiere 2 s', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const [conLimite, suyo] = await durmientes(2);
    await escribirRegistroFalso(estado, registroDe(conLimite.pid, [suyo], { inicioMs: conLimite.inicioMs - 2000 }));
    const cierre = await huerfanos(estado, '--cerrar');
    assert.equal(cierre.salida, 'cerrados: 0\n');
    assert.equal(cierre.errores, '');
    assert.deepEqual(await vivosDe([conLimite, suyo]), [conLimite.pid, suyo.pid]);
    assert.equal((await registrosDe(estado)).length, 1);
  });
});
