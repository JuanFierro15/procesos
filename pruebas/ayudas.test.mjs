// Pruebas de pruebas/ayudas.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fsp } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { esWindows, iniciarJob, SCRIPT_WINDOWS } from '../lib/procesos.mjs';
import {
  arrancarJob,
  borrarEstado,
  buscarEnArbol,
  buscarPorComando,
  buscarProceso,
  cerrarDeArchivo,
  crearEstado,
  dormir,
  durmiente,
  ejecutarArchivo,
  escribirScript,
  esperar,
  esperarCierre,
  estaVivo,
  leerPid,
  limpiarVigilados,
  listarConReintento,
  matarArbol,
  matarSolo,
  pidEnUso,
  procesos,
  vigilar,
  vigilarProceso,
} from './ayudas.mjs';

const require = createRequire(import.meta.url);
const childProcess = require('node:child_process');

async function conKillFalso(falso, prueba) {
  const original = process.kill;
  process.kill = falso;
  try {
    return await prueba();
  } finally {
    process.kill = original;
  }
}

async function conListaProhibida(prueba) {
  const original = childProcess.spawn;
  childProcess.spawn = function spawnProhibido(programa, ...resto) {
    const nombre = String(programa).toLowerCase();
    if (
      nombre === 'powershell.exe' ||
      nombre.endsWith('/powershell.exe') ||
      nombre.endsWith('\\powershell.exe') ||
      nombre === 'ps' ||
      nombre.endsWith('/ps')
    ) {
      throw new Error('listarProcesos no deberia llamarse');
    }
    return original.call(this, programa, ...resto);
  };
  syncBuiltinESMExports();
  try {
    return await prueba();
  } finally {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  }
}

const SISTEMAS = ['win32', 'linux'];

function esPrograma(programa, nombre) {
  return String(programa).toLowerCase().split(/[\\/]/).pop() === nombre;
}

// Un programa que lee su entrada, escribe la salida y termina, salvo que se cuelgue.
function programaFalso(responder) {
  const canal = () => Object.assign(new EventEmitter(), { setEncoding() {} });
  let entrada = '';
  const hijo = Object.assign(new EventEmitter(), {
    stdin: { on() {}, end: (texto) => (entrada = texto) },
    stdout: canal(),
    stderr: canal(),
    kill: () => true,
  });
  setImmediate(async () => {
    const { salida = '', errores = '', codigo = 0, cuelga = false } = await responder(entrada);
    hijo.stdout.emit('data', salida);
    hijo.stderr.emit('data', errores);
    if (!cuelga) hijo.emit('close', codigo);
  });
  return hijo;
}

const FALLA = { codigo: 1, errores: 'falla simulada\r\nsegunda linea\r\n' };

// Corre la prueba como si el sistema fuera ese, con esa lista de procesos y con un
// cierre que solo anota: no se cierra a nadie por su PID. Como el de verdad, el de
// Windows cierra solo si coincide la hora exacta. Con cortaCierre sale bien la primera
// lista y falla el cierre: en Windows se cuelga, y en los demas falla su lista. Con
// `falla` fallan todas las listas o, si es un numero, esas primeras.
async function conSistema(
  plataforma,
  { lista = [], falla = false, cortaCierre = false, alListar = () => {}, enUso = null, niega = () => false },
  prueba,
) {
  const anotado = { listados: 0, cierres: [], errores: [] };
  const originales = { spawn: childProcess.spawn, kill: process.kill, error: console.error };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');

  const listar = async (escribir) => {
    anotado.listados++;
    await alListar();
    if (cortaCierre && plataforma !== 'win32' && anotado.listados > 1) return FALLA;
    return falla === true || anotado.listados <= falla ? FALLA : { salida: escribir() };
  };
  const cerrar = (entrada) => {
    if (falla === true) return FALLA;
    const lineas = entrada.trim().split('\n');
    const suyas = lineas.filter((linea) => lista.some((p) => linea === `${p.pid} ${p.inicioMs}`));
    // Si se cuelga, alcanzo a cerrar al primero.
    const alcanzadas = cortaCierre ? suyas.slice(0, 1) : suyas;
    // El de verdad calla a los que el sistema no deja cerrar.
    const cerradas = alcanzadas.filter((linea) => !niega(Number(linea.split(' ')[0])));
    anotado.cierres.push(...cerradas.map((linea) => Number(linea.split(' ')[0])));
    return { salida: cerradas.join('\r\n'), cuelga: cortaCierre };
  };
  childProcess.spawn = function spawnFalso(programa, argumentos, ...resto) {
    if (esPrograma(programa, 'powershell.exe')) {
      if (!argumentos.includes(SCRIPT_WINDOWS)) return programaFalso(cerrar);
      return programaFalso(() => listar(() => JSON.stringify(lista)));
    }
    if (esPrograma(programa, 'ps')) {
      // La fecha ISO tambien ocupa 24 caracteres, y trae los milisegundos.
      const linea = (p) => `${p.pid} ${p.ppid} ${new Date(p.inicioMs).toISOString()} ${p.comando}`;
      return programaFalso(() => listar(() => lista.map(linea).join('\n')));
    }
    if (/taskkill/i.test(programa)) throw new Error('no se cierra por PID');
    return originales.spawn.call(this, programa, argumentos, ...resto);
  };
  process.kill = (pid, senal) => {
    if (senal !== 0) {
      if (niega(pid)) throw Object.assign(new Error('sin permiso'), { code: 'EPERM' });
      anotado.cierres.push(pid);
      return true;
    }
    if (enUso === null) return originales.kill.call(process, pid, 0);
    if (enUso(pid)) return true;
    throw Object.assign(new Error('no existe'), { code: 'ESRCH' });
  };
  console.error = (texto) => anotado.errores.push(texto);
  Object.defineProperty(process, 'platform', { ...platform, value: plataforma });
  syncBuiltinESMExports();
  try {
    return await prueba(anotado);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    childProcess.spawn = originales.spawn;
    process.kill = originales.kill;
    console.error = originales.error;
    syncBuiltinESMExports();
  }
}

// El limite del cierre es de 30 s: se adelanta.
async function conCierreCorto(prueba) {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (funcion, ms, ...resto) => original(funcion, ms === 30000 ? 200 : ms, ...resto);
  try {
    return await prueba();
  } finally {
    globalThis.setTimeout = original;
  }
}

const margenDe = (plataforma) => (plataforma === 'win32' ? 20 : 2000);

// Procesos inventados, con PID que ningun sistema da. Empiezan despues de la prueba.
const INICIO = Math.ceil(performance.timeOrigin) + 1000;
const PADRE = 2000000001;
const RAIZ_FALSA = 2000000010;
const HIJO = 2000000011;
const NIETO = 2000000012;
const AJENO = 2000000013;
const inventado = (pid, ppid, inicioMs, comando = 'programa') => ({
  pid,
  ppid,
  nombre: comando.split(' ')[0],
  comando,
  inicioMs,
});
const laPrueba = () => [
  inventado(process.pid, PADRE, INICIO - 5000, 'node'),
  inventado(PADRE, 1, INICIO - 9000, 'node'),
];
const arbolFalso = () => [
  // Los hijos van antes: la lista no viene en orden.
  inventado(NIETO, HIJO, INICIO + 200, 'nieto'),
  inventado(HIJO, RAIZ_FALSA, INICIO + 100, 'hijo'),
  inventado(RAIZ_FALSA, 1, INICIO, 'raiz'),
  inventado(AJENO, 1, INICIO, 'ajeno'),
  ...laPrueba(),
];

// La identidad que da leerPid, con esa fecha en el archivo. Sin fecha es la de ahora, o
// la del ultimo de arbolFalso si la prueba corre antes de esa hora.
async function identidadDeArchivo(pid, vistoMs = Math.max(Date.now(), INICIO + 200)) {
  const estado = await crearEstado();
  try {
    const archivo = path.join(estado, 'pid');
    await fsp.writeFile(archivo, `${pid}\n`);
    await fsp.utimes(archivo, vistoMs / 1000, vistoMs / 1000);
    return await leerPid(archivo);
  } finally {
    await borrarEstado(estado);
  }
}

// La identidad que sale de una lista que trae a ese proceso.
async function identidadDeLista(plataforma, proceso) {
  const visto = await identidadDeArchivo(proceso.pid, proceso.inicioMs);
  return conSistema(plataforma, { lista: [proceso, ...laPrueba()] }, () => buscarProceso(visto));
}

const SIN_IDENTIDAD = {
  name: 'TypeError',
  message: 'se espera un ChildProcess, una identidad de ayudas.mjs o un job de arrancarJob',
};

async function terminar(hijo) {
  if (hijo.exitCode !== null || hijo.signalCode !== null) return;
  const salida = new Promise((resolver) => hijo.once('exit', resolver));
  hijo.kill('SIGKILL');
  await salida;
}

// Nadie es `quien` en ese sistema, y ninguna funcion cierra a nadie.
async function comprobarQueNoEsNadie(plataforma, opciones, quien, mensaje) {
  await conSistema(plataforma, { enUso: () => true, ...opciones }, async ({ cierres, errores }) => {
    assert.equal(await estaVivo(quien), false, `${mensaje}: estaVivo`);
    assert.equal(await buscarProceso(quien), null, `${mensaje}: buscarProceso`);
    assert.equal(await buscarEnArbol(quien, () => true), null, `${mensaje}: buscarEnArbol`);
    assert.equal(await matarSolo(quien), false, `${mensaje}: matarSolo`);
    assert.equal(await matarArbol(quien), false, `${mensaje}: matarArbol`);
    assert.equal(await vigilarProceso(quien), null, `${mensaje}: vigilarProceso`);
    vigilar(quien);
    await limpiarVigilados();
    assert.deepEqual(cierres, [], `${mensaje}: cierres`);
    assert.deepEqual(errores, [], `${mensaje}: errores`);
  });
}

async function cerrarDurmiente(hijo, salida) {
  if (!Number.isInteger(hijo.pid) || hijo.pid <= 0) return;
  if (hijo.exitCode !== null || hijo.signalCode !== null) return;
  hijo.kill('SIGKILL');
  await esperarCierre(salida, {
    limiteMs: 15000,
    descripcion: 'que el durmiente de limpieza termine',
  }).catch(() => {});
}

test('C1: sin inicioMs o con null, process.kill(pid, 0) que no lanza da true', async () => {
  const llamadas = [];
  await conKillFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      return true;
    },
    async () => {
      await conListaProhibida(async () => {
        assert.equal(await pidEnUso(424242), true);
        assert.equal(await pidEnUso(424242, null), true);
      });
    },
  );
  assert.deepEqual(llamadas, [
    [424242, 0],
    [424242, 0],
  ]);
});

test('C1: sin inicioMs o con null, ESRCH da false sin listar procesos', async () => {
  const llamadas = [];
  await conKillFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      const error = new Error('no existe');
      error.code = 'ESRCH';
      throw error;
    },
    async () => {
      await conListaProhibida(async () => {
        assert.equal(await pidEnUso(424242), false);
        assert.equal(await pidEnUso(424242, null), false);
      });
    },
  );
  assert.deepEqual(llamadas, [
    [424242, 0],
    [424242, 0],
  ]);
});

test('C1: sin inicioMs o con null, EPERM da true sin listar procesos', async () => {
  const llamadas = [];
  await conKillFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      const error = new Error('sin permiso');
      error.code = 'EPERM';
      throw error;
    },
    async () => {
      await conListaProhibida(async () => {
        assert.equal(await pidEnUso(424242), true);
        assert.equal(await pidEnUso(424242, null), true);
      });
    },
  );
  assert.deepEqual(llamadas, [
    [424242, 0],
    [424242, 0],
  ]);
});

test('C1: sin inicioMs o con null, otro codigo de error se relanza sin listar procesos', async () => {
  const esperado = new Error('argumento invalido');
  esperado.code = 'EINVAL';
  const llamadas = [];
  await conKillFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      throw esperado;
    },
    async () => {
      await conListaProhibida(async () => {
        await assert.rejects(pidEnUso(424242), (error) => error === esperado);
        await assert.rejects(
          pidEnUso(424242, null),
          (error) => error === esperado,
        );
      });
    },
  );
  assert.deepEqual(llamadas, [
    [424242, 0],
    [424242, 0],
  ]);
});

test('C2: process.pid y un durmiente vivo dan true; cerrado da false y sigue dando false', async () => {
  assert.equal(await pidEnUso(process.pid), true);
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    assert.ok(Number.isInteger(hijo.pid) && hijo.pid > 0, 'el durmiente debe tener PID');
    assert.equal(await pidEnUso(hijo.pid), true);
    await matarArbol(hijo);
    await esperarCierre(salida, {
      limiteMs: 30000,
      descripcion: 'que el durmiente termine',
    });
    assert.equal(await pidEnUso(hijo.pid), false);
    assert.equal(await pidEnUso(hijo.pid), false);
  } finally {
    await cerrarDurmiente(hijo, salida);
  }
});

test('C3: una identidad lista procesos y compara la hora de inicio', async () => {
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    assert.ok(Number.isInteger(hijo.pid) && hijo.pid > 0, 'el durmiente debe tener PID');
    const proceso = await buscarProceso(hijo);
    assert.ok(proceso, 'el durmiente debe aparecer en la lista de procesos');
    // El mismo PID, con la hora de inicio corrida en la lista de donde sale.
    const corrido = (ms) =>
      conSistema(process.platform, { lista: [{ ...proceso, inicioMs: proceso.inicioMs + ms }] }, () =>
        buscarProceso(hijo),
      );
    assert.equal(await estaVivo(proceso), true);
    assert.equal(await estaVivo(await corrido(1)), !esWindows());
    assert.equal(await estaVivo(await corrido(2000)), !esWindows());
    assert.equal(await estaVivo(await corrido(2001)), false);
    assert.equal(await estaVivo(await corrido(60000)), false);
  } finally {
    await cerrarDurmiente(hijo, salida);
  }
});

test('C3: con una identidad llama a listarProcesos', async () => {
  const identidad = await identidadDeArchivo(process.pid);
  await conListaProhibida(async () => {
    await assert.rejects(estaVivo(identidad), /listarProcesos no deberia llamarse/);
  });
});

test('listarConReintento devuelve la lista al primer intento', async () => {
  const lista = [{ pid: 1, inicioMs: 10 }];
  let llamadas = 0;
  const resultado = await listarConReintento(async () => {
    llamadas++;
    return lista;
  });
  assert.equal(resultado, lista);
  assert.equal(llamadas, 1);
});

test('listarConReintento reintenta y devuelve la lista al tercer intento', async () => {
  const lista = [{ pid: 2, inicioMs: 20 }];
  let llamadas = 0;
  const resultado = await listarConReintento(async () => {
    llamadas++;
    if (llamadas < 3) throw new Error(`falla ${llamadas}`);
    return lista;
  });
  assert.equal(resultado, lista);
  assert.equal(llamadas, 3);
});

test('listarConReintento lanza el error del tercer intento sin llamar una cuarta vez', async () => {
  const errores = [new Error('uno'), new Error('dos'), new Error('tres')];
  let llamadas = 0;
  await assert.rejects(
    listarConReintento(async () => {
      const error = errores[llamadas];
      llamadas++;
      throw error;
    }),
    (error) => error === errores[2],
  );
  assert.equal(llamadas, 3);
});

test('listarConReintento con intentos 1 lanza sin reintentar', async () => {
  const esperado = new Error('unico');
  let llamadas = 0;
  await assert.rejects(
    listarConReintento(async () => {
      llamadas++;
      throw esperado;
    }, 1),
    (error) => error === esperado,
  );
  assert.equal(llamadas, 1);
});

test('C4: PID no entero o no positivo devuelve false sin llamar a process.kill', async () => {
  const invalidos = [0, -1, 1.5, NaN, 2 ** 31];
  const llamadas = [];
  await conKillFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      return true;
    },
    async () => {
      await conListaProhibida(async () => {
        for (const pid of invalidos) {
          assert.equal(await pidEnUso(pid), false, `PID ${pid}`);
          assert.equal(await pidEnUso(pid, null), false, `PID ${pid} con null`);
        }
      });
    },
  );
  assert.deepEqual(llamadas, []);
});

test('el PID mas alto, 2147483647, es valido', async () => {
  const llamadas = [];
  await conKillFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      return true;
    },
    async () => {
      assert.equal(await pidEnUso(2147483647), true);
    },
  );
  assert.deepEqual(llamadas, [[2147483647, 0]]);
});

test('estaVivo de un ChildProcess: si nadie tiene su PID esta muerto, aunque Node no haya avisado su fin', async () => {
  const hijo = durmiente();
  try {
    let vivo = true;
    await conSistema(process.platform, { enUso: () => vivo }, async (anotado) => {
      assert.equal(await estaVivo(hijo), true);
      vivo = false;
      assert.deepEqual([hijo.exitCode, hijo.signalCode], [null, null]);
      assert.equal(await estaVivo(hijo), false);
      assert.equal(anotado.listados, 0);
    });
  } finally {
    await terminar(hijo);
  }
});

test('matarSolo de un ChildProcess lo cierra; repetirlo da false', async () => {
  const hijo = durmiente();
  try {
    assert.equal(await matarSolo(hijo), true);
    await esperar(() => hijo.signalCode !== null, { descripcion: 'que el durmiente termine' });
    assert.equal(await matarSolo(hijo), false);
  } finally {
    await terminar(hijo);
  }
});

test('identidad: lo que no la tiene lanza TypeError sin listar, senalar ni cerrar', async () => {
  const hijo = durmiente();
  let job = null;
  try {
    const identidad = await buscarProceso(hijo);
    if (esWindows()) {
      const listo = "console.log('listo'); process.stdin.resume()";
      job = await iniciarJob({ ayudante: [process.execPath, '-e', listo] });
      assert.ok(job, 'iniciarJob devolvio null');
    }
    const invalidos = {
      numero: hijo.pid,
      texto: String(hijo.pid),
      null: null,
      undefined,
      process,
      'forma de ChildProcess': { pid: hijo.pid, exitCode: null, signalCode: null, kill: () => true },
      'armado a mano': { pid: identidad.pid, inicioMs: identidad.inicioMs },
      'visto a mano': { pid: identidad.pid, vistoMs: Date.now() },
      copia: { ...identidad },
      'elemento de procesos()': (await procesos()).find((proceso) => proceso.pid === hijo.pid),
      'job ajeno': job || { pid: hijo.pid, asignar() {}, cerrar() {}, descartar() {} },
    };
    const funciones = {
      estaVivo,
      matarSolo,
      matarArbol,
      vigilar,
      vigilarProceso,
      buscarProceso,
      buscarEnArbol: (quien) => buscarEnArbol(quien, () => true),
    };
    await conSistema(process.platform, {}, async (anotado) => {
      const senales = [];
      process.kill = (...senal) => senales.push(senal);
      for (const [nombre, funcion] of Object.entries(funciones)) {
        for (const [caso, valor] of Object.entries(invalidos)) {
          await assert.rejects(async () => funcion(valor), SIN_IDENTIDAD, `${nombre} con ${caso}`);
        }
      }
      await limpiarVigilados();
      assert.deepEqual(anotado, { listados: 0, cierres: [], errores: [] });
      assert.deepEqual(senales, []);
    });
    assert.equal(await estaVivo(hijo), true);
  } finally {
    await job?.descartar();
    await terminar(hijo);
  }
});

test('identidad: no se puede modificar, ni la de una lista ni la de un archivo', async () => {
  const hijo = durmiente();
  try {
    for (const identidad of [await buscarProceso(hijo), await identidadDeArchivo(hijo.pid)]) {
      assert.equal(identidad.pid, hijo.pid);
      for (const campo of ['pid', 'inicioMs', 'vistoMs']) {
        const message = Object.hasOwn(identidad, campo)
          ? new RegExp(`^Cannot assign to read only property '${campo}'`)
          : new RegExp(`^Cannot add property ${campo}, object is not extensible`);
        assert.throws(
          () => {
            identidad[campo] = 1;
          },
          { name: 'TypeError', message },
        );
      }
      assert.throws(() => delete identidad.pid, { name: 'TypeError', message: /^Cannot delete property 'pid'/ });
    }
  } finally {
    await terminar(hijo);
  }
});

for (const plataforma of SISTEMAS) {
  const margen = margenDe(plataforma);

  test(`identidad de una lista (${plataforma}): con otra hora de inicio es un ajeno`, async () => {
    const [nieto, hijo, raiz] = arbolFalso();
    const identidad = await identidadDeLista(plataforma, raiz);
    assert.deepEqual({ ...identidad }, raiz);
    const conHora = (ms) => [{ ...raiz, inicioMs: raiz.inicioMs + ms }, hijo, nieto, ...laPrueba()];
    const ajenos = plataforma === 'win32' ? [1, -1] : [2001, -2001];
    for (const ms of ajenos) {
      // Al reves tambien: el hijo sigue siendo de quien tenga el PID.
      const lista = conHora(ms).map((p) => (p === hijo ? { ...hijo, inicioMs: INICIO + 5000 } : p));
      await comprobarQueNoEsNadie(plataforma, { lista }, identidad, `corrido ${ms} ms`);
    }
    for (const ms of plataforma === 'win32' ? [0] : [2000, -2000]) {
      await conSistema(plataforma, { lista: conHora(ms), enUso: () => true }, async (anotado) => {
        assert.equal(await estaVivo(identidad), true);
        assert.equal((await buscarProceso(identidad)).inicioMs, raiz.inicioMs + ms);
        anotado.listados = 0;
        assert.equal(await matarSolo(identidad), true);
        assert.deepEqual(anotado.cierres, [RAIZ_FALSA]);
        // Ya trae la hora: en Windows la comprueba el cierre, sin otra lista.
        assert.equal(anotado.listados, plataforma === 'win32' ? 0 : 1);
      });
    }
  });

  test(`identidad de un archivo (${plataforma}): vale si empezo antes de su fecha, con el margen`, async () => {
    // Varias horas: en Linux la fecha del archivo vuelve con decimales que no son exactos.
    for (let ms = 0; ms < 12; ms++) {
      const raiz = inventado(RAIZ_FALSA, 1, INICIO + 3000 + ms, 'raiz');
      const hijo = inventado(HIJO, RAIZ_FALSA, INICIO + 9000, 'hijo');
      const lista = [hijo, raiz, ...laPrueba()];
      const enBorde = await identidadDeArchivo(RAIZ_FALSA, raiz.inicioMs - margen);
      await conSistema(plataforma, { lista, enUso: () => true }, async ({ cierres }) => {
        assert.equal(await estaVivo(enBorde), true);
        assert.deepEqual({ ...(await buscarProceso(enBorde)) }, raiz);
        assert.equal((await buscarEnArbol(enBorde, () => true)).pid, HIJO);
        assert.equal(await matarSolo(enBorde), true);
        assert.deepEqual(cierres.splice(0), [RAIZ_FALSA]);
        assert.equal(await matarArbol(enBorde), true);
        assert.deepEqual(cierres.splice(0), [RAIZ_FALSA, HIJO]);
      });
      const pasado = await identidadDeArchivo(RAIZ_FALSA, raiz.inicioMs - margen - 1);
      await comprobarQueNoEsNadie(plataforma, { lista }, pasado, `corrido ${ms} ms`);
    }
  });

  test(`estaVivo (${plataforma}): el que muere mientras se lista esta muerto, y sin nadie en su PID no lista`, async () => {
    const lista = arbolFalso();
    const identidad = await identidadDeLista(plataforma, lista[2]);
    let vivo = true;
    const opciones = { lista, enUso: () => vivo, alListar: () => (vivo = false) };
    await conSistema(plataforma, opciones, async (anotado) => {
      assert.equal(await estaVivo(identidad), false);
      assert.equal(anotado.listados, 1);
      assert.equal(await estaVivo(identidad), false);
      assert.equal(anotado.listados, 1);
    });
  });

  test(`un ChildProcess que ya termino no es quien tiene ahora su PID (${plataforma})`, async () => {
    const ajeno = durmiente();
    const cerrado = durmiente();
    const solo = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    try {
      await terminar(cerrado);
      await esperar(() => solo.exitCode !== null, { descripcion: 'que termine solo' });
      assert.deepEqual([solo.exitCode, solo.signalCode], [0, null]);
      const lista = [
        inventado(ajeno.pid, process.pid, INICIO, 'ajeno'),
        inventado(HIJO, ajeno.pid, INICIO + 100, 'hijo'),
        ...laPrueba(),
      ];
      for (const [caso, hijo] of Object.entries({ cerrado, solo })) {
        hijo.pid = ajeno.pid;
        await comprobarQueNoEsNadie(plataforma, { lista }, hijo, caso);
      }
      assert.equal(await estaVivo(ajeno), true);
    } finally {
      await terminar(solo);
      await terminar(ajeno);
    }
  });

  test(`un ChildProcess que termina mientras se lista no cierra a nadie (${plataforma})`, async () => {
    const funciones = {
      buscarProceso: [buscarProceso, null],
      buscarEnArbol: [(quien) => buscarEnArbol(quien, () => true), null],
      vigilarProceso: [vigilarProceso, null],
      matarArbol: [matarArbol, false],
      limpiarVigilados: [(quien) => limpiarVigilados(vigilar(quien)), undefined],
    };
    const ajeno = durmiente();
    const lista = [
      inventado(ajeno.pid, process.pid, INICIO, 'ajeno'),
      inventado(HIJO, ajeno.pid, INICIO + 100, 'hijo'),
      ...laPrueba(),
    ];
    try {
      for (const [nombre, [funcion, esperado]] of Object.entries(funciones)) {
        const hijo = durmiente();
        try {
          const alListar = async () => {
            await terminar(hijo);
            hijo.pid = ajeno.pid;
          };
          await conSistema(plataforma, { lista, alListar }, async ({ listados, cierres }) => {
            assert.equal(listados, 0);
            assert.equal(await funcion(hijo), esperado, nombre);
            assert.deepEqual(cierres, [], nombre);
          });
          assert.equal(hijo.pid, ajeno.pid, `${nombre} debe listar`);
        } finally {
          await terminar(hijo);
        }
      }
      assert.equal(await estaVivo(ajeno), true);
    } finally {
      await terminar(ajeno);
    }
  });

  test(`matarArbol y buscarEnArbol (${plataforma}): solo los descendientes`, async () => {
    const lista = arbolFalso();
    const identidad = await identidadDeLista(plataforma, lista[2]);
    // En Windows, uno que empezo antes que su padre es de quien tuvo antes ese PID.
    const anterior = inventado(2000000014, HIJO, INICIO + 50, 'anterior');
    if (plataforma === 'win32') lista.unshift(anterior);
    await conSistema(plataforma, { lista }, async (anotado) => {
      const vistos = [];
      const nieto = await buscarEnArbol(identidad, (proceso) => {
        vistos.push(proceso.pid);
        return proceso.nombre === 'nieto';
      });
      assert.deepEqual({ ...nieto }, lista.find((proceso) => proceso.pid === NIETO));
      assert.deepEqual(vistos, [HIJO, NIETO]);
      assert.equal(await buscarEnArbol(identidad, ({ nombre }) => nombre === 'raiz'), null);
      assert.equal(await buscarEnArbol(identidad, ({ nombre }) => nombre === 'ajeno'), null);
      // Lo que devuelve sirve como identidad.
      assert.equal(await matarSolo(nieto), true);
      assert.deepEqual(anotado.cierres.splice(0), [NIETO]);

      assert.equal(await matarArbol(identidad), true);
      assert.deepEqual(anotado.cierres.splice(0), [RAIZ_FALSA, HIJO, NIETO]);
      assert.deepEqual(anotado.errores, []);
    });
  });

  test(`matarArbol (${plataforma}): a un ChildProcess lo cierra Node, y por identidad solo a sus hijos`, async () => {
    const hijo = durmiente();
    try {
      const lista = [
        inventado(hijo.pid, process.pid, INICIO, 'node'),
        inventado(HIJO, hijo.pid, INICIO + 100, 'hijo'),
        ...laPrueba(),
      ];
      await conSistema(plataforma, { lista }, async ({ cierres }) => {
        assert.equal(await matarArbol(hijo), true);
        assert.deepEqual(cierres, [HIJO]);
      });
      await esperar(() => hijo.signalCode !== null, { descripcion: 'que el durmiente termine' });
    } finally {
      await terminar(hijo);
    }
  });

  test(`no se toca a la prueba, a sus antepasados ni a quien empezo antes (${plataforma})`, async () => {
    const ABUELO = 2000000002;
    // El primer milisegundo que cuenta como posterior al inicio de la prueba.
    const desde = Math.ceil(performance.timeOrigin - margen);
    const antepasados = [
      inventado(process.pid, PADRE, desde + 2, 'node'),
      inventado(PADRE, ABUELO, desde + 1, 'node'),
      inventado(ABUELO, 1, desde, 'node'),
    ];
    const estado = await crearEstado();
    try {
      const viejo = inventado(AJENO, 1, desde - 1, `viejo ${estado}`);
      const lista = [...antepasados, viejo, inventado(HIJO, AJENO, INICIO, 'hijo')];
      for (const pid of [process.pid, PADRE, ABUELO, AJENO]) {
        const identidad = await identidadDeArchivo(pid);
        await conSistema(plataforma, { lista, enUso: () => true }, async ({ cierres, errores }) => {
          assert.equal(await buscarProceso(identidad), null);
          assert.equal(await buscarEnArbol(identidad, () => true), null);
          assert.equal(await matarSolo(identidad), false);
          assert.equal(await matarArbol(identidad), false);
          assert.equal(await vigilarProceso(identidad), null);
          vigilar(identidad);
          await limpiarVigilados();
          assert.equal(await buscarPorComando(estado), null);
          assert.deepEqual(cierres, []);
          assert.deepEqual(errores, []);
        });
      }

      // Dentro de un arbol: el hijo de RAIZ_FALSA que empezo antes que la prueba.
      const raiz = inventado(RAIZ_FALSA, 1, desde, 'raiz');
      const dentro = [
        ...antepasados,
        raiz,
        inventado(HIJO, RAIZ_FALSA, desde - 1, 'viejo'),
        inventado(NIETO, HIJO, INICIO, 'nieto del viejo'),
      ];
      const identidad = await identidadDeArchivo(RAIZ_FALSA);
      await conSistema(plataforma, { lista: dentro, enUso: () => true }, async ({ cierres }) => {
        assert.equal(await buscarEnArbol(identidad, () => true), null);
        assert.equal(await matarArbol(identidad), true);
        assert.deepEqual(cierres, [RAIZ_FALSA]);
      });
    } finally {
      await borrarEstado(estado);
    }
  });

  test(`el PID de un antepasado muerto puede ser de un hijo de la prueba (${plataforma})`, async () => {
    const ABUELO = 2000000002;
    const lista = (inicioMs) => [
      inventado(process.pid, PADRE, INICIO, 'node'),
      inventado(PADRE, ABUELO, INICIO - 1, 'node'),
      inventado(ABUELO, process.pid, inicioMs, 'durmiente'),
      inventado(HIJO, ABUELO, inicioMs + 1, 'hijo'),
    ];
    const identidad = await identidadDeArchivo(ABUELO, INICIO + margen + 1);
    // Hasta el margen puede ser el antepasado; un milisegundo despues ya no.
    await conSistema(plataforma, { lista: lista(INICIO + margen), enUso: () => true }, async ({ cierres }) => {
      assert.equal(await buscarProceso(identidad), null);
      assert.equal(await matarArbol(identidad), false);
      assert.deepEqual(cierres, []);
    });
    await conSistema(plataforma, { lista: lista(INICIO + margen + 1), enUso: () => true }, async ({ cierres }) => {
      assert.equal((await buscarProceso(identidad)).comando, 'durmiente');
      assert.equal(await matarArbol(identidad), true);
      assert.deepEqual(cierres.sort(), [ABUELO, HIJO]);
    });
  });

  test(`con la hora mal tampoco se toca a la prueba ni a un antepasado (${plataforma})`, async () => {
    const despues = INICIO + margen + 1;
    const prueba = inventado(process.pid, PADRE, INICIO, 'node');
    const casos = [
      // El padre figura despues que la prueba: el reloj retrocedio entre los dos.
      [PADRE, [prueba, inventado(PADRE, 1, despues, 'node')]],
      // La prueba sale dos veces, y la segunda como si fuera su propia hija.
      [process.pid, [prueba, inventado(process.pid, process.pid, despues, 'node')]],
    ];
    for (const [pid, lista] of casos) {
      const identidad = await identidadDeArchivo(pid, despues);
      await conSistema(plataforma, { lista, enUso: () => true }, async ({ cierres }) => {
        assert.equal(await buscarProceso(identidad), null);
        assert.equal(await matarSolo(identidad), false);
        assert.equal(await matarArbol(identidad), false);
        assert.deepEqual(cierres, []);
      });
    }
  });

  test(`si el listado falla (${plataforma}): se avisa de cada uno y se cierra al ChildProcess`, async () => {
    const lista = arbolFalso();
    const deLista = await identidadDeLista(plataforma, lista[2]);
    const deArchivo = await identidadDeArchivo(HIJO);
    const libre = await identidadDeArchivo(NIETO);
    const uno = durmiente();
    const otro = durmiente();
    const terminado = durmiente();
    try {
      const identidadDeOtro = await identidadDeArchivo(otro.pid);
      // El mismo PID, sin nombre, antes y despues de la que lo trae.
      const mismaRaiz = await identidadDeArchivo(RAIZ_FALSA);
      const otraMisma = await identidadDeArchivo(RAIZ_FALSA);
      await terminar(terminado);
      const enUso = (pid) => pid !== NIETO;
      const motivo = / falla simulada segunda linea/;
      const comprobarAvisos = (errores, pids) => {
        const lineas = errores.splice(0);
        assert.equal(lineas.length, pids.length, lineas.join('\n'));
        pids.forEach((pid, i) => {
          assert.match(lineas[i], new RegExp(`quedado vivo: .*PID ${pid}\\b`));
          assert.match(lineas[i], motivo);
          assert.doesNotMatch(lineas[i], /\n/);
        });
        return lineas;
      };
      await conSistema(plataforma, { lista, falla: true, enUso }, async ({ cierres, errores }) => {
        await assert.rejects(estaVivo(deLista), /falla simulada/);
        await assert.rejects(estaVivo(deArchivo), /falla simulada/);
        assert.deepEqual(errores, []);

        assert.equal(await matarSolo(deLista), false);
        assert.match(comprobarAvisos(errores, [RAIZ_FALSA])[0], /\(raiz\)/);
        assert.equal(await matarSolo(deArchivo), false);
        assert.doesNotMatch(comprobarAvisos(errores, [HIJO])[0], /undefined|\(/);
        assert.equal(await matarArbol(deLista), false);
        assert.match(comprobarAvisos(errores, [RAIZ_FALSA])[0], /\(raiz\)/);
        // Nadie tiene su PID: no puede haber quedado vivo.
        assert.equal(await matarSolo(libre), false);
        assert.equal(await matarArbol(libre), false);
        assert.equal(await matarArbol(terminado), false);
        assert.deepEqual(errores, []);

        // El cierre de un ChildProcess no depende de la lista; el de sus hijos, si.
        assert.equal(await matarArbol(uno), false);
        assert.match(comprobarAvisos(errores, [uno.pid])[0], /hijos de .*\(node(\.exe)?\)/i);
        await esperar(() => uno.signalCode !== null, { descripcion: 'que el durmiente termine' });

        for (const quien of [mismaRaiz, otro, deLista, otraMisma, identidadDeOtro, terminado, libre]) {
          vigilar(quien);
        }
        await limpiarVigilados();
        const [, deRaiz] = comprobarAvisos(errores, [otro.pid, RAIZ_FALSA]);
        assert.match(deRaiz, /\(raiz\)/);
        await esperar(() => otro.signalCode !== null, { descripcion: 'que el durmiente termine' });
        assert.deepEqual(cierres, []);
      });
      // Siguen vigilados: la proxima limpieza los cierra, y despues ya no quedan.
      await conSistema(plataforma, { lista, enUso }, async (anotado) => {
        await limpiarVigilados();
        assert.deepEqual(anotado.cierres.splice(0).sort(), [RAIZ_FALSA, HIJO, NIETO]);
        assert.deepEqual(anotado.errores, []);
        const { listados } = anotado;
        await limpiarVigilados();
        assert.equal(anotado.listados, listados);
      });
    } finally {
      await terminar(uno);
      await terminar(otro);
      await terminar(terminado);
    }
  });

  test(`si falla el cierre (${plataforma}): los vigilados siguen vigilados para la proxima limpieza`, async () => {
    const enWindows = plataforma === 'win32';
    const lista = arbolFalso();
    const raiz = await identidadDeLista(plataforma, lista[2]);
    const otro = await identidadDeArchivo(AJENO);
    const enUso = () => true;
    const motivo = enWindows ? /: .*no respondio a tiempo/ : /: .*falla simulada segunda linea/;
    const pidsAvisados = (errores) =>
      errores.map((linea) => {
        assert.match(linea, motivo);
        return Number(/PID (\d+)/.exec(linea)[1]);
      });
    const cerrados = enWindows ? [RAIZ_FALSA] : [];
    const quedan = [RAIZ_FALSA, HIJO, NIETO, AJENO].filter((pid) => !cerrados.includes(pid));
    vigilar(raiz);
    vigilar(otro);
    await conCierreCorto(() =>
      conSistema(plataforma, { lista, cortaCierre: true, enUso }, async ({ cierres, errores }) => {
        await limpiarVigilados();
        assert.deepEqual(cierres, cerrados);
        assert.deepEqual(pidsAvisados(errores).sort(), quedan);
      }),
    );
    // En Windows la raiz ya no esta, pero sus descendientes que quedaron si se cierran.
    const viva = lista.filter(({ pid }) => !cerrados.includes(pid));
    await conSistema(plataforma, { lista: viva, enUso }, async (anotado) => {
      await limpiarVigilados();
      assert.deepEqual(anotado.cierres.splice(0).sort(), quedan);
      assert.deepEqual(anotado.errores, []);
      const { listados } = anotado;
      await limpiarVigilados();
      assert.equal(anotado.listados, listados);
    });
  });

  test(`si falla el cierre (${plataforma}): matarArbol dice si cerro a quien se le pidio`, async () => {
    const enWindows = plataforma === 'win32';
    const lista = arbolFalso();
    const raiz = await identidadDeLista(plataforma, lista[2]);
    const hijo = durmiente();
    try {
      const deHijo = [
        inventado(hijo.pid, process.pid, INICIO, 'node'),
        inventado(HIJO, hijo.pid, INICIO + 100, 'hijo'),
        inventado(NIETO, HIJO, INICIO + 200, 'nieto'),
        ...laPrueba(),
      ];
      const enUso = () => true;
      await conCierreCorto(async () => {
        await conSistema(plataforma, { lista, cortaCierre: true, enUso }, async ({ cierres, errores }) => {
          assert.equal(await matarArbol(raiz), enWindows);
          assert.deepEqual(cierres, enWindows ? [RAIZ_FALSA] : []);
          assert.equal(errores.length, enWindows ? 2 : 3, errores.join('\n'));
        });
        // A un ChildProcess lo cierra Node, aunque fallen sus hijos.
        await conSistema(plataforma, { lista: deHijo, cortaCierre: true, enUso }, async ({ cierres, errores }) => {
          assert.equal(await matarArbol(hijo), true);
          assert.deepEqual(cierres, enWindows ? [HIJO] : []);
          assert.equal(errores.length, enWindows ? 1 : 2, errores.join('\n'));
        });
      });
      await esperar(() => hijo.signalCode !== null, { descripcion: 'que el durmiente termine' });
    } finally {
      await terminar(hijo);
    }
  });

  test(`si el sistema no deja cerrar a uno (${plataforma}): sigue vigilado, sin aviso`, async () => {
    const lista = arbolFalso();
    const raiz = await identidadDeLista(plataforma, lista[2]);
    let negado = HIJO;
    const opciones = { lista, enUso: (pid) => pid !== NIETO, niega: (pid) => pid === negado };
    await conSistema(plataforma, opciones, async ({ cierres, errores }) => {
      vigilar(raiz);
      await limpiarVigilados();
      assert.deepEqual(cierres, [RAIZ_FALSA, NIETO]);
      assert.deepEqual(errores, []);
    });
    // Su padre ya no esta: se le cierra a el.
    negado = null;
    const viva = lista.filter(({ pid }) => pid !== RAIZ_FALSA && pid !== NIETO);
    await conSistema(plataforma, { ...opciones, lista: viva }, async ({ cierres }) => {
      await limpiarVigilados();
      assert.deepEqual(cierres, [HIJO]);
    });
    // Nadie tiene el PID del nieto: termino solo, y no queda ninguno.
    negado = NIETO;
    await conSistema(plataforma, opciones, async (anotado) => {
      vigilar(raiz);
      await limpiarVigilados();
      assert.deepEqual(anotado.cierres, [RAIZ_FALSA, HIJO]);
      const { listados } = anotado;
      await limpiarVigilados();
      assert.equal(anotado.listados, listados);
    });
  });

  test(`un ChildProcess que no se deja cerrar (${plataforma}): no cuenta como cerrado y sigue vigilado`, async () => {
    const hijo = durmiente();
    try {
      const lista = [inventado(hijo.pid, process.pid, INICIO, 'node'), ...laPrueba()];
      await conSistema(plataforma, { lista, enUso: () => true }, async (anotado) => {
        hijo.kill = () => false;
        assert.equal(await matarSolo(hijo), false);
        assert.equal(await matarArbol(hijo), false);
        vigilar(hijo);
        await limpiarVigilados();
        assert.deepEqual(anotado.cierres, []);
        await limpiarVigilados();
        assert.deepEqual(anotado.cierres.splice(0), [hijo.pid]);
        // Si se deja, no queda vigilado.
        delete hijo.kill;
        vigilar(hijo);
        await limpiarVigilados();
        const { listados } = anotado;
        await limpiarVigilados();
        assert.equal(anotado.listados, listados);
        assert.deepEqual(anotado.cierres, []);
      });
      await esperar(() => hijo.signalCode !== null, { descripcion: 'que el durmiente termine' });
    } finally {
      delete hijo.kill;
      await terminar(hijo);
    }
  });

  test(`limpiarVigilados (${plataforma}): no olvida al que se vigila mientras limpia`, async () => {
    const lista = arbolFalso();
    const raiz = await identidadDeLista(plataforma, lista[2]);
    let otro = await identidadDeArchivo(AJENO);
    const alListar = () => {
      if (otro) vigilar(otro);
      otro = null;
    };
    await conSistema(plataforma, { lista, alListar }, async ({ cierres }) => {
      vigilar(raiz);
      await limpiarVigilados();
      assert.deepEqual(cierres.splice(0), [RAIZ_FALSA, HIJO, NIETO]);
      await limpiarVigilados();
      assert.deepEqual(cierres, [AJENO]);
    });
  });

  test(`el listado que falla se reintenta (${plataforma})`, async () => {
    const lista = arbolFalso();
    const raiz = await identidadDeLista(plataforma, lista[2]);
    // listarProcesos ya reintenta una vez por su cuenta.
    await conSistema(plataforma, { lista, falla: 2, enUso: () => true }, async (anotado) => {
      assert.equal(await estaVivo(raiz), true);
      anotado.listados = 0;
      assert.equal((await buscarProceso(raiz)).pid, RAIZ_FALSA);
    });
  });

  test(`limpiarVigilados (${plataforma}): el que ya no esta no impide cerrar a los demas`, async () => {
    const lista = arbolFalso();
    const ausente = await identidadDeArchivo(2000000016);
    const otro = await identidadDeArchivo(AJENO);
    await conSistema(plataforma, { lista }, async ({ cierres, errores }) => {
      vigilar(ausente);
      vigilar(otro);
      await limpiarVigilados();
      assert.deepEqual(cierres.splice(0), [AJENO]);
      assert.deepEqual(errores, []);
    });
    // Tampoco falla si no queda ninguno que pueda ser de la prueba.
    await conSistema(plataforma, { lista: laPrueba() }, async ({ cierres, errores }) => {
      assert.equal(await matarArbol(ausente), false);
      vigilar(ausente);
      await limpiarVigilados();
      assert.deepEqual(cierres, []);
      assert.deepEqual(errores, []);
    });
  });

  test(`limpiarVigilados (${plataforma}): cierra el arbol de cada uno`, async () => {
    const lista = [...arbolFalso(), inventado(2000000015, AJENO, INICIO + 100, 'hijo del otro')];
    const raiz = await identidadDeLista(plataforma, lista[2]);
    const otro = await identidadDeArchivo(AJENO);
    await conSistema(plataforma, { lista }, async (anotado) => {
      assert.equal(vigilar(raiz), raiz);
      const vigilado = await vigilarProceso(otro);
      assert.equal(vigilado.inicioMs, INICIO);
      anotado.listados = 0;
      await limpiarVigilados();
      assert.deepEqual(anotado.cierres.sort(), [RAIZ_FALSA, HIJO, NIETO, AJENO, 2000000015]);
      // En Linux, cerrarPorIdentidad vuelve a listar para comprobarlos.
      assert.equal(anotado.listados, plataforma === 'win32' ? 1 : 2);
    });
  });
}

test('si el cierre de Windows se corta, se avisa solo de los que no cerro', async () => {
  const lista = arbolFalso();
  const identidad = await identidadDeLista('win32', lista[2]);
  const opciones = { lista, cortaCierre: true, enUso: (pid) => pid !== NIETO };
  await conCierreCorto(() =>
    conSistema('win32', opciones, async ({ cierres, errores }) => {
      assert.equal(await matarArbol(identidad), true);
      assert.deepEqual(cierres, [RAIZ_FALSA]);
      assert.equal(errores.length, 1, errores.join('\n'));
      assert.match(errores[0], new RegExp(`PID ${HIJO} \\(hijo\\): .*no respondio a tiempo`));
    }),
  );
});

const ESCRIBE_PID = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)";
// Con detached: sin eso, en Windows los hijos de un node mueren con el.
const NODO_DEL_ARBOL = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
const [, yo, carpeta, nivel] = process.argv;
const opciones = { detached: true, stdio: 'ignore', windowsHide: true };
if (Number(nivel) > 0) spawn(process.execPath, [yo, carpeta, String(nivel - 1)], opciones);
writeFileSync(path.join(carpeta, 'pid-' + nivel), String(process.pid));
setInterval(() => {}, 1000);
`;

for (const forma of ['ChildProcess', 'identidad']) {
  test(`matarArbol de verdad, con ${forma}: cierra al proceso, a su hijo y a su nieto`, async () => {
    const estado = await crearEstado();
    const ajeno = durmiente();
    let raiz = null;
    try {
      const nodo = await escribirScript(estado, 'nodo.mjs', NODO_DEL_ARBOL);
      raiz = spawn(process.execPath, [nodo, estado, '2'], { stdio: 'ignore', windowsHide: true });
      const hijo = vigilar(await leerPid(path.join(estado, 'pid-1')));
      const nieto = vigilar(await leerPid(path.join(estado, 'pid-0')));
      const quien = forma === 'identidad' ? await buscarProceso(raiz) : raiz;
      for (const uno of [quien, hijo, nieto]) assert.equal(await estaVivo(uno), true);
      const encontrado = await buscarEnArbol(quien, ({ comando }) => /nodo\.mjs"? .* "?0"?$/.test(comando));
      assert.equal(encontrado?.pid, nieto.pid);

      assert.equal(await matarArbol(quien), true);
      for (const uno of [quien, hijo, nieto]) {
        await esperar(async () => !(await estaVivo(uno)), { descripcion: `que termine PID ${uno.pid}` });
      }
      assert.equal(await matarArbol(quien), false);
      assert.equal(await matarSolo(quien), false);
      assert.equal(await estaVivo(ajeno), true);
    } finally {
      await terminar(ajeno);
      if (raiz) await matarArbol(raiz);
      await limpiarVigilados();
      await borrarEstado(estado);
    }
  });
}

test('con el cierre de verdad no se cierra a un ajeno que tiene ahora el PID', async () => {
  const ajeno = durmiente();
  try {
    const real = await buscarProceso(ajeno);
    const corrido = { ...real, inicioMs: real.inicioMs + (esWindows() ? 1 : 2001) };
    const deLista = await identidadDeLista(process.platform, corrido);
    assert.equal(deLista.inicioMs, corrido.inicioMs);
    const deArchivo = await identidadDeArchivo(ajeno.pid, real.inicioMs - margenDe(process.platform) - 1);
    for (const identidad of [deLista, deArchivo]) {
      assert.equal(await matarSolo(identidad), false);
      assert.equal(await matarArbol(identidad), false);
      vigilar(identidad);
      await limpiarVigilados();
    }
    await dormir(300);
    assert.equal(await estaVivo(ajeno), true);
    assert.equal(await estaVivo(real), true);
  } finally {
    await terminar(ajeno);
  }
});

test('leerPid espera un PID valido, y su identidad sirve hasta que el proceso termina', async () => {
  const estado = await crearEstado();
  const archivo = path.join(estado, 'pid');
  let hijo = null;
  try {
    let leido = false;
    const lectura = leerPid(archivo).then((identidad) => {
      leido = true;
      return identidad;
    });
    // Mas que el intervalo con que lo mira.
    await dormir(250);
    assert.equal(leido, false, 'sin archivo');
    for (const texto of ['', '\n', 'abc', '0', '-5', '1.5', '2147483648', '12 34']) {
      await fsp.writeFile(archivo, texto);
      await dormir(250);
      assert.equal(leido, false, `con ${JSON.stringify(texto)}`);
    }
    hijo = spawn(process.execPath, ['-e', ESCRIBE_PID, archivo], { stdio: 'ignore', windowsHide: true });
    const identidad = await lectura;
    assert.equal(identidad.pid, hijo.pid);
    assert.equal(await estaVivo(identidad), true);
    assert.equal(await matarSolo(identidad), true);
    await esperar(async () => !(await estaVivo(identidad)), { descripcion: 'que el proceso termine' });
    assert.equal(await matarSolo(identidad), false);
  } finally {
    if (hijo) await terminar(hijo);
    await borrarEstado(estado);
  }
});

test('cerrarDeArchivo no espera si no hay un PID escrito', async () => {
  const estado = await crearEstado();
  const archivo = path.join(estado, 'pid');
  try {
    await conSistema(process.platform, {}, async (anotado) => {
      await cerrarDeArchivo(archivo);
      for (const texto of ['', '\n', 'abc', '0']) {
        await fsp.writeFile(archivo, texto);
        await cerrarDeArchivo(archivo);
      }
      assert.equal(anotado.listados, 0);
      assert.deepEqual(anotado.errores, []);
    });
  } finally {
    await borrarEstado(estado);
  }
});

test('cerrarDeArchivo avisa, sin lanzar, si no puede leer el archivo', async () => {
  const estado = await crearEstado();
  try {
    // Una carpeta existe, pero no se lee como archivo.
    await fsp.mkdir(path.join(estado, 'pid'));
    await conSistema(process.platform, {}, async ({ cierres, errores }) => {
      await cerrarDeArchivo(path.join(estado, 'pid'));
      assert.deepEqual(cierres, []);
      assert.equal(errores.length, 1);
      assert.match(errores[0], /^puede haber quedado vivo: el que escribio su PID en pid: EISDIR/);
    });
  } finally {
    await borrarEstado(estado);
  }
});

test('cerrarDeArchivo cierra el arbol del que escribio su PID; si falla el listado, queda vigilado', async () => {
  const estado = await crearEstado();
  const archivo = path.join(estado, 'pid');
  const visto = (INICIO + 200) / 1000;
  const suyos = [RAIZ_FALSA, HIJO, NIETO];
  try {
    await fsp.writeFile(archivo, String(RAIZ_FALSA));
    await fsp.utimes(archivo, visto, visto);
    for (const plataforma of SISTEMAS) {
      const opciones = { lista: arbolFalso(), enUso: () => true };
      await conSistema(plataforma, opciones, async ({ cierres }) => {
        await cerrarDeArchivo(archivo);
        assert.deepEqual(cierres.sort(), suyos, plataforma);
        await limpiarVigilados();
      });
      // Los tres intentos de listar, y cada uno reintenta una vez por su cuenta.
      await conSistema(plataforma, { ...opciones, falla: 6 }, async ({ cierres, errores }) => {
        await cerrarDeArchivo(archivo);
        assert.deepEqual(cierres, [], plataforma);
        assert.equal(errores.length, 1, plataforma);
        await limpiarVigilados();
        assert.deepEqual(cierres.sort(), suyos, plataforma);
      });
    }
  } finally {
    await borrarEstado(estado);
  }
});

test('leerPid redondea la fecha del archivo al milisegundo', async () => {
  const original = fsp.stat;
  try {
    // En Linux la fecha vuelve asi: con decimales que no son exactos.
    for (const mtimeMs of [INICIO - 0.25, INICIO + 0.25]) {
      fsp.stat = async () => ({ mtimeMs });
      assert.equal((await identidadDeArchivo(RAIZ_FALSA)).vistoMs, INICIO);
    }
  } finally {
    fsp.stat = original;
  }
});

test('buscarPorComando exige una carpeta de crearEstado() y que haya uno solo', async () => {
  const estado = await crearEstado();
  const inventada = path.join(path.dirname(estado), 'procesos-prueba-abc123');
  let hijo = null;
  try {
    await conSistema(process.platform, { lista: arbolFalso() }, async (anotado) => {
      for (const texto of ['', 'node', path.dirname(estado), inventada]) {
        await assert.rejects(
          buscarPorComando(texto),
          { name: 'TypeError', message: 'el texto debe incluir una carpeta de crearEstado()' },
          texto,
        );
      }
      assert.equal(anotado.listados, 0);
    });
    const lista = [
      inventado(HIJO, 1, INICIO, `uno ${estado}`),
      inventado(NIETO, 1, INICIO, `dos ${estado} -x`),
      ...arbolFalso().slice(3),
    ];
    await conSistema(process.platform, { lista }, async () => {
      await assert.rejects(
        buscarPorComando(estado),
        new RegExp(`PID ${HIJO} \\(uno\\), PID ${NIETO} \\(dos\\)`),
      );
      assert.equal((await buscarPorComando(`${estado} -x`)).pid, NIETO);
      assert.equal(await buscarPorComando(`${estado} -y`), null);
    });
    hijo = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', estado], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const identidad = await buscarPorComando(estado);
    assert.equal(identidad?.pid, hijo.pid);
    assert.equal(await matarSolo(identidad), true);
  } finally {
    if (hijo) await terminar(hijo);
    await borrarEstado(estado);
  }
});

test('arrancarJob: el job que devuelve vale como identidad de su ayudante', async () => {
  const falso = { pid: RAIZ_FALSA };
  const opciones = {};
  let recibidas = null;
  // La hora es la del lanzamiento, no la de cuando estuvo listo.
  const iniciar = async (valor) => {
    recibidas = valor;
    await dormir(100);
    return falso;
  };
  const antesMs = Date.now();
  assert.equal(await arrancarJob(opciones, iniciar), falso);
  assert.equal(recibidas, opciones);
  const con = (inicioMs) => ({ lista: [inventado(RAIZ_FALSA, 1, inicioMs), ...laPrueba()], enUso: () => true });
  await conSistema('win32', con(antesMs), async ({ cierres }) => {
    assert.equal(await estaVivo(falso), true);
    assert.equal((await buscarProceso(falso)).pid, RAIZ_FALSA);
    vigilar(falso);
    await limpiarVigilados();
    assert.deepEqual(cierres, [RAIZ_FALSA]);
  });
  await comprobarQueNoEsNadie('win32', con(antesMs + 90), falso, 'otro proceso');
  assert.equal(await arrancarJob({}, async () => null), null);
});

test('arrancarJob de verdad', { skip: !esWindows() && 'solo Windows' }, async () => {
  const job = await arrancarJob();
  try {
    assert.ok(job, 'arrancarJob devolvio null');
    assert.equal(await estaVivo(job), true);
    assert.equal((await buscarProceso(job)).pid, job.pid);
  } finally {
    await job?.descartar();
  }
  assert.equal(await estaVivo(job), false);
});

test('ejecutarArchivo cierra a su hijo con su arbol cuando vence su limite', async () => {
  const estado = await crearEstado();
  try {
    const nodo = await escribirScript(estado, 'nodo.mjs', NODO_DEL_ARBOL);
    const corrida = ejecutarArchivo(nodo, [estado, '1'], { limiteMs: 3000 });
    const padre = vigilar(await leerPid(path.join(estado, 'pid-1')));
    const hijo = vigilar(await leerPid(path.join(estado, 'pid-0')));
    const { codigo, pid } = await corrida;
    assert.equal(codigo, -2);
    assert.equal(pid, padre.pid);
    for (const uno of [padre, hijo]) {
      await esperar(async () => !(await estaVivo(uno)), { descripcion: `que termine PID ${uno.pid}` });
    }
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
});
