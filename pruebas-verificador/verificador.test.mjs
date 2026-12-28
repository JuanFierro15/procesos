// Pruebas del verificador para el bloque o4-con-limite.
// No modifican nada fuera de esta carpeta.

import { spawn } from 'node:child_process';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  HUERFANOS,
  RAIZ,
  borrarEstado,
  crearEstado,
  durmiente,
  ejecutarArchivo,
  escribirRegistroFalso,
  escribirScript,
  esperar,
  estaVivo,
  leerPid,
  limpiarVigilados,
  matarSolo,
  procesos,
  registrosDe,
  vigilar,
  vigilarProceso,
} from '../pruebas/ayudas.mjs';
import { elegirHuerfanos } from '../lib/procesos.mjs';

const USO =
  'uso: node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] [--turno <turno>[,<turno>] [--espera <min>]] -- <comando> [args...]';

const NIETO = 'setInterval(() => {}, 1000);\n';

// Intermediario que lanza un nieto independiente y muere casi enseguida. Deja el PID
// tambien en un archivo: cuando la prueba lo mira, ya no cuelga de nadie vivo.
const INTERMEDIARIO_RAPIDO = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
writeFileSync(new URL(nieto.pid + '.pid', import.meta.url), String(nieto.pid));
nieto.unref();
process.stdout.write(String(nieto.pid) + '\\n');
setTimeout(() => process.exit(0), 300);
`;

const LANZA = `
import { spawn } from 'node:child_process';
const hijo = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'inherit', windowsHide: true });
hijo.on('exit', (codigo) => process.exit(codigo ?? 0));
`;

const DUERME_E_HIJO = `
import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
setInterval(() => {}, 1000);
`;

function proceso(pid, ppid, inicioMs, nombre = 'node.exe', comando = `comando ${pid}`) {
  return { pid, ppid, nombre, comando, inicioMs };
}

async function conEstado(prueba) {
  const estado = await crearEstado();
  try {
    await prueba(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

after(async () => {
  await limpiarVigilados();
});

test('V-C1: sin -- sale con 2 y el mensaje de uso exacto', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const resultado = await ejecutarArchivo(CON_LIMITE, ['--minutos', '2'], { env: {
      ...process.env,
      PROCESOS_ESTADO: estado,
      PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
    } });
    assert.equal(resultado.codigo, 2);
    assert.equal(resultado.errores.trim(), USO);
  });
});

test('V-C1: con varios argumentos el segundo y el ultimo llegan intactos y sin shell', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const resultado = await ejecutarArchivo(
      CON_LIMITE,
      [
        '--',
        process.execPath,
        '-p',
        "process.argv.slice(1).join('|')",
        'segundo arg',
        'ultimo-arg',
      ],
      {
        env: {
          ...process.env,
          PROCESOS_ESTADO: estado,
          PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
        },
      },
    );
    assert.equal(resultado.codigo, 0, resultado.errores);
    assert.ok(resultado.salida.includes('segundo arg|ultimo-arg'), resultado.salida);
  });
});

test('V-C1/C4: --minutos 0.03 sin --log avisa en los errores, sale 124 y borra el registro', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const resultado = await ejecutarArchivo(
      CON_LIMITE,
      ['--minutos', '0.03', '--', process.execPath, '-e', 'setInterval(()=>{},1000)'],
      {
        env: {
          ...process.env,
          PROCESOS_ESTADO: estado,
          PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
        },
      },
    );
    assert.equal(resultado.codigo, 124, resultado.errores);
    assert.ok(
      resultado.errores.includes('[con-limite] tiempo agotado tras 0.03 min'),
      resultado.errores,
    );
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

test('V-C2/C3: intermediario rapido (300 ms), el nieto queda registrado y cerrado', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
    const intermediario = await escribirScript(estado, 'intermediario-rapido.mjs', INTERMEDIARIO_RAPIDO);
    const lanza = await escribirScript(estado, 'lanza.mjs', LANZA);
    const resultado = await ejecutarArchivo(
      CON_LIMITE,
      ['--etiqueta', 'verificador', '--', process.execPath, lanza, intermediario, nieto],
      {
        env: {
          ...process.env,
          PROCESOS_ESTADO: estado,
          PROCESOS_POLL_MS: '100',
          PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
        },
      },
    );
    assert.equal(resultado.codigo, 0, `${resultado.errores}\n${resultado.salida}`);
    const pidNieto = Number(resultado.salida.trim().split(/\r?\n/)[0]);
    assert.ok(Number.isInteger(pidNieto) && pidNieto > 0, `PID del nieto: ${resultado.salida}`);
    const procesoNieto = await leerPid(path.join(estado, `${pidNieto}.pid`));
    vigilar(procesoNieto);
    await esperar(async () => !(await estaVivo(procesoNieto)), {
      descripcion: 'que el nieto del intermediario rapido deje de existir',
    });
    const restos = (await fsp.readdir(estado)).filter((nombre) => nombre.endsWith('.tmp'));
    assert.deepEqual(restos, []);
  });
});

test('V-C2: durante la corrida el registro tiene etiqueta, comando, carpeta y pid-inicioMs', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const script = await escribirScript(estado, 'duerme-hijo.mjs', DUERME_E_HIJO);
    const hijo = spawn(
      process.execPath,
      [CON_LIMITE, '--minutos', '0.12', '--etiqueta', 'etiqueta-verif', '--', process.execPath, script],
      {
        cwd: RAIZ,
        env: {
          ...process.env,
          PROCESOS_ESTADO: estado,
          PROCESOS_POLL_MS: '150',
          PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
        },
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      },
    );
    try {
      vigilar(hijo);
      const procesoConLimite = await vigilarProceso(hijo);
      assert.ok(procesoConLimite);
      let datos = null;
      await esperar(
        async () => {
          const registros = await registrosDe(estado);
          const r = registros[0];
          if (r && r.datos && Array.isArray(r.datos.descendientes) && r.datos.descendientes.length > 0) {
            datos = r.datos;
            return true;
          }
          return false;
        },
        { descripcion: 'que el registro con descendientes exista' },
      );
      const registros = await registrosDe(estado);
      assert.equal(registros[0].nombre, `${hijo.pid}-${datos.inicioMs}.json`);
      assert.equal(datos.pid, hijo.pid);
      assert.ok(Math.abs(datos.inicioMs - procesoConLimite.inicioMs) <= 2000);
      assert.equal(datos.etiqueta, 'etiqueta-verif');
      assert.equal(datos.carpeta, RAIZ);
      assert.ok(datos.comando.includes('duerme-hijo.mjs'));
      await esperar(async () => {
        const lista = await procesos();
        return !lista.some(
          (p) => p.pid === hijo.pid && Math.abs(p.inicioMs - procesoConLimite.inicioMs) <= 2000,
        );
      }, { descripcion: 'que la corrida con limite termine' });
      assert.equal((await registrosDe(estado)).length, 0);
    } finally {
      await matarSolo(hijo);
    }
  });
});

test('V-C2: PROCESOS_POLL_MS invalido no rompe la corrida', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const resultado = await ejecutarArchivo(
      CON_LIMITE,
      ['--', process.execPath, '-e', 'process.exit(0)'],
      {
        env: {
          ...process.env,
          PROCESOS_ESTADO: estado,
          PROCESOS_POLL_MS: 'abc',
          PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
        },
      },
    );
    assert.equal(resultado.codigo, 0, resultado.errores);
  });
});

test('V-C6 unidad: descendiente muerto en el registro no se lista', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node muerto.mjs',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node x', inicioMs: 5000 }],
  };
  const procesosLista = [
    proceso(200, 100, 5000),
    proceso(300, 1, 6000, 'node.exe', 'node ajeno'),
  ];
  const resultado = elegirHuerfanos({
    registros: [registro],
    procesos: procesosLista.filter((p) => p.pid !== 200),
    ahoraMs: 100000,
    edadNavegadorMs: 600000,
  });
  assert.deepEqual(resultado, []);
});

test('V-C6 unidad: navegador con padre nacido un milisegundo despues es huerfano', () => {
  const ahora = 5000000;
  const inicioHijo = ahora - 700000;
  const navegador = {
    pid: 600,
    ppid: 77,
    nombre: 'chrome.exe',
    comando: 'chrome --headless=new --remote-debugging-port=9222',
    inicioMs: inicioHijo,
  };
  const padreTardio = { pid: 77, ppid: 1, nombre: 'lanzador.exe', comando: 'lanzador', inicioMs: inicioHijo + 1 };
  const resultado = elegirHuerfanos({
    procesos: [navegador, padreTardio],
    ahoraMs: ahora,
    edadNavegadorMs: 600000,
  });
  assert.deepEqual(resultado.map((p) => [p.pid, p.origen]), [[600, 'navegador headless']]);
});

test('V-C6 unidad: el mismo vivo visto dos veces no se repite', () => {
  const registroA = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    etiqueta: 'a',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const registroB = {
    version: 2,
    pid: 101,
    inicioMs: 2000,
    etiqueta: 'b',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const resultado = elegirHuerfanos({
    registros: [registroA, registroB],
    procesos: [proceso(200, 100, 5000)],
    ahoraMs: 100000,
    edadNavegadorMs: 600000,
  });
  assert.equal(resultado.length, 1);
});

test('V-C6 unidad: propios excluye objetos { pid } y numeros', () => {
  const registro = {
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node x.mjs',
    descendientes: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'x', inicioMs: 5000 }],
  };
  const resultado = elegirHuerfanos({
    registros: [registro],
    procesos: [proceso(200, 100, 5000)],
    ahoraMs: 100000,
    edadNavegadorMs: 600000,
    propios: [{ pid: 200 }],
  });
  assert.deepEqual(resultado, []);
});

test('V-C8: registro abandonado sin vivos se borra con --cerrar y no cierra nada', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    await escribirRegistroFalso(estado, {
      pid: 2147483002,
      inicioMs: 1,
      comando: 'node nada.mjs',
      carpeta: RAIZ,
      etiqueta: 'sin vivos',
      descendientes: [],
    });
    const externo = durmiente();
    vigilar(externo);
    await esperar(async () => (await estaVivo(externo)), {
      descripcion: 'que el proceso externo arranque',
    });
    const resultado = await ejecutarArchivo(HUERFANOS, ['--cerrar'], {
      env: {
        ...process.env,
        PROCESOS_ESTADO: estado,
        PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
      },
    });
    assert.equal(resultado.codigo, 0, resultado.errores);
    assert.equal(resultado.salida.trim(), 'cerrados: 0');
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

test('V-C9: --resumen deduplica nombres y da la ruta absoluta de huerfanos.mjs', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const externoA = durmiente();
    const externoB = durmiente();
    vigilar(externoA);
    vigilar(externoB);
    const infoA = await vigilarProceso(externoA);
    const infoB = await vigilarProceso(externoB);
    assert.ok(infoA && infoB);
    await escribirRegistroFalso(estado, {
      version: 2,
      pid: 2147483003,
      inicioMs: 1,
      comando: 'node trabajoA.mjs',
      carpeta: RAIZ,
      descendientes: [{
        pid: externoA.pid,
        ppid: 1,
        nombre: infoA.nombre,
        comando: infoA.comando,
        inicioMs: infoA.inicioMs,
      }],
    });
    await escribirRegistroFalso(estado, {
      version: 2,
      pid: 2147483004,
      inicioMs: 1,
      comando: 'node trabajoB.mjs',
      carpeta: RAIZ,
      etiqueta: 'etiqueta resumen',
      descendientes: [{
        pid: externoB.pid,
        ppid: 1,
        nombre: infoB.nombre,
        comando: infoB.comando,
        inicioMs: infoB.inicioMs,
      }],
    });
    const resumen = await ejecutarArchivo(HUERFANOS, ['--resumen'], {
      env: {
        ...process.env,
        PROCESOS_ESTADO: estado,
        PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
      },
    });
    assert.equal(resumen.codigo, 0);
    const lineas = resumen.salida.trimEnd().split(/\r?\n/);
    assert.equal(lineas.length, 1);
    const nombresUnicos = new Set([infoA.nombre, infoB.nombre]);
    const patron = new RegExp(
      `^Procesos huerfanos de corridas anteriores: 2 \\(${Array.from(nombresUnicos).map((n) => n.replace(/\./g, '\\.')).join(', ')}\\)\\. Cierralos con: node ".*huerfanos\\.mjs" --cerrar$`,
    );
    assert.match(lineas[0], patron);
    assert.equal(await estaVivo(externoA), true);
    assert.equal(await estaVivo(externoB), true);
  });
});

test('V-C11d: un proceso no registrado no lo lista ni lo cierra', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const externo = durmiente();
    vigilar(externo);
    const info = await vigilarProceso(externo);
    assert.ok(info);
    const resultado = await ejecutarArchivo(HUERFANOS, [], {
      env: {
        ...process.env,
        PROCESOS_ESTADO: estado,
        PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
      },
    });
    assert.equal(resultado.codigo, 0);
    assert.match(resultado.salida, /^0 procesos huerfanos$/m);
    assert.equal(await estaVivo(externo), true);
  });
});
