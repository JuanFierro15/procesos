import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  HUERFANOS,
  RAIZ,
  borrarEstado,
  buscarEnArbol,
  crearEstado,
  dormir,
  durmiente,
  ejecutarArchivo,
  entorno,
  escribirRegistroFalso,
  escribirScript,
  esperar,
  estaVivo,
  leerPid,
  limpiarVigilados,
  matarArbol,
  matarSolo,
  procesos,
  registrosDe,
  vigilar,
  vigilarProceso,
} from './ayudas.mjs';

const NIETO = 'setInterval(() => {}, 1000);\n';

// Este y LANZA_DURMIENTE dejan el PID tambien en un archivo: cuando la prueba mira al
// nieto, ya no cuelga de nadie vivo.
const INTERMEDIARIO = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
writeFileSync(new URL(nieto.pid + '.pid', import.meta.url), String(nieto.pid));
nieto.unref();
process.stdout.write(String(nieto.pid) + '\\n');
setTimeout(() => process.exit(0), 2000);
`;

const LANZA = `
import { spawn } from 'node:child_process';
const hijo = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'inherit', windowsHide: true });
hijo.on('exit', (codigo) => process.exit(codigo ?? 0));
`;

const LANZA_DURMIENTE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
writeFileSync(new URL(nieto.pid + '.pid', import.meta.url), String(nieto.pid));
nieto.unref();
process.stdout.write(String(nieto.pid) + '\\n');
setInterval(() => {}, 1000);
`;

const LANZA_HIJO = `
import { spawn } from 'node:child_process';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
nieto.unref();
process.stdout.write(process.pid + ' ' + nieto.pid + '\\n');
setInterval(() => {}, 1000);
`;

// Lanza un hijo, deja su PID en hijo.pid y sigue vivo.
const DUERME = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const hijo = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
writeFileSync(new URL('hijo.pid', import.meta.url), String(hijo.pid));
setInterval(() => {}, 1000);
`;

// Lanza un nieto desacoplado, deja su PID en un archivo y termina enseguida.
const LANZA_Y_MUERE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
nieto.unref();
writeFileSync(process.argv[3], String(nieto.pid));
setTimeout(() => process.exit(0), 100);
`;

// Espera 1 s, lanza un nieto desacoplado, escribe su PID y termina 2,5 s despues.
const LANZA_TARDE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
setTimeout(() => {
  const nieto = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true, windowsHide: true });
  nieto.unref();
  writeFileSync(process.argv[2], String(nieto.pid));
  setTimeout(() => process.exit(0), 2500);
}, 1000);
`;

// Escribe su propio PID en un archivo y sigue vivo hasta que lo cierren.
const ESCRIBE_PID = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

// Lanza un hijo y sigue vivo; imprime su PID y el del hijo.
const COMANDO_CON_HIJO = `
import { spawn } from 'node:child_process';
const hijo = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
process.stdout.write(process.pid + ' ' + hijo.pid + '\\n');
setInterval(() => {}, 1000);
`;

after(async () => {
  await limpiarVigilados();
});

async function conEstado(prueba) {
  const estado = await crearEstado();
  try {
    await prueba(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

function lanzar(archivo, argumentos, env) {
  const hijo = spawn(process.execPath, [archivo, ...argumentos], {
    cwd: RAIZ,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const salida = { texto: '', errores: '' };
  hijo.stdout.setEncoding('utf8');
  hijo.stderr.setEncoding('utf8');
  hijo.stdout.on('data', (trozo) => {
    salida.texto += trozo;
  });
  hijo.stderr.on('data', (trozo) => {
    salida.errores += trozo;
  });
  const cerrado = new Promise((resolver) => {
    hijo.on('close', (codigo) => resolver(codigo === null ? -1 : codigo));
  });
  return { hijo, salida, cerrado };
}

test(
  'C11a: al terminar el comando cierra al nieto lanzado por un intermediario y borra el registro',
  { timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
      const intermediario = await escribirScript(estado, 'intermediario.mjs', INTERMEDIARIO);
      const lanza = await escribirScript(estado, 'lanza.mjs', LANZA);
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, lanza, intermediario, nieto],
        { env: entorno(estado) },
      );
      assert.equal(resultado.codigo, 0, resultado.errores);
      const pidNieto = Number(resultado.salida.trim().split(/\r?\n/)[0]);
      assert.ok(Number.isInteger(pidNieto) && pidNieto > 0, `PID del nieto: ${resultado.salida}`);
      const procesoNieto = await leerPid(path.join(estado, `${pidNieto}.pid`));
      vigilar(procesoNieto);
      await esperar(async () => !(await estaVivo(procesoNieto)), {
        descripcion: 'que el nieto deje de existir',
      });
      assert.equal((await registrosDe(estado)).length, 0);
    });
  },
);

test(
  'C1: cierra al nieto aunque el comando termine antes de la primera observacion',
  { skip: process.platform !== 'win32' && 'sin job no se puede: esta en Limites conocidos', timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
      const lanza = await escribirScript(estado, 'lanza-y-muere.mjs', LANZA_Y_MUERE);
      const archivoPid = path.join(estado, 'nieto.pid');
      const log = path.join(estado, 'log.txt');
      const externo = durmiente();
      vigilar(externo);
      try {
        const resultado = await ejecutarArchivo(
          CON_LIMITE,
          ['--log', log, '--', process.execPath, lanza, nieto, archivoPid],
          { env: entorno(estado, { PROCESOS_POLL_MS: '2000' }) },
        );
        assert.equal(resultado.codigo, 0, resultado.errores);

        const procesoNieto = await leerPid(archivoPid);
        vigilar(procesoNieto);
        await esperar(async () => !(await estaVivo(procesoNieto)), {
          descripcion: 'que el nieto del comando rapido deje de existir',
        });

        const contenido = await fsp.readFile(log, 'utf8');
        const lineas = contenido.trimEnd().split(/\r?\n/);
        const coincidencia = /^\[con-limite\] fin codigo=0 segundos=\d+ cerrados=(\d+)$/.exec(
          lineas[lineas.length - 1],
        );
        assert.ok(coincidencia, contenido);
        assert.ok(Number(coincidencia[1]) >= 1, contenido);
        assert.equal(await estaVivo(externo), true);
      } finally {
        await matarSolo(externo);
      }
    });
  },
);

test(
  'C11b: con --minutos corto cierra el comando y el nieto, sale 124 y deja la linea en el log',
  { timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
      const lanza = await escribirScript(estado, 'lanza-durmiente.mjs', LANZA_DURMIENTE);
      const log = path.join(estado, 'log.txt');
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        ['--minutos', '0.05', '--log', log, '--', process.execPath, lanza, nieto],
        { env: entorno(estado) },
      );
      assert.equal(resultado.codigo, 124, resultado.errores);
      const contenido = await fsp.readFile(log, 'utf8');
      assert.ok(contenido.includes('[con-limite] tiempo agotado tras 0.05 min'), contenido);
      const lineas = contenido.trimEnd().split(/\r?\n/);
      assert.match(lineas[lineas.length - 1], /^\[con-limite\] fin codigo=124 segundos=\d+ cerrados=\d+$/);
      const pidNieto = Number(lineas[0].trim());
      assert.ok(Number.isInteger(pidNieto) && pidNieto > 0, contenido);
      const procesoNieto = await leerPid(path.join(estado, `${pidNieto}.pid`));
      vigilar(procesoNieto);
      await esperar(async () => !(await estaVivo(procesoNieto)), {
        descripcion: 'que el nieto del tiempo agotado deje de existir',
      });
      const vivos = (await procesos()).filter((proceso) =>
        proceso.comando.includes(estado) && proceso.comando.includes('lanza-durmiente.mjs'),
      );
      assert.deepEqual(vivos, []);
      assert.equal((await registrosDe(estado)).length, 0);
    });
  },
);

test(
  'C11c: si matan solo a con-limite, huerfanos lista y --cerrar cierra a los que quedaron',
  { timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
      const lanza = await escribirScript(estado, 'lanza-hijo.mjs', LANZA_HIJO);
      const { hijo, salida, cerrado } = lanzar(
        CON_LIMITE,
        ['--', process.execPath, lanza, nieto],
        entorno(estado, { PROCESOS_SIN_JOB: '1' }),
      );
      let pidComando = null;
      let pidNieto = null;
      try {
        await esperar(
          () => {
            const coincidencia = /^(\d+) (\d+)$/m.exec(salida.texto);
            if (!coincidencia) return false;
            pidComando = Number(coincidencia[1]);
            pidNieto = Number(coincidencia[2]);
            return true;
          },
          { descripcion: 'que el comando imprima los PID' },
        );
        const procesoComando = await buscarEnArbol(hijo, (uno) => uno.pid === pidComando);
        const procesoNieto = await buscarEnArbol(hijo, (uno) => uno.pid === pidNieto);
        assert.ok(procesoComando);
        assert.ok(procesoNieto);
        vigilar(procesoComando);
        vigilar(procesoNieto);
        await esperar(
          async () => {
            const registros = await registrosDe(estado);
            return registros.some((registro) =>
              registro.datos &&
              Array.isArray(registro.datos.descendientes) &&
              registro.datos.descendientes.some((descendiente) => descendiente.pid === pidNieto),
            );
          },
          { descripcion: 'que el registro incluya al nieto' },
        );

        assert.equal(await matarSolo(hijo), true);
        await cerrado;
        await esperar(async () => !(await estaVivo(hijo)), {
          descripcion: 'que con-limite deje de existir',
        });

        const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(estado) });
        assert.equal(listado.codigo, 0, listado.errores);
        // En Windows el comando muere con con-limite: Node tiene un job para sus hijos.
        const quedan = process.platform === 'win32' ? [procesoNieto] : [procesoComando, procesoNieto];
        for (const { pid } of quedan) assert.match(listado.salida, new RegExp(`^${pid} \\S+ \\d+ min `, 'm'));
        assert.match(listado.salida, new RegExp(`^${quedan.length} procesos huerfanos$`, 'm'));
        assert.equal(await estaVivo(procesoNieto), true);
        assert.ok((await registrosDe(estado)).length > 0);

        const resumen = await ejecutarArchivo(HUERFANOS, ['--resumen'], { env: entorno(estado) });
        assert.equal(resumen.codigo, 0);
        const lineasResumen = resumen.salida.trimEnd().split(/\r?\n/);
        assert.equal(lineasResumen.length, 1);
        assert.match(
          lineasResumen[0],
          new RegExp(`^Procesos huerfanos de corridas anteriores: ${quedan.length} \\(.*\\)\\. Cierralos con: node ".*huerfanos\\.mjs" --cerrar$`),
        );

        const cerrando = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
        assert.equal(cerrando.codigo, 0, cerrando.errores);
        assert.equal(cerrando.salida.trim(), `cerrados: ${quedan.length}`);
        for (const quien of quedan) {
          await esperar(async () => !(await estaVivo(quien)), { descripcion: `que --cerrar cierre a ${quien.pid}` });
        }
        assert.equal((await registrosDe(estado)).length, 0);
      } finally {
        // Con su arbol: el nieto puede no estar vigilado todavia.
        if (await estaVivo(hijo)) await matarArbol(hijo);
      }
    });
  },
);

test(
  'C11d: un proceso lanzado fuera de con-limite sigue vivo despues de --cerrar',
  { timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const externo = durmiente();
      vigilar(externo);
      await vigilarProceso(externo);
      const resultado = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
      assert.equal(resultado.codigo, 0, resultado.errores);
      assert.equal(resultado.salida.trim(), 'cerrados: 0');
      assert.equal(await estaVivo(externo), true);
    });
  },
);

test(
  'C11e: un registro abandonado con el PID de un vivo y otra hora de inicio no lo toca',
  { timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const externo = durmiente();
      vigilar(externo);
      const procesoExterno = await vigilarProceso(externo);
      assert.ok(procesoExterno);
      await escribirRegistroFalso(estado, {
        version: 2,
        pid: 2147483000,
        inicioMs: 1,
        comando: 'con-limite viejo',
        carpeta: RAIZ,
        etiqueta: 'vieja',
        descendientes: [
          {
            pid: externo.pid,
            ppid: 1,
            nombre: procesoExterno.nombre,
            comando: procesoExterno.comando,
            inicioMs: procesoExterno.inicioMs + 60000,
          },
        ],
      });
      const resultado = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
      assert.equal(resultado.codigo, 0, resultado.errores);
      assert.equal(resultado.salida.trim(), 'cerrados: 0');
      assert.equal(await estaVivo(procesoExterno), true);
      assert.equal((await registrosDe(estado)).length, 0);
    });
  },
);

test(
  'C11f: --cerrar nunca toca el registro de un con-limite vivo',
  { timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const falsoConLimite = durmiente();
      const descendiente = durmiente();
      vigilar(falsoConLimite);
      vigilar(descendiente);
      const procesoConLimite = await vigilarProceso(falsoConLimite);
      const procesoDescendiente = await vigilarProceso(descendiente);
      assert.ok(procesoConLimite);
      assert.ok(procesoDescendiente);
      const archivo = await escribirRegistroFalso(estado, {
        version: 2,
        pid: falsoConLimite.pid,
        inicioMs: procesoConLimite.inicioMs,
        comando: 'con-limite vivo',
        carpeta: RAIZ,
        etiqueta: 'viva',
        descendientes: [
          {
            pid: descendiente.pid,
            ppid: falsoConLimite.pid,
            nombre: procesoDescendiente.nombre,
            comando: procesoDescendiente.comando,
            inicioMs: procesoDescendiente.inicioMs,
          },
        ],
      });
      const resultado = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
      assert.equal(resultado.codigo, 0, resultado.errores);
      assert.equal(resultado.salida.trim(), 'cerrados: 0');
      assert.equal(await estaVivo(procesoConLimite), true);
      assert.equal(await estaVivo(procesoDescendiente), true);
      const contenido = await fsp.readFile(archivo, 'utf8');
      assert.ok(contenido.includes('con-limite vivo'));
      assert.equal((await registrosDe(estado)).length, 1);
    });
  },
);

test('C11g: --resumen sin huerfanos no imprime nada y sale con 0', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const resultado = await ejecutarArchivo(HUERFANOS, ['--resumen'], { env: entorno(estado) });
    assert.equal(resultado.codigo, 0);
    assert.equal(resultado.salida, '');
  });
});

test(
  'C5: con una senal cierra el comando y su nieto, borra el registro y sale con 130',
  { skip: process.platform === 'win32', timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
      const lanza = await escribirScript(estado, 'lanza-hijo.mjs', LANZA_HIJO);
      const { hijo, salida, cerrado } = lanzar(
        CON_LIMITE,
        ['--', process.execPath, lanza, nieto],
        entorno(estado),
      );
      let pidNieto = null;
      try {
        await esperar(
          () => {
            const coincidencia = /^(\d+) (\d+)$/m.exec(salida.texto);
            if (!coincidencia) return false;
            pidNieto = Number(coincidencia[2]);
            return true;
          },
          { descripcion: 'que el comando imprima los PID' },
        );
        const procesoNieto = await buscarEnArbol(hijo, (uno) => uno.pid === pidNieto);
        assert.ok(procesoNieto);
        vigilar(procesoNieto);
        await esperar(async () => (await registrosDe(estado)).length === 1, {
          descripcion: 'que exista el registro antes de la senal',
        });
        hijo.kill('SIGTERM');
        assert.equal(await cerrado, 130);
        await esperar(async () => !(await estaVivo(procesoNieto)), {
          descripcion: 'que la senal cierre al nieto',
        });
        assert.equal((await registrosDe(estado)).length, 0);
      } finally {
        if (await estaVivo(hijo)) await matarArbol(hijo);
      }
    });
  },
);

test('C2: mientras corre mantiene el registro con el arbol observado y lo borra al terminar', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const script = await escribirScript(estado, 'duerme.mjs', DUERME);
    const { hijo, salida, cerrado } = lanzar(
      CON_LIMITE,
      ['--minutos', '0.12', '--etiqueta', 'prueba-registro', '--', process.execPath, script],
      entorno(estado),
    );
    let descendiente = null;
    try {
      const procesoConLimite = await vigilarProceso(hijo);
      assert.ok(procesoConLimite);
      // El registro es lo que se prueba: el PID sale del archivo que deja su padre.
      const nieto = await vigilarProceso(await leerPid(path.join(estado, 'hijo.pid')));
      assert.ok(nieto);
      await esperar(async () => (await registrosDe(estado)).length === 1, {
        descripcion: 'que exista el registro durante la corrida',
      });
      await esperar(
        async () => {
          const registros = await registrosDe(estado);
          const registro = registros[0];
          if (!registro || !registro.datos) return false;
          if (!Array.isArray(registro.datos.descendientes)) return false;
          descendiente = registro.datos.descendientes.find((item) => /setInterval/.test(item.comando || ''));
          return Boolean(descendiente);
        },
        { descripcion: 'que el registro incluya al nieto del comando' },
      );

      const registros = await registrosDe(estado);
      assert.equal(registros.length, 1);
      const datos = registros[0].datos;
      assert.equal(registros[0].nombre, `${hijo.pid}-${procesoConLimite.inicioMs}.json`);
      assert.equal(datos.pid, hijo.pid);
      assert.ok(Math.abs(datos.inicioMs - procesoConLimite.inicioMs) <= 2000);
      assert.ok(datos.comando.includes('duerme.mjs'));
      assert.equal(datos.carpeta, RAIZ);
      assert.equal(datos.etiqueta, 'prueba-registro');
      assert.ok(Number.isInteger(descendiente.pid) && descendiente.pid > 0);
      assert.ok(Number.isInteger(descendiente.ppid) && descendiente.ppid > 0);
      assert.ok(typeof descendiente.nombre === 'string' && descendiente.nombre.length > 0);
      assert.ok(descendiente.comando.includes('setInterval'));
      assert.ok(Number.isFinite(descendiente.inicioMs));
      assert.equal(descendiente.pid, nieto.pid);

      assert.equal(await cerrado, 124);
      assert.equal((await registrosDe(estado)).length, 0);
      await esperar(async () => !(await estaVivo(nieto)), {
        descripcion: 'que el descendiente de la corrida con limite deje de existir',
      });
    } finally {
      await matarSolo(hijo);
    }
  });
});

test('C10: un registro invalido se informa, no se borra y no corta el resto', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const archivo = path.join(estado, '123-456.json');
    await fsp.writeFile(archivo, '{ esto no es json', 'utf8');
    const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(estado) });
    assert.equal(listado.codigo, 0);
    assert.match(listado.errores, /registro invalido: /);
    assert.match(listado.salida, /^0 procesos huerfanos$/m);

    const resumen = await ejecutarArchivo(HUERFANOS, ['--resumen'], { env: entorno(estado) });
    assert.equal(resumen.codigo, 0);
    assert.equal(resumen.salida, '');

    const cerrando = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
    assert.equal(cerrando.codigo, 0);
    assert.equal(cerrando.salida.trim(), 'cerrados: 0');
    assert.ok((await fsp.readFile(archivo, 'utf8')).includes('esto no es json'));
  });
});

test('C7: el listado tiene el formato pedido y no cierra nada', { timeout: 60000 }, async () => {
  await conEstado(async (estado) => {
    const externo = durmiente();
    vigilar(externo);
    const procesoExterno = await vigilarProceso(externo);
    assert.ok(procesoExterno);
    await escribirRegistroFalso(estado, {
      version: 2,
      pid: 2147483001,
      inicioMs: 1,
      comando: 'node trabajo-viejo.mjs',
      carpeta: RAIZ,
      descendientes: [
        {
          pid: externo.pid,
          ppid: 1,
          nombre: procesoExterno.nombre,
          comando: procesoExterno.comando,
          inicioMs: procesoExterno.inicioMs,
        },
      ],
    });
    const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(estado) });
    assert.equal(listado.codigo, 0);
    const lineas = listado.salida.trimEnd().split(/\r?\n/);
    assert.equal(lineas.length, 2);
    assert.match(
      lineas[0],
      new RegExp(`^${externo.pid} \\S+ \\d+ min node trabajo-viejo\\.mjs .*$`),
    );
    assert.equal(lineas[1], '1 procesos huerfanos');
    assert.equal(await estaVivo(procesoExterno), true);
  });
});

test(
  'C1 nuevo: durante la corrida el registro incluye al comando lanzado una sola vez, con su inicio real',
  { timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const script = await escribirScript(estado, 'escribe-pid.mjs', ESCRIBE_PID);
      const archivoPid = path.join(estado, 'comando.pid');
      const { hijo, cerrado } = lanzar(
        CON_LIMITE,
        ['--minutos', '0.15', '--', process.execPath, script, archivoPid],
        entorno(estado),
      );
      try {
        const procesoComando = await vigilarProceso(await leerPid(archivoPid));
        assert.ok(procesoComando);

        let entradas = [];
        await esperar(
          async () => {
            const registros = await registrosDe(estado);
            const datos = registros[0] ? registros[0].datos : null;
            if (!datos || !Array.isArray(datos.descendientes)) return false;
            entradas = datos.descendientes.filter((item) => item.pid === procesoComando.pid);
            return (
              entradas.length === 1 &&
              Math.abs(entradas[0].inicioMs - procesoComando.inicioMs) <= 2000
            );
          },
          { descripcion: 'que el registro tenga exactamente una entrada con el PID del comando' },
        );
        assert.equal(entradas.length, 1);
        assert.ok(Math.abs(entradas[0].inicioMs - procesoComando.inicioMs) <= 2000);

        assert.equal(await cerrado, 124);
        await esperar(async () => !(await estaVivo(procesoComando)), {
          descripcion: 'que el comando cierre al agotarse el tiempo',
        });
        assert.equal((await registrosDe(estado)).length, 0);
      } finally {
        await matarSolo(hijo);
      }
    });
  },
);

test(
  'C3 nuevo: un registro abandonado con el comando vivo lista y cierra el comando y su hijo',
  { timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const script = await escribirScript(estado, 'comando-con-hijo.mjs', COMANDO_CON_HIJO);
      const { hijo: comando, salida } = lanzar(script, [], entorno(estado));
      vigilar(comando);
      const externo = durmiente();
      vigilar(externo);
      let pidHijo = null;
      try {
        await esperar(
          () => {
            const coincidencia = /^(\d+) (\d+)$/m.exec(salida.texto);
            if (!coincidencia) return false;
            pidHijo = Number(coincidencia[2]);
            return true;
          },
          { descripcion: 'que el comando imprima los PID' },
        );
        // El comando es el mismo proceso que lanzo la prueba.
        const infoComando = await vigilarProceso(comando);
        const infoHijo = await buscarEnArbol(comando, (uno) => uno.pid === pidHijo);
        assert.ok(infoComando);
        assert.ok(infoHijo);
        vigilar(infoHijo);
        assert.equal(await estaVivo(externo), true);

        await escribirRegistroFalso(estado, {
          version: 2,
          pid: 2147483100,
          inicioMs: 1,
          comando: 'node con-limite.mjs -- node comando-con-hijo.mjs',
          carpeta: RAIZ,
          etiqueta: 'comando vivo',
          descendientes: [
            {
              pid: infoComando.pid,
              ppid: 1,
              nombre: infoComando.nombre,
              comando: infoComando.comando,
              inicioMs: infoComando.inicioMs,
            },
            {
              pid: infoHijo.pid,
              ppid: infoComando.pid,
              nombre: infoHijo.nombre,
              comando: infoHijo.comando,
              inicioMs: infoHijo.inicioMs,
            },
          ],
        });

        const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(estado) });
        assert.equal(listado.codigo, 0, listado.errores);
        assert.match(listado.salida, new RegExp(`^${infoComando.pid} `, 'm'));
        assert.match(listado.salida, new RegExp(`^${infoHijo.pid} `, 'm'));
        assert.match(listado.salida, /^2 procesos huerfanos$/m);
        assert.equal(await estaVivo(infoComando), true);
        assert.equal(await estaVivo(infoHijo), true);

        const cerrando = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
        assert.equal(cerrando.codigo, 0, cerrando.errores);
        assert.equal(cerrando.salida.trim(), 'cerrados: 2');
        await esperar(async () => !(await estaVivo(infoComando)), {
          descripcion: 'que --cerrar cierre al comando',
        });
        await esperar(async () => !(await estaVivo(infoHijo)), {
          descripcion: 'que --cerrar cierre al hijo del comando',
        });
        assert.equal((await registrosDe(estado)).length, 0);
        assert.equal(await estaVivo(externo), true);
      } finally {
        if (await estaVivo(comando)) await matarArbol(comando);
        await matarSolo(externo);
      }
    });
  },
);

test(
  'R1: si falla la lista final por tiempo, cierra el comando y deja el registro',
  { timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const script = await escribirScript(estado, 'vive-un-minuto.mjs', ESCRIBE_PID);
      const archivoPid = path.join(estado, 'comando.pid');
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        ['--minutos', '0.05', '--', process.execPath, script, archivoPid],
        { env: entorno(estado, { PROCESOS_PRUEBA_FALLA_LISTA: '1' }) },
      );
      // Vigilar primero: si falla una asercion, el finally igual lo cierra.
      const comando = await leerPid(archivoPid);
      vigilar(comando);
      assert.ok(Number.isInteger(comando.pid) && comando.pid > 0);

      assert.equal(resultado.codigo, 124, resultado.errores);
      assert.ok(
        resultado.errores.includes(
          '[con-limite] no se pudo listar procesos al terminar; el registro queda para huerfanos.mjs',
        ),
        resultado.errores,
      );

      // A mas tardar 10 s despues de que termino con-limite.
      const limite = Date.now() + 10000;
      while (await estaVivo(comando)) {
        assert.ok(Date.now() <= limite, 'el comando siguio vivo 10 s despues de con-limite');
        await dormir(200);
      }

      const registros = await registrosDe(estado);
      assert.equal(registros.length, 1);
      assert.ok(registros[0].datos.descendientes.some((item) => item.pid === comando.pid));
    });
  },
);

test(
  'R2: con la lista final fallando, un comando que sale con 3 deja el registro; sin la variable lo borra',
  { timeout: 120000 },
  async () => {
    const estadoConFalla = await crearEstado();
    const estadoNormal = await crearEstado();
    try {
      const conFalla = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, '-e', 'process.exit(3)'],
        { env: entorno(estadoConFalla, { PROCESOS_PRUEBA_FALLA_LISTA: '1' }) },
      );
      assert.equal(conFalla.codigo, 3, conFalla.errores);
      assert.equal((await registrosDe(estadoConFalla)).length, 1);

      const sinFalla = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, '-e', 'process.exit(3)'],
        { env: entorno(estadoNormal) },
      );
      assert.equal(sinFalla.codigo, 3, sinFalla.errores);
      assert.equal((await registrosDe(estadoNormal)).length, 0);
    } finally {
      await borrarEstado(estadoConFalla);
      await borrarEstado(estadoNormal);
    }
  },
);

test(
  'R3: huerfanos --cerrar procesa el registro que deja la lista final fallida y lo borra',
  { timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const script = await escribirScript(estado, 'vive-un-minuto.mjs', ESCRIBE_PID);
      const archivoPid = path.join(estado, 'comando.pid');
      const conLimite = await ejecutarArchivo(
        CON_LIMITE,
        ['--minutos', '0.05', '--', process.execPath, script, archivoPid],
        { env: entorno(estado, { PROCESOS_PRUEBA_FALLA_LISTA: '1' }) },
      );
      assert.equal(conLimite.codigo, 124, conLimite.errores);

      const comando = await leerPid(archivoPid);
      vigilar(comando);
      await esperar(async () => !(await estaVivo(comando)), {
        descripcion: 'que el comando quede muerto antes de huerfanos',
      });
      assert.equal((await registrosDe(estado)).length, 1);

      const cerrando = await ejecutarArchivo(HUERFANOS, ['--cerrar'], {
        env: entorno(estado),
      });
      assert.equal(cerrando.codigo, 0, cerrando.errores);
      assert.match(cerrando.salida, /^cerrados: \d+$/m);
      assert.equal((await registrosDe(estado)).length, 0);
    });
  },
);

test(
  'R3: si falla la lista final, el registro que queda trae lo ultimo que vio el observador',
  { timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const script = await escribirScript(estado, 'lanza-tarde.mjs', LANZA_TARDE);
      const archivoPid = path.join(estado, 'nieto.pid');
      // Con PROCESOS_POLL_MS alto, el registro no se reescribe solo mientras corre:
      // el nieto queda en el archivo solo si con-limite lo vuelca al terminar.
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, script, archivoPid],
        { env: entorno(estado, { PROCESOS_PRUEBA_FALLA_LISTA: '1', PROCESOS_POLL_MS: '60000' }) },
      );
      const procesoNieto = await leerPid(archivoPid);
      vigilar(procesoNieto);
      assert.ok(Number.isInteger(procesoNieto.pid) && procesoNieto.pid > 0);

      assert.equal(resultado.codigo, 0, resultado.errores);
      const registros = await registrosDe(estado);
      assert.equal(registros.length, 1);
      const pids = (registros[0].datos.descendientes || []).map((descendiente) => descendiente.pid);
      assert.ok(pids.includes(procesoNieto.pid), JSON.stringify(registros[0].datos.descendientes));
    });
  },
);
