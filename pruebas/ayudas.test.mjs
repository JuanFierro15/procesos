// Pruebas de estaVivo en pruebas/ayudas.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import {
  buscarProceso,
  durmiente,
  esperarCierre,
  estaVivo,
  listarConReintento,
  matarSolo,
} from './ayudas.mjs';
import { cerrarProceso } from '../lib/procesos.mjs';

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

async function cerrarDurmiente(hijo, salida) {
  if (!Number.isInteger(hijo.pid) || hijo.pid <= 0) return;
  if (hijo.exitCode !== null || hijo.signalCode !== null) return;
  await matarSolo(hijo.pid);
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
        assert.equal(await estaVivo(424242), true);
        assert.equal(await estaVivo(424242, null), true);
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
        assert.equal(await estaVivo(424242), false);
        assert.equal(await estaVivo(424242, null), false);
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
        assert.equal(await estaVivo(424242), true);
        assert.equal(await estaVivo(424242, null), true);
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
        await assert.rejects(estaVivo(424242), (error) => error === esperado);
        await assert.rejects(
          estaVivo(424242, null),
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
  assert.equal(await estaVivo(process.pid), true);
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    assert.ok(Number.isInteger(hijo.pid) && hijo.pid > 0, 'el durmiente debe tener PID');
    assert.equal(await estaVivo(hijo.pid), true);
    await cerrarProceso(hijo.pid);
    await esperarCierre(salida, {
      limiteMs: 30000,
      descripcion: 'que el durmiente termine',
    });
    assert.equal(await estaVivo(hijo.pid), false);
    assert.equal(await estaVivo(hijo.pid), false);
  } finally {
    await cerrarDurmiente(hijo, salida);
  }
});

test('C3: con inicioMs numerico lista procesos y compara con mismoInicio', async () => {
  const hijo = durmiente();
  const salida = new Promise((resolver) => {
    hijo.once('exit', (codigo, senal) => resolver({ codigo, senal }));
  });
  try {
    assert.ok(Number.isInteger(hijo.pid) && hijo.pid > 0, 'el durmiente debe tener PID');
    const proceso = await buscarProceso(hijo.pid);
    assert.ok(proceso, 'el durmiente debe aparecer en la lista de procesos');
    assert.equal(await estaVivo(hijo.pid, proceso.inicioMs), true);
    assert.equal(await estaVivo(hijo.pid, proceso.inicioMs + 2000), true);
    assert.equal(await estaVivo(hijo.pid, proceso.inicioMs + 2001), false);
    assert.equal(await estaVivo(hijo.pid, proceso.inicioMs + 60000), false);
  } finally {
    await cerrarDurmiente(hijo, salida);
  }
});

test('C3: con inicioMs numerico llama a listarProcesos', async () => {
  await conListaProhibida(async () => {
    await assert.rejects(
      estaVivo(process.pid, Date.now()),
      /listarProcesos no deberia llamarse/,
    );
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
          assert.equal(await estaVivo(pid), false, `PID ${pid}`);
          assert.equal(await estaVivo(pid, null), false, `PID ${pid} con null`);
        }
      });
    },
  );
  assert.deepEqual(llamadas, []);
});
