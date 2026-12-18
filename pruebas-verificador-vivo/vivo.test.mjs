// Pruebas del verificador para el bloque q1-prueba-intermitente (estaVivo).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { durmiente, estaVivo, esperarCierre, matarArbol, matarSolo } from '../pruebas/ayudas.mjs';
import { cerrarProceso } from '../lib/procesos.mjs';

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
      assert.equal(await estaVivo(987654), true);
      assert.equal(await estaVivo(987654, null), true);
      assert.equal(await estaVivo(987654, undefined), true);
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
      assert.equal(await estaVivo(555111), false);
      assert.equal(await estaVivo(555111), true);
      assert.equal(await estaVivo(555111, null), true);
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
      await assert.rejects(estaVivo(777333), (error) => error === esperado);
      await assert.rejects(estaVivo(777333, null), (error) => error === esperado);
    },
  );
});

test('V-C1: con inicioMs null el listado no se consulta (proceso inexistente)', async () => {
  // Un PID que no existe de verdad: si todavia lista procesos, la lista no lo
  // encuentra y daria false por una razon distinta a ESRCH. Con el kill real,
  // estaVivo debe dar false por ESRCH; con inicioMs numerico daria false por
  // la lista. Para distinguir, se prohibe el listado: si lo intenta, falla.
  await conEntornoFalso(
    (pid, senal) => {
      throw errorConCodigo('ESRCH');
    },
    async () => {
      assert.equal(await estaVivo(999999999), false);
    },
  );
});

test('V-C2: process.pid da true; durmiente vivo true, cerrado false dos veces', async () => {
  assert.equal(await estaVivo(process.pid), true);
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    await esperarCierre(new Promise((resolver) => hijo.once('spawn', resolver)), {
      limiteMs: 10000,
      descripcion: 'que el durmiente arranque',
    });
    assert.equal(await estaVivo(hijo.pid), true);
    await cerrarProceso(hijo.pid);
    await esperarCierre(salida, { limiteMs: 30000, descripcion: 'que el durmiente termine' });
    assert.equal(await estaVivo(hijo.pid), false);
    assert.equal(await estaVivo(hijo.pid), false);
  } finally {
    if (hijo.exitCode === null && hijo.signalCode === null) {
      await matarSolo(hijo.pid);
      await esperarCierre(salida, { limiteMs: 15000, descripcion: 'limpieza del durmiente' }).catch(
        () => {},
      );
    }
  }
});

test('V-C2: el PID de un proceso real externo (cmd de otro arbol) da true', async () => {
  // Un proceso vivo de esta misma suite: el propio node que corre las pruebas
  // ya se usa arriba; aqui un proceso hijo ajeno real a mano.
  const { spawn } = childProcess;
  const ajeno = spawn('cmd.exe', ['/c', 'ping', '-n', '5', '127.0.0.1'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    assert.equal(await estaVivo(ajeno.pid), true);
  } finally {
    await matarArbol(ajeno.pid);
  }
});

test('V-C3: con inicioMs numerico lista procesos y compara la hora de inicio', async () => {
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    const { buscarProceso } = await import('../pruebas/ayudas.mjs');
    const proceso = await buscarProceso(hijo.pid);
    assert.ok(proceso, 'el durmiente debe aparecer en la lista');
    assert.equal(await estaVivo(hijo.pid, proceso.inicioMs), true);
    assert.equal(await estaVivo(hijo.pid, proceso.inicioMs + 60000), false);
    assert.equal(await estaVivo(hijo.pid, proceso.inicioMs - 60000), false);
  } finally {
    if (hijo.exitCode === null && hijo.signalCode === null) {
      await matarSolo(hijo.pid);
      await esperarCierre(salida, { limiteMs: 15000, descripcion: 'limpieza del durmiente' }).catch(
        () => {},
      );
    }
  }
});

test('V-C3: con inicioMs numerico el listado se consulta (fallo del listado propaga)', async () => {
  await conEntornoFalso(
    () => true,
    async () => {
      await assert.rejects(
        estaVivo(process.pid, Date.now()),
        /listarProcesos no deberia llamarse/,
      );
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
        assert.equal(await estaVivo(pid), false, `PID ${pid}`);
        assert.equal(await estaVivo(pid, null), false, `PID ${pid} con null`);
        assert.equal(await estaVivo(pid, Date.now()), false, `PID ${pid} con inicioMs`);
      }
      assert.equal(await estaVivo('12345'), false, 'PID cadena');
      assert.equal(await estaVivo(Infinity), false, 'PID Infinity');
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
      assert.equal(await estaVivo(0), false);
      assert.equal(await estaVivo(-1), false);
    },
  );
  assert.deepEqual(recibidas, [], 'ningun kill con pid 0 o negativo');
});
