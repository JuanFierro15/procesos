// Pruebas del verificador para el bloque q1-prueba-intermitente (estaVivo y pidEnUso).

import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import {
  borrarEstado,
  buscarProceso,
  crearEstado,
  durmiente,
  estaVivo,
  esperarCierre,
  leerPid,
  matarArbol,
  matarSolo,
  pidEnUso,
} from '../pruebas/ayudas.mjs';

const require = createRequire(import.meta.url);
const childProcess = require('node:child_process');

// Reemplaza process.kill y el spawn del listado; ambos se restauran en finally.
async function conEntornoFalso(killFalso, prueba) {
  const killOriginal = process.kill;
  const spawnOriginal = childProcess.spawn;
  const intentosDeLista = [];
  childProcess.spawn = function spawnVigilado(programa, ...resto) {
    const nombre = String(programa).toLowerCase();
    if (nombre === 'powershell.exe' || nombre.endsWith('\\powershell.exe') || nombre === 'ps') {
      intentosDeLista.push(String(programa));
      throw new Error('listarProcesos no deberia llamarse');
    }
    return spawnOriginal.call(this, programa, ...resto);
  };
  process.kill = killFalso;
  syncBuiltinESMExports();
  try {
    return await prueba(intentosDeLista);
  } finally {
    process.kill = killOriginal;
    childProcess.spawn = spawnOriginal;
    syncBuiltinESMExports();
  }
}

// Corre la prueba con una lista que trae al proceso con su hora de inicio corrida.
async function conHoraCorrida(proceso, ms, prueba) {
  const original = childProcess.spawn;
  const inicioMs = proceso.inicioMs + ms;
  const salida =
    process.platform === 'win32'
      ? JSON.stringify([{ ...proceso, inicioMs }])
      : `${proceso.pid} ${proceso.ppid} ${new Date(inicioMs).toISOString()} ${proceso.comando}`;
  childProcess.spawn = (programa, argumentos, opciones) =>
    original(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', salida], opciones);
  syncBuiltinESMExports();
  try {
    return await prueba();
  } finally {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  }
}

function errorConCodigo(code, mensaje) {
  const error = new Error(mensaje || code);
  error.code = code;
  return error;
}

test('V-C1: sin inicioMs, kill(pid, 0) que no lanza da true sin listar procesos', async () => {
  const llamadas = [];
  await conEntornoFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      return true;
    },
    async (intentosDeLista) => {
      assert.equal(await pidEnUso(987654), true);
      assert.equal(await pidEnUso(987654, null), true);
      assert.equal(await pidEnUso(987654, undefined), true);
      assert.deepEqual(intentosDeLista, []);
    },
  );
  assert.deepEqual(llamadas, [
    [987654, 0],
    [987654, 0],
    [987654, 0],
  ]);
});

test('V-C1: ESRCH da false y EPERM da true, sin listar procesos', async () => {
  const llamadas = [];
  await conEntornoFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      throw errorConCodigo(llamadas.length === 1 ? 'ESRCH' : 'EPERM');
    },
    async (intentosDeLista) => {
      assert.equal(await pidEnUso(555111), false);
      assert.equal(await pidEnUso(555111), true);
      assert.equal(await pidEnUso(555111, null), true);
      assert.deepEqual(intentosDeLista, []);
    },
  );
  assert.deepEqual(llamadas, [
    [555111, 0],
    [555111, 0],
    [555111, 0],
  ]);
});

test('V-C1: otro codigo de error (EINVAL) se relanza tal cual', async () => {
  const esperado = errorConCodigo('EINVAL', 'argumento invalido');
  await conEntornoFalso(
    () => {
      throw esperado;
    },
    async () => {
      await assert.rejects(pidEnUso(777333), (error) => error === esperado);
      await assert.rejects(pidEnUso(777333, null), (error) => error === esperado);
    },
  );
});

test('V-C1: con inicioMs null el listado no se consulta (proceso inexistente)', async () => {
  // Con un kill falso que da ESRCH y el listado prohibido: si pidEnUso
  // listara procesos, el spawn vigilado lo haria fallar.
  await conEntornoFalso(
    (pid, senal) => {
      throw errorConCodigo('ESRCH');
    },
    async () => {
      assert.equal(await pidEnUso(999999999), false);
    },
  );
});

test('V-C2: process.pid da true; durmiente vivo true, cerrado false dos veces', async () => {
  assert.equal(await pidEnUso(process.pid), true);
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    await esperarCierre(new Promise((resolver) => hijo.once('spawn', resolver)), {
      limiteMs: 10000,
      descripcion: 'que el durmiente arranque',
    });
    assert.equal(await pidEnUso(hijo.pid), true);
    await matarArbol(hijo);
    await esperarCierre(salida, { limiteMs: 30000, descripcion: 'que el durmiente termine' });
    assert.equal(await pidEnUso(hijo.pid), false);
    assert.equal(await pidEnUso(hijo.pid), false);
  } finally {
    if (hijo.exitCode === null && hijo.signalCode === null) {
      await matarSolo(hijo);
      await esperarCierre(salida, { limiteMs: 15000, descripcion: 'limpieza del durmiente' }).catch(
        () => {},
      );
    }
  }
});

test('V-C2: el PID de un cmd real lanzado a mano da true', { skip: process.platform !== 'win32' && 'solo Windows' }, async () => {
  // Un proceso real lanzado a mano, fuera de la ayuda durmiente().
  const { spawn } = childProcess;
  const ajeno = spawn('cmd.exe', ['/c', 'ping', '-n', '5', '127.0.0.1'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    assert.equal(await pidEnUso(ajeno.pid), true);
  } finally {
    await matarArbol(ajeno);
  }
});

test('V-C3: una identidad lista procesos y compara la hora de inicio', async () => {
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    const proceso = await buscarProceso(hijo);
    assert.ok(proceso, 'el durmiente debe aparecer en la lista');
    const vivoSiCorre = (ms) => conHoraCorrida(proceso, ms, () => estaVivo(proceso));
    assert.equal(await estaVivo(proceso), true);
    assert.equal(await vivoSiCorre(0), true);
    assert.equal(await vivoSiCorre(60000), false);
    assert.equal(await vivoSiCorre(-60000), false);
  } finally {
    if (hijo.exitCode === null && hijo.signalCode === null) {
      await matarSolo(hijo);
      await esperarCierre(salida, { limiteMs: 15000, descripcion: 'limpieza del durmiente' }).catch(
        () => {},
      );
    }
  }
});

test('V-C3: con una identidad el listado se consulta (fallo del listado propaga)', async () => {
  const estado = await crearEstado();
  const archivo = path.join(estado, 'pid');
  await fsp.writeFile(archivo, String(process.pid));
  const identidad = await leerPid(archivo);
  await borrarEstado(estado);
  await conEntornoFalso(
    () => true,
    async () => {
      await assert.rejects(estaVivo(identidad), /listarProcesos no deberia llamarse/);
    },
  );
});

test('V-C4: 0, -1, 1.5 y NaN devuelven false sin senalar ni listar', async () => {
  const llamadas = [];
  await conEntornoFalso(
    (pid, senal) => {
      llamadas.push([pid, senal]);
      return true;
    },
    async (intentosDeLista) => {
      for (const pid of [0, -1, 1.5, NaN]) {
        assert.equal(await pidEnUso(pid), false, `PID ${pid}`);
        assert.equal(await pidEnUso(pid, null), false, `PID ${pid} con null`);
        await assert.rejects(
          estaVivo({ pid, inicioMs: Date.now() }),
          { name: 'TypeError', message: /^se espera un ChildProcess, una identidad/ },
          `PID ${pid} con inicioMs`,
        );
      }
      assert.equal(await pidEnUso('12345'), false, 'PID cadena');
      assert.equal(await pidEnUso(Infinity), false, 'PID Infinity');
      assert.deepEqual(intentosDeLista, []);
    },
  );
  assert.deepEqual(llamadas, []);
});

test('V-C4: el PID 0 no recibe senal aunque kill falso la registraria', async () => {
  const recibidas = [];
  await conEntornoFalso(
    (pid, senal) => {
      recibidas.push(pid);
      return true;
    },
    async () => {
      assert.equal(await pidEnUso(0), false);
      assert.equal(await pidEnUso(-1), false);
    },
  );
  assert.deepEqual(recibidas, [], 'ningun kill con pid 0 o negativo');
});
