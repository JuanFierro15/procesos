// El observador olvida lo que ya no hace falta, sin cambiar que se cierra.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LISTAS_PARA_OLVIDAR,
  armarArbol,
  crearObservados,
  elegirHuerfanos,
  mismoInicio,
} from '../lib/procesos.mjs';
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
  limpiarVigilados,
  matarArbol,
  registrosDe,
  vigilarProceso,
} from './ayudas.mjs';

after(async () => {
  await limpiarVigilados();
});

const claveDe = (proceso) => `${proceso.pid}|${proceso.inicioMs}`;

function proceso(pid, ppid, inicioMs) {
  return { pid, ppid, nombre: 'node.exe', comando: `comando ${pid}`, inicioMs };
}

function repetir(observados, veces, lista, fijos) {
  for (let i = 0; i < veces; i++) observados.agregarLista(lista, fijos);
}

const guardado = (observados, buscado) => observados.procesos.has(claveDe(buscado));

// PID de los descendientes de la raiz que estan en la lista.
function reconocidos(raiz, procesos, lista) {
  const vivos = new Set(lista.map(claveDe));
  return armarArbol({ raiz, procesos: [...procesos.values()] })
    .filter((uno) => vivos.has(claveDe(uno)))
    .map((uno) => uno.pid);
}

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

const SISTEMA = proceso(4, 0, 0);
const COMANDO = proceso(100, 4, 1000);
const PADRE = proceso(104, 100, 2000);
const HIJO = proceso(108, 104, 3000);
const NIETO = proceso(112, 108, 4000);
const FIJOS = [COMANDO];

test('se olvida a los 120 listados sin verlo, no a los 119', () => {
  const corto = proceso(200, 100, 5000);
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, corto], FIJOS);
  repetir(observados, LISTAS_PARA_OLVIDAR - 1, [SISTEMA, COMANDO], FIJOS);
  assert.equal(guardado(observados, corto), true);
  observados.agregarLista([SISTEMA, COMANDO], FIJOS);
  assert.equal(guardado(observados, corto), false);
  assert.equal(LISTAS_PARA_OLVIDAR, 120);
});

test('una lista vacia no cuenta', () => {
  const corto = proceso(200, 100, 5000);
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, corto], FIJOS);
  repetir(observados, 119, [SISTEMA, COMANDO], FIJOS);
  repetir(observados, 500, [], FIJOS);
  assert.equal(guardado(observados, corto), true);
});

for (const [faltas, sigue] of [[100, true], [119, true], [120, false], [121, false]]) {
  test(`un nieto de padre muerto que falta en ${faltas} listas ${sigue ? 'conserva' : 'pierde'} su cadena`, () => {
    const observados = crearObservados();
    observados.agregarLista([SISTEMA, COMANDO, PADRE, HIJO, NIETO], FIJOS);
    const conNieto = [SISTEMA, COMANDO, NIETO];
    repetir(observados, 300, conNieto, FIJOS);
    repetir(observados, faltas, [SISTEMA, COMANDO], FIJOS);
    observados.agregarLista(conNieto, FIJOS);
    assert.deepEqual(reconocidos(COMANDO, observados.procesos, conNieto), sigue ? [112] : []);
    // Al volver, la cuenta empieza de cero.
    repetir(observados, 119, [SISTEMA, COMANDO], FIJOS);
    assert.equal(guardado(observados, NIETO), true);
    assert.equal(guardado(observados, PADRE), sigue);
  });
}

test('la cadena muerta se conserva mientras haya un descendiente vivo y despues se va entera', () => {
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, PADRE, HIJO, NIETO], FIJOS);
  const conNieto = [SISTEMA, COMANDO, NIETO];
  repetir(observados, 1500, conNieto, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, conNieto), [112]);
  assert.equal(observados.procesos.size, 5);
  repetir(observados, 120, [SISTEMA, COMANDO], FIJOS);
  assert.deepEqual([...observados.procesos.keys()], [SISTEMA, COMANDO].map(claveDe));
});

test('nunca se olvidan la raiz ni la entrada provisional', () => {
  const provisional = proceso(100, 50, 1000);
  const real = proceso(100, 50, 9000);
  const observados = crearObservados();
  observados.procesos.set(claveDe(provisional), provisional);
  // Antes del lanzamiento con-limite pasa los fijos en null.
  crearObservados().agregarLista([SISTEMA], [null, null]);
  // El comando todavia no aparece en ninguna lista.
  repetir(observados, 300, [SISTEMA], [{ pid: 100, inicioMs: 1000 }, provisional]);
  assert.equal(guardado(observados, provisional), true);
  // Aparece con otra hora y despues termina.
  const raiz = { pid: 100, inicioMs: 9000 };
  observados.agregarLista([SISTEMA, real], [raiz, provisional]);
  repetir(observados, 300, [SISTEMA], [raiz, provisional]);
  assert.equal(guardado(observados, real), true);
  assert.equal(guardado(observados, provisional), true);
  // Otro proceso con ese pid y otro inicio no es la raiz.
  const ajeno = proceso(100, 4, 50000);
  observados.agregarLista([SISTEMA, ajeno], [raiz, provisional]);
  repetir(observados, 120, [SISTEMA], [raiz, provisional]);
  assert.equal(guardado(observados, ajeno), false);
  assert.equal(guardado(observados, real), true);
});

test('un ajeno con el pid de un olvidado no se reconoce, ni sus hijos', () => {
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, PADRE], FIJOS);
  repetir(observados, 120, [SISTEMA, COMANDO], FIJOS);
  const ajeno = proceso(104, 4, 900000);
  const suHijo = proceso(300, 104, 901000);
  const lista = [SISTEMA, COMANDO, ajeno, suHijo];
  observados.agregarLista(lista, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, lista), []);
});

// Unica diferencia con no podar: un proceso que ninguna lista vio reuso el pid de
// uno ya olvidado. Sin podar, su hijo se colgaba del dueno anterior de ese pid.
test('el hijo de un oculto que reuso el pid de un olvidado queda sin padre', () => {
  for (const [faltas, esperado] of [[119, [300, 304]], [120, []]]) {
    const observados = crearObservados();
    observados.agregarLista([SISTEMA, COMANDO, PADRE], FIJOS);
    repetir(observados, faltas, [SISTEMA, COMANDO], FIJOS);
    const lista = [SISTEMA, COMANDO, proceso(300, 104, 901000), proceso(304, 300, 902000)];
    observados.agregarLista(lista, FIJOS);
    // Con 119 faltas el dueno anterior sigue guardado: igual que sin podar.
    const sinPodar = new Map([PADRE, ...lista].map((uno) => [claveDe(uno), uno]));
    assert.deepEqual(reconocidos(COMANDO, sinPodar, lista), [300, 304]);
    assert.deepEqual(reconocidos(COMANDO, observados.procesos, lista), esperado, `${faltas} listas`);
  }
});

test('un ajeno con el pid de un antepasado muerto que se conserva no se reconoce, ni sus hijos', () => {
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, PADRE, HIJO, NIETO], FIJOS);
  repetir(observados, 200, [SISTEMA, COMANDO, NIETO], FIJOS);
  const ajeno = proceso(108, 4, 900000);
  const suHijo = proceso(300, 108, 901000);
  const conAjeno = [SISTEMA, COMANDO, NIETO, ajeno, suHijo];
  observados.agregarLista(conAjeno, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, conAjeno), [112]);

  // Se olvidan los dos ajenos; el antepasado con el mismo pid se queda.
  repetir(observados, 120, [SISTEMA, COMANDO, NIETO], FIJOS);
  assert.equal(guardado(observados, ajeno), false);
  assert.equal(guardado(observados, HIJO), true);

  // Un hijo tardio del ajeno no se cuelga del antepasado, ni con su mismo inicio.
  const tardio = proceso(304, 108, 902000);
  const conTardio = [SISTEMA, COMANDO, NIETO, tardio, proceso(306, 108, ajeno.inicioMs)];
  observados.agregarLista(conTardio, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, conTardio), [112]);

  // Tampoco despues de olvidar a otro ajeno mas nuevo con ese pid.
  const otroAjeno = proceso(108, 4, 2000000);
  observados.agregarLista([SISTEMA, COMANDO, NIETO, otroAjeno], FIJOS);
  repetir(observados, 120, [SISTEMA, COMANDO, NIETO], FIJOS);
  const masTardio = proceso(308, 108, 903000);
  const conMasTardio = [SISTEMA, COMANDO, NIETO, masTardio];
  observados.agregarLista(conMasTardio, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, conMasTardio), [112]);

  // La marca del pid reusado no sale en el registro.
  assert.deepEqual(JSON.parse(JSON.stringify(observados.procesos.get(claveDe(HIJO)))), HIJO);
});

test('un ajeno que repite el pid y el ppid de un antepasado conservado tambien es un relevo', () => {
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, PADRE, HIJO, NIETO], FIJOS);
  const ajenos = [proceso(104, 4, 800000), proceso(108, 104, 900000)];
  observados.agregarLista([SISTEMA, COMANDO, NIETO, ...ajenos], FIJOS);
  repetir(observados, 120, [SISTEMA, COMANDO, NIETO], FIJOS);
  const lista = [SISTEMA, COMANDO, NIETO, proceso(304, 108, 901000)];
  observados.agregarLista(lista, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, lista), [112]);
});

test('un vivo cuyo inicio vario 1 s en una lista sigue siendo padre de sus hijos nuevos', () => {
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, PADRE], FIJOS);
  observados.agregarLista([SISTEMA, COMANDO, { ...PADRE, inicioMs: 3000 }], FIJOS);
  repetir(observados, 120, [SISTEMA, COMANDO, PADRE], FIJOS);
  const nuevo = proceso(300, 104, 900000);
  const lista = [SISTEMA, COMANDO, PADRE, nuevo];
  observados.agregarLista(lista, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, lista), [104, 300]);
});

// HIJO (inicio 3000) conserva a PADRE (2000); la otra entrada del pid 104 se olvida.
for (const [caso, ppid, esperado] of [
  ['el mismo proceso visto con otra hora no es un relevo', 100, [108, 304]],
  ['un ajeno que toma el pid en menos de 2 s si es un relevo', 4, [108]],
]) {
  test(caso, () => {
    const observados = crearObservados();
    const otro = proceso(104, ppid, 3500);
    const tardio = proceso(304, 104, 3600);
    const lista = [SISTEMA, COMANDO, HIJO, tardio];
    observados.agregarLista([SISTEMA, COMANDO, PADRE, HIJO, otro], FIJOS);
    const sinPodar = new Map([...observados.procesos, [claveDe(tardio), tardio]]);
    repetir(observados, 120, [SISTEMA, COMANDO, HIJO], FIJOS);
    assert.equal(guardado(observados, PADRE), true);
    assert.equal(guardado(observados, otro), false);
    observados.agregarLista(lista, FIJOS);
    assert.deepEqual(reconocidos(COMANDO, sinPodar, lista), esperado);
    assert.deepEqual(reconocidos(COMANDO, observados.procesos, lista), esperado);
  });
}

// En Linux y macOS el huerfano pasa a ppid 1 y ps puede variar su hora: la
// entrada vieja es la unica que lo une al comando. Con la misma hora (0) manda la
// primera, que tiene el ppid original.
for (const cambio of [0, 1000, -1000, 2000, -2000]) {
  test(`un huerfano vivo cuyo inicio cambia ${cambio} ms se sigue cerrando`, () => {
    const movido = { ...HIJO, ppid: 1, inicioMs: HIJO.inicioMs + cambio };
    const lista = [SISTEMA, COMANDO, movido];
    const observados = crearObservados();
    observados.agregarLista([SISTEMA, COMANDO, PADRE, HIJO], FIJOS);
    repetir(observados, 300, lista, FIJOS);
    // Lo que con-limite cierra: el arbol mas la ultima lista, vivo por mismoInicio.
    const descendientes = armarArbol({ raiz: COMANDO, procesos: [...observados.procesos.values()] });
    assert.ok(descendientes.some((uno) => uno.pid === 108 && mismoInicio(uno.inicioMs, movido.inicioMs)));
    const huerfanos = elegirHuerfanos({
      registros: [{ pid: 9, inicioMs: 1, descendientes }],
      procesos: lista,
    });
    assert.ok(huerfanos.some((uno) => uno.pid === 108));
    // Al morir se va con su cadena.
    repetir(observados, 120, [SISTEMA, COMANDO], FIJOS);
    assert.equal(observados.procesos.size, 2);
  });
}

test('dos procesos con el mismo inicio y los padres cruzados no dejan la poda en un bucle', () => {
  const cruzados = [proceso(700, 704, 2000), proceso(704, 700, 2000)];
  const observados = crearObservados();
  observados.agregarLista([SISTEMA, COMANDO, ...cruzados], FIJOS);
  assert.equal(observados.procesos.size, 4);
  repetir(observados, 120, [SISTEMA, COMANDO], FIJOS);
  assert.equal(observados.procesos.size, 2);
});

test('un proceso no es su propio padre aunque su pid y su ppid sean iguales', () => {
  const observados = crearObservados();
  const propio = proceso(104, 104, 900000);
  const lista = [SISTEMA, COMANDO, propio];
  observados.agregarLista([SISTEMA, COMANDO, PADRE], FIJOS);
  observados.agregarLista(lista, FIJOS);
  assert.deepEqual(reconocidos(COMANDO, observados.procesos, lista), [104]);
});

// Un equipo al azar: el padre siempre vive cuando nace el hijo, los PID salen de
// un grupo chico y algunos procesos no se ven, por una lista incompleta (hasta
// 55 seguidas) o porque nacen y mueren entre dos listas. Con `ocultosReusan`,
// esos ultimos tambien reusan PID.
function* equipoAlAzar(azar, { listas, ocultosReusan }) {
  const entero = (n) => Math.floor(azar() * n);
  let vivos = [
    { proceso: SISTEMA, muere: Infinity, ocultoHasta: 0 },
    { proceso: COMANDO, muere: Infinity, ocultoHasta: 0 },
  ];
  let pidNuevo = 100000;
  let reloj = 10000;
  const pidLibre = () => {
    for (;;) {
      const pid = 200 + entero(50) * 4;
      if (!vivos.some((uno) => uno.proceso.pid === pid)) return pid;
    }
  };
  for (let n = 0; n < listas; n++) {
    vivos = vivos.filter((uno) => uno.muere > n);
    // Un PID no se reusa dentro de los 2 s que tolera mismoInicio.
    reloj += 2001;
    for (let i = entero(3); i > 0 && vivos.length < 30; i--) {
      let padre = vivos[entero(vivos.length)].proceso;
      reloj += 1 + entero(1500);
      if (azar() < 0.2) {
        // Un intermediario que ninguna lista alcanza a ver.
        padre = proceso(ocultosReusan ? pidLibre() : pidNuevo++, padre.pid, reloj);
        reloj += 1 + entero(100);
      }
      const dura = azar() < 0.6 ? 1 + entero(5) : 50 + entero(400);
      vivos.push({
        proceso: proceso(pidLibre(), padre.pid, reloj),
        muere: n + dura,
        ocultoHasta: 0,
      });
    }
    for (const uno of vivos) if (azar() < 0.01) uno.ocultoHasta = n + entero(56);
    yield azar() < 0.05 ? [] : vivos.filter((uno) => uno.ocultoHasta <= n).map((uno) => uno.proceso);
  }
}

// Los archivos de prueba corren a la vez y otros miden tiempos: las pruebas de puro
// calculo ceden el procesador. Solo en Windows: en POSIX no se puede volver a subir.
function cediendoProcesador(prueba) {
  return (t) => {
    if (process.platform !== 'win32') return prueba(t);
    const antes = os.getPriority();
    os.setPriority(os.constants.priority.PRIORITY_LOW);
    try {
      return prueba(t);
    } finally {
      os.setPriority(antes);
    }
  };
}

test('podar no cambia que descendientes vivos se reconocen (al azar)', { timeout: 300000 }, cediendoProcesador(() => {
  let olvidados = 0;
  let conCadenaVieja = 0;
  let distintos = 0;
  for (let semilla = 1; semilla <= 40; semilla++) {
    const ocultosReusan = semilla % 2 === 0;
    const observados = crearObservados();
    const todos = new Map();
    const ultima = new Map();
    let n = 0;
    for (const lista of equipoAlAzar(crearAzar(semilla), { listas: 500, ocultosReusan })) {
      n++;
      const donde = `semilla ${semilla}, lista ${n}`;
      observados.agregarLista(lista, FIJOS);
      for (const uno of lista) {
        if (!todos.has(claveDe(uno))) todos.set(claveDe(uno), uno);
        ultima.set(claveDe(uno), n);
      }
      const esperado = reconocidos(COMANDO, todos, lista);
      const obtenido = reconocidos(COMANDO, observados.procesos, lista);
      if (ocultosReusan) {
        // Sin podar, el hijo de un proceso que nadie vio se cuelga del dueno
        // anterior de ese PID, aunque haya muerto hace mucho. Podado puede
        // quedar suelto, pero nunca se reconoce uno de mas.
        const sobran = obtenido.filter((pid) => !esperado.includes(pid));
        assert.deepEqual(sobran, [], donde);
        distintos += esperado.length - obtenido.length;
      } else {
        assert.deepEqual(obtenido, esperado, donde);
        // Un registro podado da los mismos huerfanos.
        if (n % 50 === 0) {
          const huerfanos = (procesos) =>
            elegirHuerfanos({
              registros: [
                { pid: 9, inicioMs: 1, descendientes: armarArbol({ raiz: COMANDO, procesos: [...procesos.values()] }) },
              ],
              procesos: lista,
            });
          assert.deepEqual(huerfanos(observados.procesos), huerfanos(todos), donde);
        }
      }
      for (const [clave] of observados.procesos) {
        if (n - ultima.get(clave) > 150) conCadenaVieja++;
      }
    }
    olvidados += todos.size - observados.procesos.size;
  }
  // Las secuencias de verdad pasan por los casos que importan.
  assert.ok(olvidados > 3000, `olvidados: ${olvidados}`);
  assert.ok(conCadenaVieja > 1000, `antepasados viejos: ${conCadenaVieja}`);
  assert.ok(distintos > 0, 'ningun oculto reuso el PID de un olvidado');
}));

// Corrida larga: unos 350 vivos (la mitad, de un padre que ya murio) y procesos
// que duran de una a tres listas, con PID que se reusan.
function* corridaLarga({ listas, cortosPorLista }) {
  const azar = crearAzar(7);
  let siguiente = 0;
  const usados = new Set();
  const nacer = (ppid, inicioMs) => {
    do siguiente = (siguiente + 4) % 65536;
    while (siguiente <= 100 || usados.has(siguiente));
    usados.add(siguiente);
    return proceso(siguiente, ppid, inicioMs);
  };
  const fijos = [SISTEMA, COMANDO];
  const muertos = [];
  for (let i = 0; i < 174; i++) {
    const padre = nacer(100, 2000 + i);
    muertos.push(padre);
    fijos.push(nacer(padre.pid, 3000 + i), nacer(4, 3000 + i));
  }
  for (const uno of muertos) usados.delete(uno.pid);
  yield [...fijos, ...muertos];
  let cortos = [];
  for (let n = 1; n < listas; n++) {
    for (const uno of cortos) if (uno.muere <= n) usados.delete(uno.proceso.pid);
    cortos = cortos.filter((uno) => uno.muere > n);
    // Con 9.5 nacen 9 o 10, alternando.
    const nacen = Math.floor(n * cortosPorLista) - Math.floor((n - 1) * cortosPorLista);
    for (let i = 0; i < nacen; i++) {
      const padre = fijos[Math.floor(azar() * fijos.length)];
      cortos.push({
        proceso: nacer(padre.pid, 10000 + n * 2000 + i),
        muere: n + 1 + Math.floor(azar() * 3),
      });
    }
    yield [...fijos, ...cortos.map((uno) => uno.proceso)];
  }
}

test('ni lo guardado ni el costo por lista crecen con la corrida', { timeout: 300000 }, cediendoProcesador((t) => {
  const LISTAS = 10000;
  const TRAMO = 200;
  const observados = crearObservados();
  const ultima = new Map();
  let eslabones = null;
  let n = 0;
  let maximo = 0;
  let nacidos = 0;
  // CPU en ms por lista, en bloques de 50: se compara el menor de cada tramo,
  // para que la carga del equipo no decida.
  const bloques = { principio: [], final: [] };
  let gastado = 0;
  for (const lista of corridaLarga({ listas: LISTAS, cortosPorLista: 9.5 })) {
    n++;
    // El principio se mide con la ventana de 120 listas ya llena.
    let tramo = null;
    if (n > TRAMO && n <= 2 * TRAMO) tramo = bloques.principio;
    else if (n > LISTAS - TRAMO) tramo = bloques.final;
    const antes = process.cpuUsage();
    observados.agregarLista(lista, FIJOS);
    if (tramo) {
      armarArbol({ raiz: COMANDO, procesos: [...observados.procesos.values()] });
      const { user, system } = process.cpuUsage(antes);
      gastado += user + system;
      if (n % 50 === 0) {
        tramo.push(gastado / 50 / 1000);
        gastado = 0;
      }
    }

    // Los 174 padres muertos salen solo en la primera lista.
    if (eslabones === null) eslabones = new Set(lista.slice(-174).map(claveDe));
    for (const uno of lista) {
      const clave = claveDe(uno);
      if (!ultima.has(clave)) nacidos++;
      ultima.set(clave, n);
    }
    maximo = Math.max(maximo, observados.procesos.size);
    if (n % 100 !== 0) continue;
    for (const clave of observados.procesos.keys()) {
      assert.ok(n - ultima.get(clave) < 120 || eslabones.has(clave), `sobra ${clave} en la lista ${n}`);
    }
    for (const clave of eslabones) assert.ok(observados.procesos.has(clave), `falta ${clave}`);
    // La prueba tampoco acumula: su memoria se mediria como costo.
    for (const [clave, vista] of ultima) if (n - vista >= 120) ultima.delete(clave);
  }
  assert.ok(nacidos > 94000, `procesos: ${nacidos}`);
  // 350 vivos, 174 eslabones y hasta 10 cortos por cada una de unas 122 listas.
  assert.ok(maximo <= 350 + 174 + 10 * 123, `maximo guardado: ${maximo}`);

  const principio = Math.min(...bloques.principio);
  const final = Math.min(...bloques.final);
  const medida = `CPU por lista: ${principio.toFixed(2)} ms al principio, ${final.toFixed(2)} ms al final`;
  t.diagnostic(`${medida}; maximo guardado: ${maximo}`);
  assert.ok(final <= principio * 3, medida);
  assert.ok(final <= 50, medida);
}));

const DUERME = 'setInterval(() => {}, 1000);\n';

// Lanza un nieto desacoplado, imprime su PID y el propio, y termina.
const INTERMEDIARIO = `
import { spawn } from 'node:child_process';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
nieto.unref();
process.stdout.write('nieto ' + nieto.pid + ' ' + process.pid + '\\n');
setTimeout(() => process.exit(0), 4000);
`;

// Lanza al intermediario y un proceso corto cada 5 s.
const COMANDO_REAL = `
import { spawn } from 'node:child_process';
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'inherit', windowsHide: true });
const corto = () => {
  const hijo = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'ignore', windowsHide: true });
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
    // Con 50 ms, 120 listas tardan unos 30 s: 2,5 min dejan margen con carga.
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
    const nombra = async (pid) => {
      const datos = await leer();
      return datos ? datos.descendientes.some((uno) => uno.pid === pid) : null;
    };
    await esperar(() => /^nieto \d+ \d+$/m.test(salida) && /^corto \d+$/m.test(salida), {
      limiteMs: 60000,
      descripcion: 'los PID del comando',
    });
    const [, pidNieto, pidIntermediario] = /^nieto (\d+) (\d+)$/m.exec(salida).map(Number);
    const pidCorto = Number(/^corto (\d+)$/m.exec(salida)[1]);
    await vigilarProceso(pidNieto);
    for (const pid of [pidNieto, pidIntermediario, pidCorto]) {
      await esperar(() => nombra(pid), { limiteMs: 60000, descripcion: `${pid} en el registro` });
    }

    // El corto y el intermediario mueren casi a la vez: cuando se olvida al
    // corto, el intermediario tambien lleva unas 120 listas muerto.
    await esperar(async () => (await nombra(pidCorto)) === false, {
      limiteMs: 140000,
      intervaloMs: 250,
      descripcion: 'que el registro olvide al corto',
    });
    const datos = await leer();
    assert.equal(await estaVivo(pidIntermediario), false);
    assert.ok(datos.descendientes.some((uno) => uno.pid === pidNieto), 'el registro conserva al nieto');
    assert.ok(datos.descendientes.some((uno) => uno.pid === pidIntermediario), 'y a su padre muerto');
    for (const uno of datos.descendientes) {
      assert.deepEqual(Object.keys(uno), ['pid', 'ppid', 'nombre', 'comando', 'inicioMs']);
    }

    // Con ese registro podado, y como si con-limite hubiera muerto, huerfanos ve al nieto.
    const copia = await crearEstado();
    try {
      await escribirRegistroFalso(copia, { ...datos, inicioMs: 1000 });
      const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(copia) });
      assert.equal(listado.codigo, 0, listado.errores);
      assert.match(listado.salida, new RegExp(`^${pidNieto} `, 'm'));
    } finally {
      await borrarEstado(copia);
    }

    const codigo = await esperarCierre(cerrado, { limiteMs: 200000, descripcion: 'que venza el tiempo' });
    assert.equal(codigo, 124, errores);
    await esperar(async () => !(await estaVivo(pidNieto)), { descripcion: 'que se cierre el nieto' });
    assert.equal(await estaVivo(ajeno.pid), true, 'el ajeno sigue vivo');
    assert.equal((await registrosDe(estado)).length, 0);
  } finally {
    if (corrida && corrida.exitCode === null) await matarArbol(corrida.pid);
    ajeno.kill();
    await borrarEstado(estado);
  }
}

// Lanza un nieto desacoplado, imprime su PID y termina enseguida.
const COMANDO_RAPIDO = `
import { spawn } from 'node:child_process';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
nieto.unref();
process.stdout.write('nieto ' + nieto.pid + '\\n', () => process.exit(0));
`;

// Una lista tomada antes del lanzamiento puede llegar despues, sin el comando:
// la entrada provisional no se olvida. Depende del momento, por eso se repite.
test('sin job, se cierra el nieto de un comando que ninguna lista alcanzo a ver', { timeout: 180000 }, async () => {
  const estado = await crearEstado();
  try {
    const nieto = await escribirScript(estado, 'nieto.mjs', DUERME);
    const comando = await escribirScript(estado, 'rapido.mjs', COMANDO_RAPIDO);
    for (let vez = 1; vez <= 5; vez++) {
      const resultado = await ejecutarArchivo(CON_LIMITE, ['--', process.execPath, comando, nieto], {
        env: entorno(estado, { PROCESOS_POLL_MS: '50', PROCESOS_SIN_JOB: '1' }),
      });
      assert.equal(resultado.codigo, 0, resultado.errores);
      const pidNieto = Number(/^nieto (\d+)$/m.exec(resultado.salida)[1]);
      await vigilarProceso(pidNieto);
      assert.equal(await estaVivo(pidNieto), false, `vez ${vez}: el nieto ${pidNieto} sigue vivo`);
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
