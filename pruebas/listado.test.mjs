// Una lista de procesos vacia es un error: listado, reintento y lo que hacen
// huerfanos.mjs y con-limite.mjs cuando falla.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fsp } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import {
  SCRIPT_WINDOWS,
  consultarProcesos,
  ejecutar,
  esWindows,
  iniciarObservador,
  listarProcesos,
  normalizarLista,
} from '../lib/procesos.mjs';
import {
  CON_LIMITE,
  HUERFANOS,
  RAIZ,
  borrarEstado,
  crearEstado,
  durmienteVigilado,
  ejecutarArchivo,
  entorno,
  escribirRegistroFalso,
  esperar,
  estaVivo,
  leerPid,
  limpiarVigilados,
  matarArbol,
  registrosDe,
  vigilar,
} from './ayudas.mjs';

const SOLO_WINDOWS = { skip: !esWindows() && 'solo Windows', timeout: 120000 };
const VACIA = /la lista de procesos salio vacia/;
const ERROR_VACIA = { message: 'la lista de procesos salio vacia' };

afterEach(limpiarVigilados);

async function conEstado(accion) {
  const estado = await crearEstado();
  try {
    await accion(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

async function conPlataforma(plataforma, accion) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...original, value: plataforma });
  try {
    await accion();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

// Consulta falsa: cada paso es la salida (texto) o el error de un intento, y lo
// que tarda. Anota los limites que recibio.
function guion(...pasos) {
  let ahoraMs = 1000;
  const limites = [];
  return {
    limites,
    opciones: {
      ahora: () => ahoraMs,
      async consultar(limiteMs) {
        const paso = pasos[limites.length];
        limites.push(limiteMs);
        assert.ok(paso, 'hubo una consulta de mas');
        ahoraMs += paso.tarda || 0;
        if (paso.error) throw paso.error;
        return paso.salida;
      },
    },
  };
}

const SANA = {
  win32: JSON.stringify([{ pid: 7, ppid: 1, nombre: 'a.exe', comando: 'a', inicioMs: 5 }]),
  linux: '    7     1 Thu Dec 24 10:00:00 2026 /bin/a --b\n',
};

for (const plataforma of ['win32', 'linux']) {
  test(`C1: en ${plataforma}, una lista vacia dos veces es un error que lo dice`, async () => {
    await conPlataforma(plataforma, async () => {
      for (const salida of ['', ' \r\n ', '[]', '[{"nombre":"sin pid"}]']) {
        const { limites, opciones } = guion({ salida }, { salida });
        await assert.rejects(listarProcesos(opciones), ERROR_VACIA, JSON.stringify(salida));
        assert.equal(limites.length, 2);
      }
    });
  });

  test(`C2 y C3: en ${plataforma}, tras una lista vacia el reintento devuelve la suya con 10 s de limite`, async () => {
    await conPlataforma(plataforma, async () => {
      const { limites, opciones } = guion({ salida: '[]' }, { salida: SANA[plataforma] });
      const lista = await listarProcesos(opciones);
      assert.deepEqual(lista.map((proceso) => proceso.pid), [7]);
      assert.deepEqual(limites, [30000, 10000]);
    });
  });
}

test('C2: con el reloj real, una falla que tardo mas de 5 s no se reintenta', async () => {
  let consultas = 0;
  const consultar = async () => {
    consultas += 1;
    await new Promise((seguir) => setTimeout(seguir, 5200));
    throw new Error('falla lenta');
  };
  await assert.rejects(listarProcesos({ consultar }), /^Error: falla lenta$/);
  assert.equal(consultas, 1);
});

test('C2: si la primera consulta sale bien no hay otra', async () => {
  const { limites, opciones } = guion({ salida: SANA[process.platform] || SANA.linux });
  assert.equal((await listarProcesos(opciones)).length, 1);
  assert.deepEqual(limites, [30000]);
});

test('C2: si los dos intentos fallan, el error es el del reintento y no hay un tercero', async () => {
  const { limites, opciones } = guion({ error: new Error('primero') }, { error: new Error('segundo') });
  await assert.rejects(listarProcesos(opciones), { message: 'segundo' });
  assert.equal(limites.length, 2);
});

test('C2: una salida que no es JSON se reintenta', SOLO_WINDOWS, async () => {
  const { limites, opciones } = guion({ salida: '{roto' }, { salida: SANA.win32 });
  assert.equal((await listarProcesos(opciones)).length, 1);
  assert.equal(limites.length, 2);
});

test('C2: un programa que no arranca se reintenta', async () => {
  let error = null;
  await ejecutar('programa-que-no-existe', []).catch((causa) => {
    error = causa;
  });
  assert.equal(error.code, 'ENOENT');
  const { limites, opciones } = guion({ error }, { salida: SANA[process.platform] || SANA.linux });
  assert.equal((await listarProcesos(opciones)).length, 1);
  assert.equal(limites.length, 2);
});

test('C2: a los 4999 ms se reintenta y a los 5000 ya no', async () => {
  const sana = { salida: SANA[process.platform] || SANA.linux };
  const antes = guion({ error: new Error('lenta'), tarda: 4999 }, sana);
  assert.equal((await listarProcesos(antes.opciones)).length, 1);

  const justo = guion({ error: new Error('lenta'), tarda: 5000 }, sana);
  await assert.rejects(listarProcesos(justo.opciones), { message: 'lenta' });
  assert.equal(justo.limites.length, 1);

  const vacia = guion({ salida: '[]', tarda: 5000 }, sana);
  await assert.rejects(listarProcesos(vacia.opciones), ERROR_VACIA);
  assert.equal(vacia.limites.length, 1);
});

test('C2 y C4: la consulta que no responde a tiempo no se reintenta y trae todo el stderr', async () => {
  const script = "console.error('uno'); console.error('dos'); setInterval(() => {}, 1000)";
  let error = null;
  await ejecutar(process.execPath, ['-e', script], { limiteMs: 3000 }).catch((causa) => {
    error = causa;
  });
  assert.match(error.message, /no respondio a tiempo: uno\r?\ndos$/);

  // Aunque el reloj diga que fue rapida.
  const { limites, opciones } = guion({ error }, { salida: SANA[process.platform] || SANA.linux });
  await assert.rejects(listarProcesos(opciones), (causa) => causa === error);
  assert.equal(limites.length, 1);
});

test('C3: la consulta real respeta el limite que recibe', async () => {
  await assert.rejects(consultarProcesos(1), /no respondio a tiempo: sin stderr$/);
});

test('C4: el error de codigo trae todas las lineas del stderr, o dice que no hubo', async () => {
  const conErrores = "console.error('uno'); console.error(''); console.error('dos'); process.exitCode = 3";
  await assert.rejects(
    ejecutar(process.execPath, ['-e', conErrores]),
    /termino con codigo 3: uno\r?\n\r?\ndos$/,
  );
  await assert.rejects(
    ejecutar(process.execPath, ['-e', 'process.exitCode = 4']),
    /termino con codigo 4: sin stderr$/,
  );
});

// Corre el script real de Windows, precedido de lo que diga `antes`.
function correrScript(antes = '') {
  return ejecutar('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `${antes}\n${SCRIPT_WINDOWS}`,
  ]);
}

test('C5: si Get-CimInstance falla, el script termina con 1 y su mensaje en stderr', SOLO_WINDOWS, async () => {
  // La ultima ya entrego un proceso sano: una lista a medias tampoco vale.
  const uno = "[pscustomobject]@{ ProcessId = 7; ParentProcessId = 1; Name = 'a'; CreationDate = Get-Date }";
  for (const falla of ["throw 'cim roto'", "Write-Error 'cim roto'", `${uno}; Write-Error 'cim roto'`]) {
    await assert.rejects(
      correrScript(`function Get-CimInstance { [CmdletBinding()] param($Clase) ${falla} }`),
      /termino con codigo 1: .*cim roto/,
      falla,
    );
  }
});

test('C6: un proceso con campos vacios no tumba el listado', SOLO_WINDOWS, async () => {
  const salida = await correrScript(`function Get-CimInstance {
  [CmdletBinding()] param($Clase)
  $f = [datetime]'2026-01-02T03:04:05Z'
  [pscustomobject]@{ ProcessId = 11; ParentProcessId = 1; Name = 'a.exe'; CommandLine = 'a 1'; CreationDate = $f }
  [pscustomobject]@{ ProcessId = 12; ParentProcessId = 1; Name = 'b.exe'; CommandLine = 'b 1'; CreationDate = $null }
  [pscustomobject]@{ ProcessId = 13; ParentProcessId = 1; Name = $null; CommandLine = $null; CreationDate = $f }
  [pscustomobject]@{ ProcessId = 14; ParentProcessId = 11; Name = 'd.exe'; CommandLine = 'd 1'; CreationDate = $f }
}`);
  const inicioMs = Date.parse('2026-01-02T03:04:05Z');
  assert.deepEqual(normalizarLista(salida), [
    { pid: 11, ppid: 1, nombre: 'a.exe', comando: 'a 1', inicioMs },
    { pid: 13, ppid: 1, nombre: '', comando: '', inicioMs },
    { pid: 14, ppid: 11, nombre: 'd.exe', comando: 'd 1', inicioMs },
  ]);
});

test('C6: el script real lista bien mientras nacen y mueren procesos', SOLO_WINDOWS, async () => {
  let seguir = true;
  const nacerYMorir = async () => {
    while (seguir) {
      await new Promise((resolver) => {
        const hijo = spawn('cmd.exe', ['/c', 'exit'], { stdio: 'ignore', windowsHide: true });
        hijo.on('error', resolver);
        hijo.on('close', resolver);
      });
    }
  };
  const ruido = [nacerYMorir(), nacerYMorir()];
  try {
    for (let vuelta = 0; vuelta < 5; vuelta++) {
      const lista = normalizarLista(await correrScript());
      const propio = lista.find((proceso) => proceso.pid === process.pid);
      assert.ok(propio, `vuelta ${vuelta}`);
      assert.notEqual(propio.comando, '');
    }
  } finally {
    seguir = false;
    await Promise.all(ruido);
  }
});

// Un registro cuyo con-limite ya no existe.
function registroAbandonado(estado, pid, descendientes = []) {
  return escribirRegistroFalso(estado, { version: 2, pid, inicioMs: 1, comando: 'viejo', etiqueta: 'prueba', descendientes });
}

function cerrarHuerfanos(estado, listado = '') {
  return ejecutarArchivo(HUERFANOS, ['--cerrar'], {
    env: entorno(estado, { PROCESOS_PRUEBA_LISTADO: listado }),
  });
}

test('C7: con el listado vacio dos veces --cerrar no cierra ni borra nada; con la lista de vuelta, si', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const vivo = await durmienteVigilado();
    await registroAbandonado(estado, 2147483999, [vivo]);

    const sinLista = await cerrarHuerfanos(estado, 'vacia,vacia');
    assert.equal(sinLista.codigo, 0);
    assert.equal(sinLista.salida, 'cerrados: 0\n');
    assert.match(sinLista.errores, VACIA);
    assert.equal(await estaVivo(vivo), true);
    assert.equal((await registrosDe(estado)).length, 1);

    const conLista = await cerrarHuerfanos(estado);
    assert.equal(conLista.codigo, 0);
    assert.equal(conLista.salida, 'cerrados: 1\n');
    assert.equal(conLista.errores, '');
    assert.equal(await estaVivo(vivo), false);
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

test('C8: con el listado vacio no se borra el registro de un con-limite vivo', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const conLimite = spawn(
      process.execPath,
      [CON_LIMITE, '--minutos', '2', '--', process.execPath, '-e', 'setInterval(()=>{},1000)'],
      { env: entorno(estado), stdio: 'ignore', windowsHide: true },
    );
    vigilar(conLimite);
    const cierre = new Promise((resolver) => conLimite.on('close', resolver));
    try {
      await esperar(async () => (await registrosDe(estado)).length === 1, { descripcion: 'el registro' });
      const resultado = await cerrarHuerfanos(estado, 'vacia,vacia');
      assert.equal(resultado.salida, 'cerrados: 0\n');
      assert.match(resultado.errores, VACIA);
      const registros = await registrosDe(estado);
      assert.deepEqual(registros.map((registro) => registro.datos.pid), [conLimite.pid]);
    } finally {
      await matarArbol(conLimite);
      await cierre;
    }
  });
});

test('C9: si el listado falla una vez, --cerrar cierra y limpia sin avisar', { timeout: 120000 }, async () => {
  for (const listado of ['vacia', 'falla', 'bien,falla']) {
    await conEstado(async (estado) => {
      const vivo = await durmienteVigilado();
      await registroAbandonado(estado, 2147483999, [vivo]);
      const resultado = await cerrarHuerfanos(estado, listado);
      assert.equal(resultado.codigo, 0);
      assert.equal(resultado.salida, 'cerrados: 1\n', listado);
      assert.equal(resultado.errores, '', listado);
      assert.equal(await estaVivo(vivo), false);
      assert.equal((await registrosDe(estado)).length, 0);
    });
  }
});

function conLimiteCon(estado, listado, argumentos) {
  return ejecutarArchivo(CON_LIMITE, argumentos, {
    env: entorno(estado, { PROCESOS_PRUEBA_LISTADO: listado }),
  });
}

test('C9: si el listado falla una vez, con-limite termina con su codigo, sin aviso ni registro', { timeout: 120000 }, async () => {
  // Al arrancar y al terminar.
  for (const listado of ['falla,bien', 'bien,vacia']) {
    await conEstado(async (estado) => {
      const resultado = await conLimiteCon(estado, listado, ['--', process.execPath, '-e', 'process.exit(3)']);
      assert.equal(resultado.codigo, 3, listado);
      assert.equal(resultado.errores, '', listado);
      assert.equal((await registrosDe(estado)).length, 0, listado);
    });
  }
});

test('C10: si falla el listado de despues de cerrar no se borra ningun registro; el siguiente --cerrar los borra', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const vivo = await durmienteVigilado();
    await registroAbandonado(estado, 2147483998);
    await registroAbandonado(estado, 2147483999, [vivo]);

    // En Linux y macOS se pide otra lista justo antes de cerrar.
    const resultado = await cerrarHuerfanos(estado, esWindows() ? 'bien,falla,falla' : 'bien,bien,falla,falla');
    assert.equal(resultado.codigo, 0);
    assert.equal(resultado.salida, 'cerrados: 1\n');
    assert.match(
      resultado.errores,
      /^no se pudo listar procesos despues de cerrar; los registros quedan: .*codigo 1: falla simulada\r?\nsegunda linea\r?\n$/,
    );
    assert.equal(await estaVivo(vivo), false);
    assert.equal((await registrosDe(estado)).length, 2);

    const siguiente = await cerrarHuerfanos(estado);
    assert.equal(siguiente.salida, 'cerrados: 0\n');
    assert.equal(siguiente.errores, '');
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

test('C11: sin huerfanos, --cerrar borra los abandonados con un solo listado', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    await registroAbandonado(estado, 2147483999);
    // Un segundo listado fallaria y dejaria el registro.
    const resultado = await cerrarHuerfanos(estado, 'bien,falla,falla');
    assert.equal(resultado.salida, 'cerrados: 0\n');
    assert.equal(resultado.errores, '');
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

test('C12: con el listado final fallando dos veces, con-limite cierra el comando, conserva el registro y sale con su codigo', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const archivoPid = path.join(estado, 'comando.pid');
    const script = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)";
    const inicio = Date.now();
    const resultado = await conLimiteCon(estado, 'bien,vacia,falla', [
      '--minutos', '0.05', '--', process.execPath, '-e', script, archivoPid,
    ]);
    const tardo = Date.now() - inicio;
    const comando = await leerPid(archivoPid);
    vigilar(comando);
    assert.equal(resultado.codigo, 124, resultado.errores);
    assert.match(resultado.errores, /no se pudo listar procesos: .*codigo 1: falla simulada/);
    assert.match(resultado.errores, /el registro queda para huerfanos\.mjs/);
    assert.ok(tardo < 30000, `tardo ${tardo} ms`);
    await esperar(async () => !(await estaVivo(comando)), { limiteMs: 10000, descripcion: 'que muera el comando' });
    assert.equal((await registrosDe(estado)).length, 1);
  });
  await conEstado(async (estado) => {
    const resultado = await conLimiteCon(estado, 'bien,vacia,vacia', ['--', process.execPath, '-e', 'process.exit(3)']);
    assert.equal(resultado.codigo, 3, resultado.errores);
    assert.equal((await registrosDe(estado)).length, 1);
  });
});

test('PROCESOS_PRUEBA_LISTADO: un valor desconocido es un error que lo nombra, aunque no sea el primero', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const archivo = await registroAbandonado(estado, 2147483999);
    for (const listado of ['rara', 'bien,rara']) {
      const resultado = await cerrarHuerfanos(estado, listado);
      assert.match(resultado.errores, /PROCESOS_PRUEBA_LISTADO: valor desconocido "rara"/);
      assert.ok(await fsp.stat(archivo));
    }
  });
});

test('PROCESOS_PRUEBA_LISTADO: solo espacios es como no ponerla', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    await registroAbandonado(estado, 2147483999);
    const resultado = await cerrarHuerfanos(estado, '  ');
    assert.equal(resultado.errores, '');
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

// En Windows el observador usa listarProcesos solo si se cae su PowerShell.
test('PROCESOS_PRUEBA_LISTADO: el observador que usa listarProcesos no gasta los pasos', { timeout: 60000 }, async () => {
  const original = childProcess.spawn;
  childProcess.spawn = (programa, argumentos, ...resto) => {
    if (!argumentos.some((uno) => uno.includes('ReadLine'))) return original(programa, argumentos, ...resto);
    const caido = Object.assign(new EventEmitter(), { kill() {} });
    caido.stdin = Object.assign(new EventEmitter(), { write() {} });
    for (const salida of ['stdout', 'stderr']) caido[salida] = Object.assign(new EventEmitter(), { setEncoding() {} });
    setImmediate(() => caido.emit('close'));
    return caido;
  };
  syncBuiltinESMExports();
  process.env.PROCESOS_PRUEBA_LISTADO = 'falla';
  let observador = null;
  try {
    // Se consulta con el observador activo: que su lista llegue no dice nada, porque
    // el reintento taparia la falla.
    const consulta = await new Promise((resolver, rechazar) => {
      observador = iniciarObservador({
        onLista: () => resolver(consultarProcesos(30000).catch((error) => error)),
        onAviso: rechazar,
      });
    });
    assert.match(String(consulta), /falla simulada/);
  } finally {
    observador?.detener();
    delete process.env.PROCESOS_PRUEBA_LISTADO;
    childProcess.spawn = original;
    syncBuiltinESMExports();
  }
});

test('C14: el README describe la lista vacia, el reintento y la variable de prueba', async () => {
  const texto = (await fsp.readFile(path.join(RAIZ, 'README.md'), 'utf8')).replace(/\s+/g, ' ');
  assert.match(texto, /una lista de procesos vacía es un error/);
  assert.match(texto, /menos de 5 s, se reintenta una sola vez/);
  assert.match(texto, /límite de 30 s y el reintento, de 10 s/);
  assert.match(texto, /Si falla un listado.*no borra ningún registro/);
  assert.match(texto, /`PROCESOS_PRUEBA_LISTADO`: solo para pruebas/);
  assert.match(texto, /termina en 30 s como máximo/);
  assert.doesNotMatch(texto, /solo se prueba de forma simulada/);
});
