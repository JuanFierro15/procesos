// Pruebas del Job Object de Windows: C1 a C10 de criterios.md.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  CON_LIMITE_EN_VENTANA,
  RAIZ,
  arrancarJob,
  borrarEstado,
  buscarEnArbol,
  buscarProceso,
  cerrarDeArchivo,
  crearEstado,
  dormir,
  durmiente,
  ejecutarArchivo,
  entorno,
  entornoVentana,
  escribirScript,
  esperar,
  esperarCierre,
  estaVivo,
  limpiarVigilados,
  leerPid,
  matarArbol,
  matarSolo,
  pidEnUso,
  procesos,
  puertoLibre,
  puertoResponde,
  vigilar,
} from './ayudas.mjs';
import { iniciarJob } from '../lib/procesos.mjs';

const WIN = process.platform === 'win32';
const LANZADOR = path.join(RAIZ, 'lib', 'lanzador.mjs');

const NIETO = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

const MEDIO = `
import { spawn } from 'node:child_process';
const nieto = spawn(process.execPath, [process.argv[2], process.argv[3]], {
  stdio: 'ignore',
  detached: true,
  windowsHide: true,
});
nieto.unref();
`;

// El comando lanza al intermediario, espera el archivo de PID del nieto y sale 0.
const COMANDO = `
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
spawnSync(process.execPath, [process.argv[2], process.argv[3], process.argv[4]]);
const espera = setInterval(() => {
  if (existsSync(process.argv[4])) {
    clearInterval(espera);
    process.exit(0);
  }
}, 25);
`;

// El comando lanza al intermediario y despues sigue vivo 60 s.
const COMANDO_DUERME = `
import { spawnSync } from 'node:child_process';
spawnSync(process.execPath, [process.argv[2], process.argv[3], process.argv[4]]);
setInterval(() => {}, 1000);
`;

const ESCRIBE_PID_DUERME = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

const SALE_7 = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
process.exit(7);
`;

const ESCRIBE_PPID = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.ppid));
`;

const SERVIDOR = `
import http from 'node:http';
import { writeFileSync } from 'node:fs';
const puerto = Number(process.argv[2]);
writeFileSync(process.argv[3], String(process.pid));
const servidor = http.createServer((peticion, respuesta) => respuesta.end('ok'));
servidor.listen(puerto, '127.0.0.1');
setInterval(() => {}, 1000);
`;

const INTERMEDIO = `
import { spawn } from 'node:child_process';
const hijo = spawn(process.execPath, process.argv.slice(2), {
  stdio: 'inherit',
  windowsHide: true,
});
hijo.on('exit', (codigo) => process.exit(codigo ?? 0));
`;

// Ayudantes falsos de las pruebas p1b: hablan el protocolo de guardian.cs por
// stdin/stdout. Se escriben con String.raw para conservar los \n del codigo.
const AYUDANTE_ATRASADO = String.raw`
const { writeFileSync } = require('node:fs');
const decir = (texto) => process.stdout.write(texto + '\n');
const recibir = (linea) => {
  if (linea.startsWith('asignar ')) {
    setTimeout(() => {
      decir('ok');
      writeFileSync(process.argv[2], 'ok');
    }, 1500);
  } else if (linea === 'cerrar') {
    decir('cerrados 11,22');
    process.exit(0);
  }
};
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    recibir(linea);
  }
});
`;

const AYUDANTE_ORDEN = String.raw`
const { appendFileSync } = require('node:fs');
const decir = (texto) => process.stdout.write(texto + '\n');
const recibir = (linea) => {
  appendFileSync(process.argv[2], linea + '\n');
  if (linea.startsWith('asignar ')) {
    setTimeout(() => decir('ok'), 300);
  } else if (linea === 'cerrar') {
    decir('cerrados 33');
    process.exit(0);
  }
};
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    recibir(linea);
  }
});
`;

const AYUDANTE_SALE = String.raw`
const decir = (texto) => process.stdout.write(texto + '\n');
const recibir = (linea) => {
  if (linea === 'cerrar') {
    decir('cerrados 44,55');
    process.exit(0);
  }
};
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    recibir(linea);
  }
});
`;

const AYUDANTE_MUDO = String.raw`
const { appendFileSync } = require('node:fs');
const decir = (texto) => process.stdout.write(texto + '\n');
const recibir = (linea) => {
  appendFileSync(process.argv[2], linea + '\n');
  if (linea.startsWith('asignar ')) decir('ok');
};
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    recibir(linea);
  }
});
`;

const hayBash = (() => {
  try {
    return spawnSync('bash', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();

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
  const hijo = spawn(process.execPath, [archivo, argumentos].flat(), {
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

async function crearArbol(estado) {
  const archivoPid = path.join(estado, 'nieto.pid');
  const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
  const medio = await escribirScript(estado, 'medio.mjs', MEDIO);
  const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
  const comandoDuerme = await escribirScript(estado, 'comando-duerme.mjs', COMANDO_DUERME);
  return { archivoPid, nieto, medio, comando, comandoDuerme };
}

// Con el proceso abierto su PID no se reusa: se comprueba la hora de inicio y se
// suspende o se reanuda con ese mismo identificador.
const SUSPENDER_PS1 = `
param([int]$id, [long]$inicio, [switch]$reanudar)
Add-Type -Namespace N -Name T -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'
$p = Get-Process -Id $id -ErrorAction SilentlyContinue
if ($null -eq $p) { 'ya no existe'; exit 0 }
$abierto = $p.Handle
if (([datetimeoffset]$p.StartTime).ToUnixTimeMilliseconds() -ne $inicio) { 'es otro'; exit 0 }
if ($reanudar) { $r = [N.T]::NtResumeProcess($abierto); if ($r -eq 0) { 'reanudado' } else { "error $r" } } else { $r = [N.T]::NtSuspendProcess($abierto); if ($r -eq 0) { 'suspendido' } else { "error $r" } }
`;

// `quien`: una identidad tomada de una lista.
function suspenderProceso(script, { pid, inicioMs }, reanudar = false) {
  const argumentos = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script];
  argumentos.push('-id', String(pid), '-inicio', String(inicioMs));
  if (reanudar) argumentos.push('-reanudar');
  const resultado = spawnSync('powershell.exe', argumentos, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  return {
    estado: String(resultado.stdout || '').trim(),
    error: resultado.error ? resultado.error.message : '',
    stderr: String(resultado.stderr || '').trim(),
  };
}

async function esperarHijo(padre, patron, descripcion) {
  let encontrado = null;
  await esperar(
    async () => {
      encontrado = await buscarEnArbol(
        padre,
        (proceso) => proceso.ppid === padre.pid && patron.test(proceso.comando || ''),
      );
      return encontrado !== null;
    },
    { limiteMs: 20000, intervaloMs: 100, descripcion },
  );
  return encontrado;
}

test(
  'C1: iniciarJob asigna, cierra y respeta PROCESOS_SIN_JOB y FALLA_JOB',
  { skip: !WIN, timeout: 90000 },
  async () => {
    const previoSin = process.env.PROCESOS_SIN_JOB;
    const previoFalla = process.env.PROCESOS_PRUEBA_FALLA_JOB;
    let dormilon = null;
    let job = null;
    try {
      delete process.env.PROCESOS_SIN_JOB;
      delete process.env.PROCESOS_PRUEBA_FALLA_JOB;
      let avisos = 0;
      job = await arrancarJob({ onAviso: () => { avisos++; } });
      assert.ok(job, 'iniciarJob devolvio null en Windows');
      assert.equal(typeof job.pid, 'number');
      assert.equal(typeof job.asignar, 'function');
      assert.equal(typeof job.cerrar, 'function');
      try {
        dormilon = durmiente();
        vigilar(dormilon);
        assert.equal(await job.asignar(dormilon.pid), true);
        assert.equal(await job.asignar(2147483000), false);
        assert.equal(await estaVivo(job), true);
        const quedaban = await job.cerrar();
        assert.ok(Array.isArray(quedaban), `cerrar devolvio ${JSON.stringify(quedaban)}`);
        assert.ok(quedaban.includes(dormilon.pid), `cerrar devolvio ${JSON.stringify(quedaban)}`);
        await esperar(async () => !(await estaVivo(dormilon)), {
          limiteMs: 5000,
          descripcion: 'que el proceso asignado muera al cerrar el job',
        });
        assert.equal(await job.cerrar(), null);
        await esperar(async () => !(await estaVivo(job)), {
          limiteMs: 5000,
          descripcion: 'que el ayudante termine',
        });
      } finally {
        if (dormilon && (await estaVivo(dormilon))) await matarArbol(dormilon);
      }

      // PROCESOS_SIN_JOB: null y ningun guardian nuevo hijo de esta prueba.
      // Solo se miran los hijos directos: node --test corre archivos en
      // paralelo y otra prueba puede tener su propio ayudante vivo.
      process.env.PROCESOS_SIN_JOB = '1';
      const antes = await procesos();
      const guardianesAntes = new Set(
        antes
          .filter((proceso) => proceso.ppid === process.pid)
          .filter((proceso) => /guardian\.ps1/.test(proceso.comando || ''))
          .map((proceso) => proceso.pid),
      );
      const sinJob = await iniciarJob({ onAviso: () => { avisos++; } });
      assert.equal(sinJob, null);
      const despues = await procesos();
      const nuevos = despues.filter(
        (proceso) =>
          proceso.ppid === process.pid
          && /guardian\.ps1/.test(proceso.comando || '')
          && !guardianesAntes.has(proceso.pid),
      );
      assert.deepEqual(nuevos.map((proceso) => proceso.pid), []);
      delete process.env.PROCESOS_SIN_JOB;

      // PROCESOS_PRUEBA_FALLA_JOB: null y un aviso.
      process.env.PROCESOS_PRUEBA_FALLA_JOB = '1';
      avisos = 0;
      const falla = await iniciarJob({ onAviso: () => { avisos++; } });
      assert.equal(falla, null);
      assert.equal(avisos, 1);
    } finally {
      if (job) {
        await job.cerrar();
        if (await pidEnUso(job.pid)) await matarSolo(job);
      }
      if (previoSin === undefined) delete process.env.PROCESOS_SIN_JOB;
      else process.env.PROCESOS_SIN_JOB = previoSin;
      if (previoFalla === undefined) delete process.env.PROCESOS_PRUEBA_FALLA_JOB;
      else process.env.PROCESOS_PRUEBA_FALLA_JOB = previoFalla;
    }
  },
);

test(
  'C2: cierra al nieto de un intermediario que el observador no vio',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const arbol = await crearArbol(estado);
      const log = path.join(estado, 'log.txt');
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--log',
          log,
          '--',
          process.execPath,
          arbol.comando,
          arbol.medio,
          arbol.nieto,
          arbol.archivoPid,
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      const procesoNieto = await leerPid(arbol.archivoPid);
      vigilar(procesoNieto);
      assert.equal(resultado.codigo, 0, resultado.errores);
      await esperar(async () => !(await estaVivo(procesoNieto)), {
        limiteMs: 5000,
        descripcion: `que el nieto ${procesoNieto.pid} quede muerto`,
      });
      const contenido = await fsp.readFile(log, 'utf8');
      const lineas = contenido.trimEnd().split(/\r?\n/);
      assert.match(
        lineas[lineas.length - 1],
        /^\[con-limite\] fin codigo=0 segundos=\d+ cerrados=1$/,
      );
    });
  },
);

// C2b: suspende el conhost del lanzador (como si no le tocara CPU) para que
// siga vivo cuando con-limite termina: el recorrido del arbol lo cierra y no lo
// cuenta.
async function probarConhostSuspendido(estado) {
  const archivoPid = path.join(estado, 'nieto.pid');
  const seguir = path.join(estado, 'seguir');
  const log = path.join(estado, 'log.txt');
  const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
  const medio = await escribirScript(estado, 'medio.mjs', MEDIO);
  const comando = await escribirScript(
    estado,
    'comando.mjs',
    COMANDO.replace(
      'existsSync(process.argv[4])',
      `existsSync(process.argv[4]) && existsSync(${JSON.stringify(seguir)})`,
    ),
  );
  const scriptSuspender = await escribirScript(estado, 'suspender.ps1', SUSPENDER_PS1);
  const hijo = spawn(
    process.execPath,
    [CON_LIMITE, '--log', log, '--', process.execPath, comando, medio, nieto, archivoPid],
    { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }), stdio: 'ignore', windowsHide: true },
  );
  vigilar(hijo);
  const cerrado = new Promise((resolver) => {
    hijo.on('close', (codigo) => resolver(codigo === null ? -1 : codigo));
    hijo.on('error', () => resolver(-1));
  });
  let procesoNieto = null;
  let lanzador = null;
  let conhost = null;
  let suspendido = false;
  try {
    procesoNieto = await leerPid(archivoPid);
    vigilar(procesoNieto);
    let errorListado = null;
    try {
      await esperar(
        async () => {
          try {
            lanzador = await buscarEnArbol(
              hijo,
              (proceso) => proceso.ppid === hijo.pid && (proceso.comando || '').includes('lanzador.mjs'),
            );
            conhost = lanzador
              ? await buscarEnArbol(
                  lanzador,
                  (proceso) =>
                    proceso.ppid === lanzador.pid &&
                    String(proceso.nombre || '').toLowerCase() === 'conhost.exe',
                )
              : null;
          } catch (error) {
            errorListado = error;
            return false;
          }
          return conhost !== null;
        },
        { limiteMs: 30000, descripcion: 'que exista el conhost.exe hijo del lanzador' },
      );
    } catch {
      // Se informa abajo con un mensaje claro.
    }
    assert.ok(
      conhost,
      `no se encontro el conhost.exe hijo del lanzador${
        lanzador ? ` ${lanzador.pid}` : ' (no se encontro lanzador.mjs hijo de con-limite)'
      }${errorListado ? `; ultimo error del listado: ${errorListado.message}` : ''}`,
    );
    vigilar(lanzador);
    vigilar(conhost);
    const suspension = suspenderProceso(scriptSuspender, conhost, false);
    assert.equal(
      suspension.estado,
      'suspendido',
      `no se pudo suspender el conhost ${conhost.pid}: ${JSON.stringify(suspension)}`,
    );
    suspendido = true;
    assert.equal(await estaVivo(procesoNieto), true);
    await fsp.writeFile(seguir, '');
    const codigo = await esperarCierre(cerrado, {
      limiteMs: 60000,
      descripcion: 'que con-limite termine tras crear seguir',
    });
    assert.equal(codigo, 0);
    await esperar(async () => !(await estaVivo(procesoNieto)), {
      limiteMs: 5000,
      descripcion: `que el nieto ${procesoNieto.pid} quede muerto`,
    });
    await esperar(async () => !(await estaVivo(conhost)), {
      limiteMs: 5000,
      descripcion: `que el conhost ${conhost.pid} quede cerrado`,
    });
    const contenido = await fsp.readFile(log, 'utf8');
    const lineas = contenido.trimEnd().split(/\r?\n/);
    assert.match(lineas[lineas.length - 1], /^\[con-limite\] fin codigo=0 segundos=\d+ cerrados=1$/);
  } finally {
    // Con pidEnUso y no con estaVivo, como en las demas limpiezas: si falla el
    // listado, estaVivo lanza y taparia el error de la prueba. Quien suspende o
    // cierra comprueba que sea el mismo.
    if (suspendido && (await pidEnUso(conhost.pid))) suspenderProceso(scriptSuspender, conhost, true);
    if (await estaVivo(hijo)) await matarArbol(hijo);
    if (lanzador && (await pidEnUso(lanzador.pid))) await matarArbol(lanzador);
    if (procesoNieto && (await pidEnUso(procesoNieto.pid))) await matarArbol(procesoNieto);
  }
}

test(
  'suspenderProceso no toca a un proceso con otra hora de inicio, aunque tenga su PID',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const script = await escribirScript(estado, 'suspender.ps1', SUSPENDER_PS1);
      // Devuelve lo que recibe: suspendido no contesta.
      const hijo = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      vigilar(hijo);
      let recibido = '';
      hijo.stdout.setEncoding('utf8');
      hijo.stdout.on('data', (trozo) => {
        recibido += trozo;
      });
      const contesta = (texto) =>
        esperar(() => recibido === texto, { limiteMs: 10000, descripcion: `que conteste ${texto}` });
      hijo.stdin.write('a');
      await contesta('a');

      const quien = await buscarProceso(hijo);
      assert.ok(quien, 'el hijo no esta vivo');
      const corridos = [-1, 1].map((ms) => ({ pid: quien.pid, inicioMs: quien.inicioMs + ms }));
      for (const corrido of corridos) {
        assert.equal(suspenderProceso(script, corrido).estado, 'es otro');
      }
      hijo.stdin.write('b');
      await contesta('ab');

      assert.equal(suspenderProceso(script, quien).estado, 'suspendido');
      hijo.stdin.write('c');
      for (const corrido of corridos) {
        assert.equal(suspenderProceso(script, corrido, true).estado, 'es otro');
      }
      await dormir(500);
      assert.equal(recibido, 'ab');

      assert.equal(suspenderProceso(script, quien, true).estado, 'reanudado');
      await contesta('abc');
    });
  },
);

test(
  'C2b: el conhost del lanzador se cierra en el arbol y no se cuenta aunque siga vivo',
  { skip: !WIN, timeout: 180000 },
  async () => {
    await conEstado((estado) => probarConhostSuspendido(estado));
  },
);

test(
  'C3: cierra el servidor que bash deja huerfano tras un intermediario',
  { skip: !WIN || !hayBash, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const servidor = await escribirScript(estado, 'servidor.mjs', SERVIDOR);
      const archivoPid = path.join(estado, 'servidor.pid');
      const puerto = await puertoLibre();
      const exec = process.execPath;
      const comprobar = `"${exec}" -e "const s=require('net').connect(${puerto},'127.0.0.1');s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1))"`;
      const guion = `("${exec}" "${servidor}" ${puerto} "${archivoPid}" &); for i in $(seq 1 200); do if ${comprobar}; then exit 0; fi; sleep 0.1; done; exit 1`;
      try {
        const resultado = await ejecutarArchivo(
          CON_LIMITE,
          ['--', 'bash', '-c', guion],
          { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
        );
        assert.equal(resultado.codigo, 0, resultado.errores);
        await esperar(async () => !(await puertoResponde(puerto)), {
          limiteMs: 5000,
          descripcion: `que el puerto ${puerto} deje de responder`,
        });
      } finally {
        await cerrarDeArchivo(archivoPid);
      }
    });
  },
);

test(
  'C4: con el tiempo agotado cierra el arbol y sale con 124',
  { skip: !WIN, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const arbol = await crearArbol(estado);
      const log = path.join(estado, 'log-tiempo.txt');
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--minutos',
          '0.05',
          '--log',
          log,
          '--',
          process.execPath,
          arbol.comandoDuerme,
          arbol.medio,
          arbol.nieto,
          arbol.archivoPid,
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      const procesoNieto = await leerPid(arbol.archivoPid);
      vigilar(procesoNieto);
      assert.equal(resultado.codigo, 124, resultado.errores);
      await esperar(async () => !(await estaVivo(procesoNieto)), {
        limiteMs: 5000,
        descripcion: `que el nieto ${procesoNieto.pid} quede muerto`,
      });
      const contenido = await fsp.readFile(log, 'utf8');
      assert.ok(contenido.includes('[con-limite] tiempo agotado tras 0.05 min'));
    });
  },
);

test(
  'C5: si matan a con-limite de golpe, el job se lleva al nieto',
  { skip: !WIN, timeout: 240000 },
  async () => {
    await conEstado(async (estado) => {
      // Caso A: se cierra solo a con-limite, sin su arbol.
      const arbol = await crearArbol(estado);
      const primera = lanzar(
        CON_LIMITE,
        ['--', process.execPath, arbol.comandoDuerme, arbol.medio, arbol.nieto, arbol.archivoPid],
        entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
      );
      vigilar(primera.hijo);
      let procesoNieto = null;
      try {
        procesoNieto = await leerPid(arbol.archivoPid);
        vigilar(procesoNieto);
        assert.equal(await estaVivo(procesoNieto), true);
        assert.equal(await matarSolo(primera.hijo), true);
        await esperar(async () => !(await estaVivo(procesoNieto)), {
          limiteMs: 10000,
          descripcion: `que el nieto ${procesoNieto.pid} muera tras matar a con-limite`,
        });
      } finally {
        if (await estaVivo(primera.hijo)) await matarArbol(primera.hijo);
        if (procesoNieto && (await pidEnUso(procesoNieto.pid))) await matarArbol(procesoNieto);
      }

      // Caso B: se cierra con su arbol al node intermedio que lanzo con-limite.
      const arbolB = await crearArbol(estado);
      // Es el mismo archivo del caso A: sin borrarlo se leeria el PID de su nieto.
      await fsp.rm(arbolB.archivoPid);
      const intermedio = await escribirScript(estado, 'intermedio.mjs', INTERMEDIO);
      const segunda = lanzar(
        intermedio,
        [
          CON_LIMITE,
          '--',
          process.execPath,
          arbolB.comandoDuerme,
          arbolB.medio,
          arbolB.nieto,
          arbolB.archivoPid,
        ],
        entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
      );
      vigilar(segunda.hijo);
      let procesoNietoB = null;
      try {
        procesoNietoB = await leerPid(arbolB.archivoPid);
        vigilar(procesoNietoB);
        assert.equal(await estaVivo(procesoNietoB), true);
        await matarArbol(segunda.hijo);
        await esperar(async () => !(await estaVivo(procesoNietoB)), {
          limiteMs: 10000,
          descripcion: `que el nieto ${procesoNietoB.pid} muera tras matar al padre`,
        });
      } finally {
        if (await estaVivo(segunda.hijo)) await matarArbol(segunda.hijo);
        if (procesoNietoB && (await pidEnUso(procesoNietoB.pid))) await matarArbol(procesoNietoB);
      }
    });
  },
);

test(
  'C6: si muere el ayudante, el comando muere y con-limite sale 1 con el aviso',
  { skip: !WIN, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const comando = await escribirScript(estado, 'escribe-pid.mjs', ESCRIBE_PID_DUERME);
      const archivoPid = path.join(estado, 'comando.pid');
      const { hijo, salida, cerrado } = lanzar(
        CON_LIMITE,
        ['--', process.execPath, comando, archivoPid],
        entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
      );
      vigilar(hijo);
      let procesoComando = null;
      try {
        procesoComando = await leerPid(archivoPid);
        vigilar(procesoComando);
        assert.equal(await estaVivo(procesoComando), true);
        const ayudante = await esperarHijo(hijo, /guardian\.ps1/, 'que aparezca el ayudante');
        assert.equal(await matarSolo(ayudante), true);
        const codigo = await esperarCierre(cerrado, {
          limiteMs: 30000,
          descripcion: 'que con-limite termine',
        });
        assert.equal(codigo, 1, salida.errores);
        assert.ok(
          salida.errores.includes(
            '[con-limite] el comando termino sin informar su codigo (job cerrado desde fuera)',
          ),
          salida.errores,
        );
        await esperar(async () => !(await estaVivo(procesoComando)), {
          limiteMs: 5000,
          descripcion: `que el comando ${procesoComando.pid} quede muerto`,
        });
      } finally {
        if (await estaVivo(hijo)) await matarArbol(hijo);
        if (procesoComando && (await pidEnUso(procesoComando.pid))) await matarArbol(procesoComando);
      }
    });
  },
);

test(
  'C7: no se cuelga si matan al ayudante o al lanzador en la ventana de asignacion',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const sale7 = await escribirScript(estado, 'sale-7.mjs', SALE_7);
      const env = entorno(estado, {
        PROCESOS_PRUEBA_SIN_OBSERVADOR: '1',
        ...entornoVentana(estado),
      });
      const soltar = path.join(estado, 'soltar');

      // Caso A: matan al ayudante en la ventana. El comando corre y sale 7.
      const primera = lanzar(
        CON_LIMITE_EN_VENTANA,
        ['--', process.execPath, sale7, path.join(estado, 'sale7.pid')],
        env,
      );
      vigilar(primera.hijo);
      try {
        await esperarHijo(primera.hijo, /lanzador\.mjs/, 'que aparezca el lanzador');
        const ayudante = await esperarHijo(primera.hijo, /guardian\.ps1/, 'que aparezca el ayudante');
        assert.equal(await matarSolo(ayudante), true);
        await fsp.writeFile(soltar, '');
        const codigo = await esperarCierre(primera.cerrado, {
          limiteMs: 30000,
          descripcion: 'que con-limite termine tras matar al ayudante',
        });
        assert.equal(codigo, 7, primera.salida.errores);
        assert.ok(
          primera.salida.errores.includes(
            '[con-limite] no se pudo asignar el comando al job: sin respuesta',
          ),
          primera.salida.errores,
        );
      } finally {
        if (await estaVivo(primera.hijo)) await matarArbol(primera.hijo);
      }

      // Caso B: matan al lanzador en la ventana. El comando nunca se lanza.
      await fsp.rm(soltar);
      const archivoPid = path.join(estado, 'nunca.pid');
      const segunda = lanzar(
        CON_LIMITE_EN_VENTANA,
        ['--', process.execPath, sale7, archivoPid],
        env,
      );
      vigilar(segunda.hijo);
      try {
        const lanzador = await esperarHijo(segunda.hijo, /lanzador\.mjs/, 'que aparezca el lanzador');
        assert.equal(await matarSolo(lanzador), true);
        const codigo = await esperarCierre(segunda.cerrado, {
          limiteMs: 30000,
          descripcion: 'que con-limite termine tras matar al lanzador',
        });
        assert.notEqual(codigo, 0, segunda.salida.errores);
        assert.equal(existsSync(archivoPid), false, 'el comando se lanzo igual');
      } finally {
        if (await estaVivo(segunda.hijo)) await matarArbol(segunda.hijo);
        await cerrarDeArchivo(archivoPid);
      }
    });
  },
);

test(
  'C8: sin job avisa y corre como hoy; con job el padre del comando es el lanzador',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const falla = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, '-e', "console.log('hola'); process.exit(3)"],
        { env: entorno(estado, { PROCESOS_PRUEBA_FALLA_JOB: '1' }) },
      );
      assert.equal(falla.codigo, 3, falla.errores);
      assert.equal(falla.salida.trim(), 'hola');
      const lineasJob = falla.errores
        .split(/\r?\n/)
        .filter((linea) => linea.includes('job'));
      assert.deepEqual(lineasJob, [
        '[con-limite] job no disponible: se sigue solo con el observador',
      ]);

      const ppid = await escribirScript(estado, 'ppid.mjs', ESCRIBE_PPID);
      const archivoSinJob = path.join(estado, 'ppid-sin-job.txt');
      const sinJob = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, ppid, archivoSinJob],
        { env: entorno(estado, { PROCESOS_SIN_JOB: '1' }) },
      );
      assert.equal(sinJob.codigo, 0, sinJob.errores);
      assert.doesNotMatch(sinJob.errores, /job/i);
      assert.equal(Number(readFileSync(archivoSinJob, 'utf8').trim()), sinJob.pid);

      const archivoConJob = path.join(estado, 'ppid-con-job.txt');
      const conJob = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, ppid, archivoConJob],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(conJob.codigo, 0, conJob.errores);
      const ppidReal = Number(readFileSync(archivoConJob, 'utf8').trim());
      assert.notEqual(ppidReal, conJob.pid);
      assert.ok(ppidReal > 0);
    });
  },
);

test(
  'C9: con job se mantienen codigos, argumentos, shell, salida grande y stdin cerrado',
  { skip: !WIN, timeout: 180000 },
  async () => {
    await conEstado(async (estado) => {
      for (const esperado of [0, 3, 255, 3221225477]) {
        const resultado = await ejecutarArchivo(
          CON_LIMITE,
          ['--', process.execPath, '-e', `process.exit(${esperado})`],
          { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
        );
        assert.equal(resultado.codigo, esperado, resultado.errores);
      }

      const inexistente = await ejecutarArchivo(
        CON_LIMITE,
        ['--', 'comando-que-no-existe-xyz', 'arg'],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(inexistente.codigo, 127, inexistente.errores);
      assert.match(inexistente.errores, /\[con-limite\] error del comando: .*/);

      const args = await escribirScript(
        estado,
        'args.mjs',
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
      );
      const argumento = 'a b "c" tildes-ñandú %PATH% fin\\';
      const conArgs = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, args, argumento],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(conArgs.codigo, 0, conArgs.errores);
      assert.deepEqual(JSON.parse(conArgs.salida), [argumento]);

      const shell = await ejecutarArchivo(
        CON_LIMITE,
        ['--', 'echo hola-shell'],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(shell.codigo, 0, shell.errores);
      assert.match(shell.salida, /hola-shell/);

      const log = path.join(estado, 'log-grande.txt');
      const grande = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--log',
          log,
          '--',
          process.execPath,
          '-e',
          "process.stdout.write('x'.repeat(2097152));",
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(grande.codigo, 0, grande.errores);
      const contenido = await fsp.readFile(log, 'utf8');
      assert.ok(contenido.startsWith('x'.repeat(2097152)), `el log mide ${contenido.length}`);
      assert.match(
        contenido,
        /\[con-limite\] fin codigo=0 segundos=\d+ cerrados=0\r?\n$/,
      );

      const cerrada = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--',
          process.execPath,
          '-e',
          "process.stdin.resume(); process.stdin.on('end', () => { console.log('entrada-cerrada'); process.exit(0); });",
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(cerrada.codigo, 0, cerrada.errores);
      assert.match(cerrada.salida, /entrada-cerrada/);
    });
  },
);

function ejecutarLanzador(argumentos, { entrada }) {
  return new Promise((resolver) => {
    const hijo = spawn(process.execPath, [LANZADOR, ...argumentos], {
      cwd: RAIZ,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let fd3 = '';
    let salida = '';
    let errores = '';
    hijo.stdio[3].setEncoding('utf8');
    hijo.stdio[3].on('data', (trozo) => {
      fd3 += trozo;
    });
    hijo.stdout.setEncoding('utf8');
    hijo.stderr.setEncoding('utf8');
    hijo.stdout.on('data', (trozo) => {
      salida += trozo;
    });
    hijo.stderr.on('data', (trozo) => {
      errores += trozo;
    });
    hijo.on('close', (codigo) => {
      resolver({ codigo: codigo === null ? -1 : codigo, fd3, salida, errores });
    });
    hijo.stdin.end(entrada);
  });
}

test(
  'C10: el lanzador sin byte en stdin no lanza nada y con byte informa el codigo',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const marca = path.join(estado, 'marca.txt');
      const crea = `require('fs').writeFileSync(${JSON.stringify(marca)}, 'x')`;
      const sinByte = await ejecutarLanzador([process.execPath, '-e', crea], { entrada: '' });
      assert.equal(sinByte.codigo, 125, sinByte.errores);
      assert.equal(existsSync(marca), false);

      const conByte = await ejecutarLanzador([process.execPath, '-e', crea], { entrada: 'x' });
      assert.equal(conByte.codigo, 0, conByte.errores);
      assert.equal(existsSync(marca), true);
      assert.match(conByte.fd3, /(^|\r?\n)codigo 0(\r?\n|$)/);
    });
  },
);

// Lee lineas de stdout de un hijo sin perder ninguna y sin esperas fijas.
function leerLineasDe(hijo) {
  const recibidas = [];
  const esperadores = [];
  let pendiente = '';
  hijo.stdout.setEncoding('utf8');
  hijo.stdout.on('data', (trozo) => {
    pendiente += trozo;
    let corte;
    while ((corte = pendiente.indexOf('\n')) !== -1) {
      const linea = pendiente.slice(0, corte).replace(/\r$/, '');
      pendiente = pendiente.slice(corte + 1);
      if (esperadores.length > 0) esperadores.shift()(linea);
      else recibidas.push(linea);
    }
  });
  return () =>
    recibidas.length > 0
      ? Promise.resolve(recibidas.shift())
      : new Promise((resolver) => esperadores.push(resolver));
}

async function siguienteLinea(siguiente, { limiteMs = 5000 } = {}) {
  let limite = null;
  try {
    return await Promise.race([
      siguiente(),
      new Promise((_, rechazar) => {
        limite = setTimeout(
          () => rechazar(new Error('no llego la linea del ayudante a tiempo')),
          limiteMs,
        );
      }),
    ]);
  } finally {
    if (limite) clearTimeout(limite);
  }
}

test(
  'p1b-C1: una respuesta atrasada de asignar no la toma cerrar',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const marca = path.join(estado, 'ok-atrasado.txt');
      const falso = await escribirScript(estado, 'ayudante-atrasado.cjs', AYUDANTE_ATRASADO);
      let job = null;
      let dormilon = null;
      try {
        dormilon = durmiente();
        vigilar(dormilon);
        job = await arrancarJob({ ayudante: [process.execPath, falso, marca], plazoMs: 500 });
        assert.ok(job, 'iniciarJob devolvio null con el ayudante falso');
        vigilar(job);
        const inicio = Date.now();
        const asignado = await job.asignar(dormilon.pid);
        const ms = Date.now() - inicio;
        assert.equal(asignado, false);
        assert.ok(ms >= 400 && ms < 1400, `asignar tardo ${ms} ms`);
        await esperar(() => existsSync(marca), {
          limiteMs: 5000,
          descripcion: 'que llegue el ok atrasado del ayudante',
        });
        assert.deepEqual(await job.cerrar(), [11, 22]);
      } finally {
        if (job) {
          await job.cerrar();
          if (await pidEnUso(job.pid)) await matarSolo(job);
        }
        if (dormilon && (await estaVivo(dormilon))) await matarArbol(dormilon);
      }
    });
  },
);

test(
  'p1b-C2: asignar y cerrar a la vez se encolan y no se pisan',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const registro = path.join(estado, 'recibidas.txt');
      const falso = await escribirScript(estado, 'ayudante-orden.cjs', AYUDANTE_ORDEN);
      let job = null;
      let dormilon = null;
      try {
        dormilon = durmiente();
        vigilar(dormilon);
        // Por encima del tope de abajo: esperar el plazo entero tambien falla.
        job = await arrancarJob({ ayudante: [process.execPath, falso, registro], plazoMs: 2500 });
        assert.ok(job, 'iniciarJob devolvio null con el ayudante falso');
        vigilar(job);
        const inicio = Date.now();
        const [asignado, cerrados] = await Promise.all([job.asignar(dormilon.pid), job.cerrar()]);
        const ms = Date.now() - inicio;
        assert.equal(asignado, true);
        assert.deepEqual(cerrados, [33]);
        assert.ok(ms < 2000, `las dos peticiones tardaron ${ms} ms`);
        const lineas = readFileSync(registro, 'utf8').trim().split(/\r?\n/);
        assert.equal(lineas[0], `asignar ${dormilon.pid}`);
        assert.equal(lineas[1], 'cerrar');
      } finally {
        if (job) {
          await job.cerrar();
          if (await pidEnUso(job.pid)) await matarSolo(job);
        }
        if (dormilon && (await estaVivo(dormilon))) await matarArbol(dormilon);
      }
    });
  },
);

test(
  'p1b-C3: cerrar recibe la ultima linea aunque el ayudante muera enseguida',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const falso = await escribirScript(estado, 'ayudante-sale.cjs', AYUDANTE_SALE);
      for (let vuelta = 1; vuelta <= 20; vuelta++) {
        let job = null;
        try {
          job = await arrancarJob({ ayudante: [process.execPath, falso], plazoMs: 500 });
          assert.ok(job, `vuelta ${vuelta}: iniciarJob devolvio null`);
          vigilar(job);
          assert.deepEqual(await job.cerrar(), [44, 55], `vuelta ${vuelta}`);
        } finally {
          if (job) {
            await job.cerrar();
            if (await pidEnUso(job.pid)) await matarSolo(job);
          }
        }
      }
    });
  },
);

test(
  'p1b-C4: cerrar sin respuesta devuelve null, mata al ayudante y es idempotente',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const registro = path.join(estado, 'recibidas.txt');
      const falso = await escribirScript(estado, 'ayudante-mudo.cjs', AYUDANTE_MUDO);
      let job = null;
      try {
        job = await arrancarJob({ ayudante: [process.execPath, falso, registro], plazoMs: 500 });
        assert.ok(job, 'iniciarJob devolvio null con el ayudante falso');
        vigilar(job);
        assert.equal(await estaVivo(job), true);
        const inicio = Date.now();
        const primero = await job.cerrar();
        const ms = Date.now() - inicio;
        assert.equal(primero, null);
        assert.ok(ms < 1500, `cerrar tardo ${ms} ms`);
        await esperar(async () => !(await estaVivo(job)), {
          limiteMs: 2000,
          descripcion: 'que el ayudante falso muera tras vencer cerrar',
        });
        const leerRegistro = () =>
          existsSync(registro)
            ? readFileSync(registro, 'utf8').trim().split(/\r?\n/).filter(Boolean)
            : [];
        const antes = leerRegistro();
        const inicioSegundo = Date.now();
        assert.equal(await job.cerrar(), null);
        const msSegundo = Date.now() - inicioSegundo;
        assert.ok(msSegundo < 100, `la segunda llamada tardo ${msSegundo} ms`);
        assert.equal(antes.filter((linea) => linea === 'cerrar').length, 1);
        assert.deepEqual(leerRegistro(), antes, 'la segunda llamada escribio al ayudante');
      } finally {
        if (job) {
          await job.cerrar();
          if (await pidEnUso(job.pid)) await matarSolo(job);
        }
      }
    });
  },
);

test(
  'p1b-C5: el ayudante real rechaza pids invalidos sin morir',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      let job = null;
      let dormilon = null;
      let guardian = null;
      try {
        job = await arrancarJob();
        assert.ok(job, 'iniciarJob devolvio null en Windows');
        vigilar(job);
        for (const valor of [0, -3, 1.5, 'x']) {
          assert.equal(
            await job.asignar(valor),
            false,
            `asignar(${JSON.stringify(valor)}) no devolvio false`,
          );
        }
        assert.equal(await estaVivo(job), true, 'el ayudante murio con los valores invalidos');
        dormilon = durmiente();
        vigilar(dormilon);
        assert.equal(await job.asignar(dormilon.pid), true);

        const ruta = path.join(RAIZ, 'lib', 'guardian.ps1');
        guardian = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ruta],
          { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
        );
        vigilar(guardian);
        const siguiente = leerLineasDe(guardian);
        assert.equal(await siguienteLinea(siguiente, { limiteMs: 30000 }), 'listo');
        guardian.stdin.write('asignar abc\n');
        assert.equal(await siguienteLinea(siguiente), 'error 87');
        assert.equal(await estaVivo(guardian), true, 'el ayudante murio con el pid invalido');
        guardian.stdin.write('cerrar\n');
        assert.match(await siguienteLinea(siguiente), /^cerrados/);
      } finally {
        if (dormilon && (await estaVivo(dormilon))) await matarArbol(dormilon);
        if (job) {
          await job.cerrar();
          if (await pidEnUso(job.pid)) await matarSolo(job);
        }
        if (guardian && (await estaVivo(guardian))) await matarSolo(guardian);
      }
    });
  },
);

test(
  'p1b-C6: con-limite no deja temporizadores si finalizar entra durante la asignacion',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const comando = await escribirScript(estado, 'duerme.mjs', ESCRIBE_PID_DUERME);
      const archivoPid = path.join(estado, 'comando.pid');
      const { hijo, salida, cerrado } = lanzar(
        CON_LIMITE_EN_VENTANA,
        ['--minutos', '5', '--', process.execPath, comando, archivoPid],
        entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1', ...entornoVentana(estado) }),
      );
      vigilar(hijo);
      let lanzador = null;
      try {
        lanzador = await esperarHijo(hijo, /lanzador\.mjs/, 'que aparezca el lanzador');
        vigilar(lanzador);
        assert.equal(await matarSolo(lanzador), true);
        await esperarCierre(cerrado, {
          limiteMs: 20000,
          descripcion: 'que con-limite termine tras matar al lanzador',
        });
        assert.ok(
          existsSync(path.join(estado, 'termino-solo')),
          `quedo un temporizador vivo y con-limite tuvo que forzar su salida: ${salida.errores}`,
        );
        // Criterio: 1 s despues de que sale, no queda ningun registro.
        await dormir(1000);
        const registros = (await fsp.readdir(estado)).filter((nombre) =>
          /^\d+-\d+\.json$/.test(nombre),
        );
        assert.deepEqual(registros, []);
      } finally {
        if (await estaVivo(hijo)) await matarArbol(hijo);
        await cerrarDeArchivo(archivoPid);
      }
    });
  },
);
