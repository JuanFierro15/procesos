// crearPropios: de quien es cada proceso, y que con-limite cierra segun eso.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MARGEN_RELOJ_MS, crearPropios, iniciarObservador } from '../lib/procesos.mjs';
import {
  CON_LIMITE,
  HUERFANOS,
  RAIZ,
  borrarEstado,
  crearEstado,
  durmiente,
  ejecutarArchivo,
  entorno,
  escribirRegistroFalso,
  escribirScript,
  esperar,
  esperarCierre,
  estaVivo,
  leerPid,
  limpiarVigilados,
  matarArbol,
  registrosDe,
  vigilar,
  vigilarProceso,
} from './ayudas.mjs';

after(async () => {
  await limpiarVigilados();
});

function proceso(pid, ppid, inicioMs) {
  return { pid, ppid, nombre: 'node.exe', comando: `comando ${pid}`, inicioMs };
}

const SISTEMA = proceso(4, 0, 0);
const COMANDO = proceso(100, 4, 1000);
const PADRE = proceso(104, 100, 2000);
const HIJO = proceso(108, 104, 3000);
const NIETO = proceso(112, 108, 4000);
const LANZADO = { pid: 100, desdeMs: 1000, lanzadoMs: 1000, existeMs: 0, hastaMs: null };

// Muestra listas sucesivas a la regla. Cada una dice los PID que reconoce.
function regla({ windows = true, comando = { ...LANZADO } } = {}) {
  const { propios, agregarLista } = crearPropios({ windows });
  return {
    propios,
    comando,
    ver(...lista) {
      agregarLista(lista, comando, 1);
      return [...propios.keys()].sort((a, b) => a - b);
    },
  };
}

const SISTEMAS = [
  ['Windows', true],
  ['Linux y macOS', false],
];

test('un ajeno colgado de un PID reutilizado no se reconoce, ni sus hijos', () => {
  const { ver } = regla();
  const corto = proceso(200, 100, 2000);
  assert.deepEqual(ver(SISTEMA, COMANDO, corto), [100, 200]);
  assert.deepEqual(ver(SISTEMA, COMANDO), [100]);
  // Un intermedio de fuera que ninguna lista trae recibio el PID 200 y lanzo a 300.
  const ajenos = [proceso(300, 200, 9000), proceso(304, 300, 9500)];
  assert.deepEqual(ver(SISTEMA, COMANDO, ...ajenos), [100]);
  assert.deepEqual(ver(SISTEMA, COMANDO, ...ajenos, proceso(308, 304, 9900)), [100]);
});

test('tampoco si entre las dos listas no hubo otra, ni si el que reuso el PID se ve', () => {
  const corto = proceso(200, 100, 2000);
  const sinVerlo = regla();
  sinVerlo.ver(SISTEMA, COMANDO, corto);
  assert.deepEqual(sinVerlo.ver(SISTEMA, COMANDO, proceso(300, 200, 9000)), [100]);
  const viendolo = regla();
  viendolo.ver(SISTEMA, COMANDO, corto);
  assert.deepEqual(viendolo.ver(SISTEMA, COMANDO, proceso(200, 4, 8000), proceso(300, 200, 9000)), [100]);
});

test('un ajeno con el PID del comando que ya termino como padre no se reconoce', () => {
  const { ver, comando } = regla();
  ver(SISTEMA, COMANDO, PADRE);
  comando.hastaMs = 5000;
  const ajenos = [proceso(300, 100, 5000), proceso(304, 300, 5100), proceso(308, 100, 9000)];
  assert.deepEqual(ver(SISTEMA, PADRE, ...ajenos), [104]);
  // El que reuso el PID del comando tampoco.
  assert.deepEqual(ver(SISTEMA, PADRE, proceso(100, 4, 5000), ...ajenos), [104]);
});

test('el hijo del comando vale si nacio 20 ms despues del lanzamiento y antes del aviso de su fin', () => {
  for (const [inicioMs, esperado] of [[1000, []], [1020, []], [1021, [300]], [4999, [300]], [5000, []], [5001, []]]) {
    const { ver } = regla({ comando: { ...LANZADO, hastaMs: 5000 } });
    assert.deepEqual(ver(SISTEMA, proceso(300, 100, inicioMs)), esperado, `${inicioMs}`);
  }
  // Mientras no avise que termino, no hay hora limite.
  assert.deepEqual(regla().ver(SISTEMA, proceso(300, 100, 900000)), [300]);
});

test('el que nacio mientras se lanzaba el comando es hijo de quien tenia antes ese PID', () => {
  const comando = { ...LANZADO, lanzadoMs: 1030 };
  // Node puede ir atrasado: hasta 1050, Windows lo pudo haber creado antes de 1030.
  for (const inicioMs of [1029, 1030, 1031, 1050]) {
    const ajenos = [proceso(300, 100, inicioMs), proceso(304, 300, 1060)];
    assert.deepEqual(regla({ comando }).ver(SISTEMA, ...ajenos), [], `${inicioMs}`);
  }
  assert.deepEqual(regla({ comando }).ver(SISTEMA, proceso(300, 100, 1051)), [300]);
  // Con el comando en la misma lista deciden las dos horas de Windows.
  const hijos = [proceso(300, 100, 1029), proceso(304, 100, 1030), proceso(308, 100, 1031)];
  assert.deepEqual(regla({ comando }).ver(SISTEMA, proceso(100, 4, 1030), ...hijos), [100, 308]);
});

test('el comando es el que nacio durante su lanzamiento, tambien si la lista llega tras su fin', () => {
  for (const hastaMs of [null, 5000]) {
    for (const [inicioMs, esperado] of [[999, []], [1000, [100]], [1020, [100]], [1021, []], [4999, []], [5000, []]]) {
      const { ver } = regla({ comando: { ...LANZADO, hastaMs } });
      assert.deepEqual(ver(SISTEMA, proceso(100, 4, inicioMs)), esperado, `${hastaMs} ${inicioMs}`);
    }
  }
  // Uno que duro menos que el margen: despues de su fin, el PID es de otro.
  const corto = { ...LANZADO, hastaMs: 1010 };
  assert.deepEqual(regla({ comando: corto }).ver(SISTEMA, proceso(100, 4, 1009)), [100]);
  assert.deepEqual(regla({ comando: corto }).ver(SISTEMA, proceso(100, 4, 1010)), []);
});

test('el hijo nacido durante el lanzamiento se reconoce si la lista trae vivo al comando', () => {
  for (const hastaMs of [null, 5000]) {
    const { ver } = regla({ comando: { ...LANZADO, hastaMs } });
    assert.deepEqual(ver(SISTEMA, COMANDO, proceso(300, 100, 1001)), [100, 300], `${hastaMs}`);
  }
});

test('en Linux y macOS el hijo del comando vale hasta el aviso de su fin, sin mirar horas', () => {
  for (const inicioMs of [0, 1000, 900000]) {
    const { ver, comando } = regla({ windows: false });
    assert.deepEqual(ver(SISTEMA, proceso(300, 100, inicioMs)), [300], `${inicioMs}`);
    comando.hastaMs = 5000;
    assert.deepEqual(ver(SISTEMA, proceso(300, 100, inicioMs), proceso(304, 100, inicioMs)), [300], `${inicioMs}`);
  }
});

for (const [sistema, windows] of SISTEMAS) {
  test(`en ${sistema}, una cadena vista de una vez se reconoce entera en cualquier orden`, () => {
    const cadena = [COMANDO, PADRE, HIJO, NIETO, proceso(116, 108, 5000), proceso(120, 116, 6000)];
    for (const orden of [cadena, cadena.toReversed(), [3, 5, 0, 4, 1, 2].map((i) => cadena[i])]) {
      assert.deepEqual(regla({ windows }).ver(SISTEMA, ...orden), [100, 104, 108, 112, 116, 120]);
    }
  });

  test(`en ${sistema}, un padre que solo estuvo en una lista anterior no vale`, () => {
    const { ver } = regla({ windows });
    assert.deepEqual(ver(SISTEMA, COMANDO, PADRE), [100, 104]);
    assert.deepEqual(ver(SISTEMA, COMANDO, HIJO, NIETO), [100]);
  });

  test(`en ${sistema}, el ya reconocido sigue siendolo aunque muera su padre`, () => {
    const { ver, comando } = regla({ windows });
    ver(SISTEMA, COMANDO, PADRE, HIJO);
    comando.hastaMs = 5000;
    assert.deepEqual(ver(SISTEMA, HIJO), [108]);
    assert.deepEqual(ver(SISTEMA, HIJO, NIETO), [108, 112]);
  });

  test(`en ${sistema}, un PID que falta en una lista y vuelve ya no es nuestro`, () => {
    const { ver } = regla({ windows });
    ver(SISTEMA, COMANDO, PADRE, HIJO);
    assert.deepEqual(ver(SISTEMA, COMANDO), [100]);
    assert.deepEqual(ver(SISTEMA, COMANDO, HIJO), [100]);
  });

  test(`en ${sistema}, una lista vacia o fallida no cambia nada`, () => {
    const { propios, agregarLista } = crearPropios({ windows });
    agregarLista([SISTEMA, COMANDO, PADRE], LANZADO, 1);
    for (const falla of [[], null, undefined]) agregarLista(falla, LANZADO, 1);
    assert.deepEqual([...propios.keys()], [100, 104]);
  });

  test(`en ${sistema}, no cuenta una lista pedida antes de que existiera el comando`, () => {
    // El PID 100 era de otro, que ya murio, y 104 es su hijo.
    const comando = { ...LANZADO, existeMs: 50 };
    for (const [pedidaMs, esperado] of [[49.9, []], [50, []], [50.1, [100, 104]], [undefined, []]]) {
      const { propios, agregarLista } = crearPropios({ windows });
      agregarLista([SISTEMA, COMANDO, PADRE], comando, pedidaMs);
      assert.deepEqual([...propios.keys()], esperado, `${pedidaMs}`);
    }
  });

  test(`en ${sistema}, no se reconoce a nadie sin el comando`, () => {
    const { propios, agregarLista } = crearPropios({ windows });
    agregarLista([SISTEMA, COMANDO, PADRE]);
    agregarLista([SISTEMA, COMANDO, PADRE], null, 0);
    assert.equal(propios.size, 0);
  });
}

test('en Windows el padre tiene que haber empezado antes, en milisegundos', () => {
  for (const [inicioMs, esperado] of [[2001, [100, 104, 300]], [2000, [100, 104]], [1999, [100, 104]]]) {
    assert.deepEqual(regla().ver(SISTEMA, COMANDO, PADRE, proceso(300, 104, inicioMs)), esperado, `${inicioMs}`);
  }
});

test('en Linux y macOS basta con que el padre este en la misma lista', () => {
  for (const inicioMs of [2000, 1000, 3000]) {
    const { ver } = regla({ windows: false });
    assert.deepEqual(ver(SISTEMA, COMANDO, PADRE, proceso(300, 104, inicioMs)), [100, 104, 300], `${inicioMs}`);
  }
});

test('el mismo PID con otro inicio es otro proceso: exacto en Windows, 2 s en los demas', () => {
  for (const [windows, cambio, sigue] of [
    [true, 1, false],
    [true, -1, false],
    [true, 0, true],
    [false, 2000, true],
    [false, -2000, true],
    [false, 2001, false],
  ]) {
    const { ver, propios } = regla({ windows });
    ver(SISTEMA, COMANDO, PADRE, HIJO);
    const movido = { ...HIJO, ppid: 1, inicioMs: HIJO.inicioMs + cambio };
    assert.deepEqual(ver(SISTEMA, COMANDO, movido), sigue ? [100, 108] : [100], `${windows} ${cambio}`);
    // Se guarda como lo trae la ultima lista.
    if (sigue) assert.deepEqual(propios.get(108), movido);
  }
});

test('dos con los padres cruzados o uno que es su propio padre no dejan un bucle', () => {
  const raros = [proceso(700, 704, 2000), proceso(704, 700, 2000), proceso(708, 708, 2000)];
  for (const [, windows] of SISTEMAS) assert.deepEqual(regla({ windows }).ver(SISTEMA, COMANDO, ...raros), [100]);
});

test('tras 10.000 listas con procesos cortos guarda solo los vivos de la ultima', () => {
  const { ver, propios } = regla();
  let maximo = 0;
  for (let n = 1; n <= 10000; n++) {
    const cortos = [0, 1, 2].map((i) => proceso(1000 + ((n * 3 + i) % 5000), 104, 10000 + n * 10 + i));
    ver(SISTEMA, COMANDO, PADRE, ...cortos);
    maximo = Math.max(maximo, propios.size);
  }
  assert.equal(maximo, 5);
  assert.deepEqual(ver(SISTEMA, COMANDO, PADRE), [100, 104]);
});

// Azar con semilla (mulberry32).
function crearAzar(semilla) {
  let estado = semilla >>> 0;
  return () => {
    estado = (estado + 0x6d2b79f5) >>> 0;
    let t = estado;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Un equipo al azar del que se sabe la verdad: cada proceso guarda si es de la
// corrida. Los PID salen de un conjunto chico, y entre dos listas nacen y mueren
// procesos que ninguna trae. En Windows un PID se puede reusar en el mismo ms en que
// se libera, menos para nacer dos veces en el mismo: serian indistinguibles. En Linux
// y macOS, donde las horas van por segundos, pasan 3 s.
//
// El reloj a veces no avanza entre dos hechos, y el de Node va hasta 19 ms atrasado.
//
// Las listas tardan hasta 8 s en llegar, asi que llegan en desorden y algunas se
// pidieron antes de que existiera el comando, que nace con un PID ya usado.
function correrEquipo(semilla, windows) {
  const azar = crearAzar(semilla);
  const entero = (n) => Math.floor(azar() * n);
  const uno = (lista) => lista[entero(lista.length)];
  const vivos = new Map();
  const libreDesde = new Map();
  const nacidos = new Set();
  const atraso = entero(20);
  const fueNuestro = new Set();
  let ahora = 100000;
  const nacer = (padre, nuestro) => {
    const libres = [];
    for (let pid = 200; pid < 214; pid++) {
      if (vivos.has(pid) || (libreDesde.get(pid) ?? 0) > ahora || nacidos.has(`${pid} ${ahora}`)) continue;
      libres.push(pid);
    }
    if (libres.length === 0) return null;
    const pid = uno(libres);
    const inicioMs = windows ? ahora : Math.floor(ahora / 1000) * 1000;
    const nacido = { proceso: proceso(pid, padre ? padre.proceso.pid : 1, inicioMs), nuestro };
    vivos.set(pid, nacido);
    nacidos.add(`${pid} ${ahora}`);
    if (nuestro) fueNuestro.add(pid);
    return nacido;
  };
  const morir = (muerto) => {
    const { pid } = muerto.proceso;
    vivos.delete(pid);
    libreDesde.set(pid, ahora + (windows ? 0 : 3000));
    if (windows) return;
    for (const otro of vivos.values()) if (otro.proceso.ppid === pid) otro.proceso = { ...otro.proceso, ppid: 1 };
  };

  let lanzado = null;
  let comando = null;
  let desdeMs = 0;
  let enCamino = [];
  const { propios, agregarLista } = crearPropios({ windows });
  const cuenta = { ajenos: 0, reconocidos: 0, trampas: 0, viejas: 0 };
  for (let paso = 0; paso < 460; paso++) {
    // Mientras se lanza el comando siguen naciendo y muriendo otros.
    if (paso === 55) desdeMs = ahora - atraso;
    if (paso >= 60 && comando === null) {
      lanzado = nacer(null, true);
      if (lanzado) comando = { pid: lanzado.proceso.pid, desdeMs, lanzadoMs: ahora - atraso, existeMs: ahora, hastaMs: null };
    }
    if (azar() < 0.7) ahora += 1 + entero(azar() < 0.05 ? 4000 : 40);
    const suerte = azar();
    if (suerte < 0.45) {
      const padre = vivos.size > 0 && azar() < 0.9 ? uno([...vivos.values()]) : null;
      nacer(padre, padre !== null && padre.nuestro);
    } else if (suerte < 0.8 && vivos.size > 0) {
      const muerto = uno([...vivos.values()]);
      if (muerto !== lanzado || azar() < 0.1) morir(muerto);
      // Hasta que Node avisa, nadie recibe el PID del comando.
      if (muerto === lanzado && !vivos.has(comando.pid)) libreDesde.set(comando.pid, Infinity);
    }
    if (comando && comando.hastaMs === null && !vivos.has(comando.pid) && azar() < 0.3) {
      comando.hastaMs = ahora - atraso;
      libreDesde.set(comando.pid, ahora + (windows ? 0 : 3000));
    }
    if (azar() < 0.4) {
      // Algunas listas fallan y otras vienen sin un proceso.
      const falta = azar() < 0.05 ? entero(vivos.size) : -1;
      const lista = azar() < 0.05 ? [] : [...vivos.values()].filter((_, i) => i !== falta).map((vivo) => ({ ...vivo }));
      enCamino.push({ lista, pedidaMs: ahora, llegaMs: ahora + (azar() < 0.7 ? 0 : entero(8000)) });
    }
    const llegan = enCamino.filter(({ llegaMs }) => llegaMs <= ahora).sort((a, b) => a.llegaMs - b.llegaMs);
    enCamino = enCamino.filter(({ llegaMs }) => llegaMs > ahora);
    for (const { lista, pedidaMs } of llegan) {
      agregarLista(lista.map((vivo) => vivo.proceso), comando, pedidaMs);
      if (lista.length === 0) continue;
      const vieja = comando !== null && pedidaMs <= comando.existeMs;
      // Las que traen vivo a otro con el PID del comando.
      if (vieja && lista.some((vivo) => vivo.proceso.pid === comando.pid)) cuenta.viejas++;
      for (const { proceso: visto, nuestro } of lista) {
        if (propios.get(visto.pid) === visto) cuenta[nuestro ? 'reconocidos' : 'ajenos']++;
        // Un ajeno cuyo ppid fue de uno de la corrida.
        else if (!nuestro && fueNuestro.has(visto.ppid)) cuenta.trampas++;
      }
      for (const [pid, propio] of propios) {
        assert.ok(vieja || lista.some((vivo) => vivo.proceso === propio), `semilla ${semilla}: ${pid} no esta en la lista`);
      }
    }
  }
  return cuenta;
}

for (const [sistema, windows] of SISTEMAS) {
  test(`al azar, en ${sistema} no se reconoce ningun ajeno`, () => {
    const total = { ajenos: 0, reconocidos: 0, trampas: 0, viejas: 0 };
    for (let semilla = 1; semilla <= 400; semilla++) {
      const cuenta = correrEquipo(semilla, windows);
      assert.equal(cuenta.ajenos, 0, `semilla ${semilla}`);
      for (const clave of Object.keys(total)) total[clave] += cuenta[clave];
    }
    // Las corridas pasan por los casos que importan.
    assert.ok(total.reconocidos > 10000, JSON.stringify(total));
    assert.ok(total.trampas > 3000, JSON.stringify(total));
    assert.ok(total.viejas > 100, JSON.stringify(total));
  });
}

// El observador de Windows con un programa simulado y el reloj en manos de la prueba.
function observadorSimulado(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const falso = new EventEmitter();
  let pedidos = 0;
  falso.stdin = Object.assign(new EventEmitter(), { write: () => { pedidos += 1; } });
  falso.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  falso.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  falso.kill = () => {};
  t.mock.method(childProcess, 'spawn', () => falso);
  syncBuiltinESMExports();
  const { detener } = iniciarObservador({ intervaloMs: 50, onLista: () => {} });
  t.after(() => {
    detener();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { falso, pedidos: () => pedidos };
}

const SOLO_WINDOWS = { skip: process.platform !== 'win32' && 'solo Windows', timeout: 60000 };

test('una linea de mas del observador no duplica los pedidos', SOLO_WINDOWS, (t) => {
  const { falso, pedidos } = observadorSimulado(t);
  for (const esperados of [2, 3, 4]) {
    falso.stdout.emit('data', '[]\n\n');
    t.mock.timers.tick(50);
    assert.equal(pedidos(), esperados);
  }
});

test('si el observador se cae, no se le vuelve a pedir', SOLO_WINDOWS, (t) => {
  const { falso, pedidos } = observadorSimulado(t);
  falso.stdout.emit('data', '[]\n');
  falso.emit('close');
  t.mock.timers.tick(50);
  assert.equal(pedidos(), 1);
});

const DUERME = 'setInterval(() => {}, 1000);\n';

// Cada PID que se imprime queda tambien en un archivo <pid>.pid: cuando la prueba los
// mira, su padre puede haber muerto.
const ANOTAR = "const anotar = (pid) => writeFileSync(new URL(pid + '.pid', import.meta.url), String(pid));";

// Lanza un nieto desacoplado, imprime su PID y el propio, y termina.
const INTERMEDIARIO = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
${ANOTAR}
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
nieto.unref();
anotar(nieto.pid);
anotar(process.pid);
process.stdout.write('nieto ' + nieto.pid + ' ' + process.pid + '\\n');
setTimeout(() => process.exit(0), 4000);
`;

// Lanza al intermediario y un proceso corto cada 5 s.
const COMANDO_REAL = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
${ANOTAR}
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'inherit', windowsHide: true });
const corto = () => {
  const hijo = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'ignore', windowsHide: true });
  anotar(hijo.pid);
  process.stdout.write('corto ' + hijo.pid + '\\n');
};
corto();
setInterval(corto, 5000);
`;

async function corridaReal({ conJob }) {
  const estado = await crearEstado();
  const ajeno = durmiente();
  let corrida = null;
  try {
    const nieto = await escribirScript(estado, 'nieto.mjs', DUERME);
    const intermediario = await escribirScript(estado, 'intermediario.mjs', INTERMEDIARIO);
    const comando = await escribirScript(estado, 'comando.mjs', COMANDO_REAL);
    // Lo que sigue tarda unos segundos: 2,5 min dejan margen con carga.
    corrida = spawn(
      process.execPath,
      [CON_LIMITE, '--minutos', '2.5', '--', process.execPath, comando, intermediario, nieto],
      {
        cwd: RAIZ,
        env: entorno(estado, { PROCESOS_POLL_MS: '50', ...(conJob ? {} : { PROCESOS_SIN_JOB: '1' }) }),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const cerrado = new Promise((resolver) => corrida.on('close', resolver));
    let salida = '';
    let errores = '';
    corrida.stdout.on('data', (trozo) => {
      salida += trozo;
    });
    corrida.stderr.on('data', (trozo) => {
      errores += trozo;
    });

    const leer = async () => {
      const [registro] = await registrosDe(estado);
      return registro && registro.datos ? registro.datos : null;
    };
    const entradaDe = async (pid) => {
      const datos = await leer();
      return datos ? datos.descendientes.find((uno) => uno.pid === pid) : undefined;
    };
    const nombra = async ({ pid, inicioMs }) => {
      const datos = await leer();
      return datos ? datos.descendientes.some((uno) => uno.pid === pid && uno.inicioMs === inicioMs) : null;
    };
    await esperar(() => /^nieto \d+ \d+$/m.test(salida) && /^corto \d+$/m.test(salida), {
      limiteMs: 60000,
      descripcion: 'los PID del comando',
    });
    const [, pidNieto, pidIntermediario] = /^nieto (\d+) (\d+)$/m.exec(salida).map(Number);
    const pidCorto = Number(/^corto (\d+)$/m.exec(salida)[1]);
    const deArchivo = [];
    for (const pid of [pidNieto, pidIntermediario, pidCorto]) {
      deArchivo.push(vigilar(await leerPid(path.join(estado, `${pid}.pid`))));
    }
    const [nietoAnotado, intermediarioReal] = deArchivo;
    const nietoReal = await vigilarProceso(nietoAnotado);
    assert.ok(nietoReal, 'el nieto no esta vivo');
    // Los PID de los que mueren se pueden reusar: se miran con su hora de inicio.
    const vistos = [];
    for (const pid of [pidNieto, pidIntermediario, pidCorto]) {
      let entrada = null;
      await esperar(async () => Boolean((entrada = await entradaDe(pid))), {
        limiteMs: 60000,
        descripcion: `${pid} en el registro`,
      });
      vistos.push(entrada);
    }
    const [nietoVisto, intermediarioVisto, cortoVisto] = vistos;

    for (const muerto of [cortoVisto, intermediarioVisto]) {
      await esperar(async () => (await nombra(muerto)) === false, {
        limiteMs: 140000,
        intervaloMs: 250,
        descripcion: `que el registro olvide a ${muerto.pid}`,
      });
    }
    const datos = await leer();
    assert.equal(await estaVivo(intermediarioReal), false);
    assert.ok(
      datos.descendientes.some((uno) => uno.pid === pidNieto && uno.inicioMs === nietoVisto.inicioMs),
      'el registro conserva al nieto',
    );
    for (const uno of datos.descendientes) {
      assert.deepEqual(Object.keys(uno), ['pid', 'ppid', 'nombre', 'comando', 'inicioMs']);
    }

    // Con ese registro, y como si con-limite hubiera muerto, huerfanos ve al nieto.
    const copia = await crearEstado();
    try {
      await escribirRegistroFalso(copia, { ...datos, pid: 2 ** 22 + 1, inicioMs: 1000 });
      const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(copia) });
      assert.equal(listado.codigo, 0, listado.errores);
      assert.match(listado.salida, new RegExp(`^${pidNieto} `, 'm'));
    } finally {
      await borrarEstado(copia);
    }

    const codigo = await esperarCierre(cerrado, { limiteMs: 200000, descripcion: 'que venza el tiempo' });
    assert.equal(codigo, 124, errores);
    await esperar(async () => !(await estaVivo(nietoReal)), { descripcion: 'que se cierre el nieto' });
    assert.equal(await estaVivo(ajeno), true, 'el ajeno sigue vivo');
    assert.equal((await registrosDe(estado)).length, 0);
  } finally {
    if (corrida && corrida.exitCode === null) await matarArbol(corrida);
    ajeno.kill();
    await borrarEstado(estado);
  }
}

// Lanza un nieto desacoplado, anota su PID y muere en el acto.
const COMANDO_RAPIDO = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
writeFileSync(process.argv[3], String(nieto.pid));
process.kill(process.pid, 'SIGKILL');
`;

// Atrasa Date.now() 15 ms, que con el atraso propio de Node no pasa del margen. Anota
// cuanto paso desde el aviso de fin del comando hasta que se pidio la hora.
const RELOJ_ATRASADO = `
import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const ahora = Date.now;
let finMs = null;
Date.now = () => {
  if (finMs !== null) writeFileSync(ESPERA, String(performance.now() - finMs));
  finMs = null;
  return ahora() - 15;
};
const original = childProcess.spawn;
childProcess.spawn = (programa, ...resto) => {
  const hijo = original(programa, ...resto);
  if (programa === process.execPath) hijo.once('exit', () => { finMs = performance.now(); });
  return hijo;
};
syncBuiltinESMExports();
`;

// El nieto se reconoce por haber nacido mientras Node tenia abierto al comando. Sin
// observador, la unica lista es la final. Se atrasa el reloj para que el resultado
// no dependa de cuanto lo este en ese momento.
test('sin job, se cierra el nieto de un comando que ninguna lista alcanzo a ver', { skip: process.platform !== 'win32' && 'sin job no se puede: esta en Limites conocidos', timeout: 180000 }, async () => {
  const estado = await crearEstado();
  try {
    const nieto = await escribirScript(estado, 'nieto.mjs', DUERME);
    const comando = await escribirScript(estado, 'rapido.mjs', COMANDO_RAPIDO);
    const espera = path.join(estado, 'espera.txt');
    const reloj = await escribirScript(estado, 'reloj.mjs', RELOJ_ATRASADO.replace('ESPERA', JSON.stringify(espera)));
    const anotado = path.join(estado, 'nieto.pid');
    for (let vez = 1; vez <= 5; vez++) {
      // Sin borrarlo se podria leer el PID de la vez anterior.
      await fsp.rm(anotado, { force: true });
      const resultado = await ejecutarArchivo('--import', [pathToFileURL(reloj).href, CON_LIMITE, '--', process.execPath, comando, nieto, anotado], {
        env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1', PROCESOS_SIN_JOB: '1' }),
      });
      assert.equal(resultado.codigo, 1, resultado.errores);
      const esperaMs = Number(await fsp.readFile(espera, 'utf8'));
      assert.ok(esperaMs >= MARGEN_RELOJ_MS, `vez ${vez}: la hora de fin se tomo a los ${esperaMs} ms`);
      const procesoNieto = await leerPid(anotado);
      vigilar(procesoNieto);
      assert.equal(await estaVivo(procesoNieto), false, `vez ${vez}: el nieto ${procesoNieto.pid} sigue vivo`);
    }
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
});

// Las dos corridas van a la vez para no esperar dos veces el limite de tiempo.
test('de punta a punta: el registro olvida a los cortos y al vencer el tiempo se cierra el nieto', { timeout: 420000 }, async () => {
  const variantes = process.platform === 'win32' ? [false, true] : [false];
  try {
    const resultados = await Promise.allSettled(variantes.map((conJob) => corridaReal({ conJob })));
    resultados.forEach((resultado, i) => {
      if (resultado.status === 'rejected') {
        resultado.reason.message = `${variantes[i] ? 'con' : 'sin'} job: ${resultado.reason.message}`;
        throw resultado.reason;
      }
    });
  } finally {
    await limpiarVigilados();
  }
});
