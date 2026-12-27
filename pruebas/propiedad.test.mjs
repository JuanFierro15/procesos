// A quien cierra con-limite de verdad, con job y sin el, y que dice de cada uno.
// Las fallas del ayudante se provocan con una copia de la herramienta en la que
// se cambia una linea de lib/guardian.cs.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { esWindows, iniciarJob } from '../lib/procesos.mjs';
import {
  CON_LIMITE,
  CON_LIMITE_EN_VENTANA,
  RAIZ,
  arrancarJob,
  borrarEstado,
  buscarEnArbol,
  buscarPorComando,
  buscarProceso,
  crearEstado,
  durmiente,
  durmienteVigilado,
  ejecutarArchivo,
  entorno,
  entornoVentana,
  escribirScript,
  esperar,
  esperarCierre,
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

const SOLO_WINDOWS = { skip: !esWindows() && 'solo Windows', timeout: 180000 };
const EN_TODOS = { timeout: 180000 };

afterEach(limpiarVigilados);

// Deja un proceso desacoplado vivo: directo, o por un intermediario que muere
// enseguida. Escribe su PID y sale con 3 cuando existe `seguir`.
//
// Al ayudante lo mira por su PID suelto: solo mira, y listar para comparar la hora le
// daria tiempo de morir.
const COMANDO = `
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [, yo, carpeta, modo] = process.argv;
if (modo === 'duerme') {
  setInterval(() => {}, 1000);
} else if (modo === 'intermediario') {
  spawnSync(process.execPath, [yo, carpeta, 'medio'], { windowsHide: true });
} else {
  const hijo = spawn(process.execPath, [yo, carpeta, 'duerme'], { stdio: 'ignore', detached: true, windowsHide: true });
  hijo.unref();
  writeFileSync(path.join(carpeta, 'hijo.pid'), hijo.pid + '\\n');
}
if (modo === 'directo' && existsSync(path.join(carpeta, 'ayudante.pid'))) {
  let estado = 'vivo';
  try { process.kill(Number(readFileSync(path.join(carpeta, 'ayudante.pid'), 'utf8')), 0); } catch { estado = 'muerto'; }
  console.log('ayudante ' + estado);
}
if (modo !== 'medio') {
  setInterval(() => { if (modo !== 'duerme' && existsSync(path.join(carpeta, 'seguir'))) process.exit(3); }, 50);
}
`;

// Se precarga en con-limite: en Windows otro proceso no le puede mandar una senal.
const SENAL = `
import { existsSync } from 'node:fs';
const sondeo = setInterval(() => {
  if (!existsSync(${'ARCHIVO'})) return;
  clearInterval(sondeo);
  process.emit('SIGTERM');
}, 50);
sondeo.unref();
`;

async function conEstado(accion) {
  const estado = await crearEstado();
  try {
    await accion(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

// Copia con-limite y cambia lineas de guardian.cs. Devuelve la carpeta.
async function copiaCon(estado, cambios) {
  const carpeta = path.join(estado, 'copia');
  await fsp.mkdir(carpeta);
  await fsp.copyFile(CON_LIMITE, path.join(carpeta, 'con-limite.mjs'));
  await fsp.cp(path.join(RAIZ, 'lib'), path.join(carpeta, 'lib'), { recursive: true });
  const archivo = path.join(carpeta, 'lib', 'guardian.cs');
  let texto = (await fsp.readFile(archivo, 'utf8')).replace(/\r\n/g, '\n');
  for (const [antes, despues] of cambios) {
    assert.equal(texto.split(antes).length, 2, `no esta una sola vez en guardian.cs: ${antes}`);
    texto = texto.replace(antes, () => despues);
  }
  await fsp.writeFile(archivo, texto);
  return carpeta;
}

// En Windows no se puede reemplazar el registro mientras la prueba lo lee: con-limite
// avisa y lo escribe en la vuelta siguiente. Ese aviso es de la prueba, no del cierre.
const sinChoque = (errores) =>
  errores.replace(/^\[con-limite\] no se pudo escribir el registro: E(PERM|ACCES|BUSY): .*, rename .*\r?\n/gm, '');

// Arranca una corrida con un ajeno lanzado mientras corre, y espera a que el
// comando deje a su hijo.
async function arrancar(estado, { modo = 'directo', opciones = [], node = [CON_LIMITE], extra = {} } = {}) {
  const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
  const corrida = spawn(process.execPath, [...node, ...opciones, '--', process.execPath, comando, estado, modo], {
    cwd: RAIZ,
    env: entorno(estado, extra),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  vigilar(corrida);
  let errores = '';
  const yo = { proceso: corrida, salida: '', get errores() { return sinChoque(errores); } };
  corrida.stdout.on('data', (trozo) => { yo.salida += trozo; });
  corrida.stderr.on('data', (trozo) => { errores += trozo; });
  const cerrado = new Promise((resolver) => corrida.on('close', resolver));
  yo.fin = () => esperarCierre(cerrado, { limiteMs: 90000, descripcion: 'que con-limite termine' });
  yo.seguir = () => fsp.writeFile(path.join(estado, 'seguir'), '');
  const archivoPid = path.join(estado, 'hijo.pid');
  await esperar(async () => Number(await fsp.readFile(archivoPid, 'utf8').catch(() => 0)) > 0, {
    limiteMs: 60000,
    descripcion: `el hijo del comando: ${yo.errores}`,
  });
  yo.hijo = await vigilarProceso(await leerPid(archivoPid));
  assert.ok(yo.hijo, 'el hijo no esta vivo');
  yo.ajeno = await durmienteVigilado();
  yo.registrado = () =>
    esperar(
      async () => {
        const [registro] = await registrosDe(estado);
        return Boolean(registro?.datos?.descendientes.some((uno) => uno.pid === yo.hijo.pid));
      },
      { limiteMs: 60000, descripcion: 'que el registro traiga al hijo' },
    );
  return yo;
}

const lineasDe = (texto) => texto.trimEnd().split(/\r?\n/);
const lineaDe = ({ pid, nombre, inicioMs }) =>
  `[con-limite] cerrado pid=${pid} nombre=${nombre} inicio=${new Date(inicioMs).toISOString()}`;

// Las lineas de cerrados del log. Comprueba su forma y que la ultima las cuente.
async function leerLog(archivo, codigo) {
  const lineas = lineasDe(await fsp.readFile(archivo, 'utf8'));
  const cerrados = lineas.filter((linea) => linea.startsWith('[con-limite] cerrado '));
  for (const linea of cerrados) {
    assert.match(linea, /^\[con-limite\] cerrado pid=\d+ nombre=\S* inicio=(\d{4}-\d\d-\d\dT[\d:.]+Z|desconocido)$/);
    assert.doesNotMatch(linea, /conhost/i);
  }
  assert.match(lineas.at(-1), new RegExp(`^\\[con-limite\\] fin codigo=${codigo} segundos=\\d+ cerrados=${cerrados.length}$`));
  return cerrados;
}

// Con job el hijo cuelga de un intermediario que ninguna lista vio, y el cierre
// por identidad esta anulado: lo que se cierra, lo cierra el job. Sin job lo
// lanza el comando. `cuantos`: lo que se cierra ademas del hijo.
for (const [variante, conJob, extra] of [
  ['con job', true, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1', PROCESOS_PRUEBA_FALLA_CIERRE: '1' }],
  ['sin job', false, { PROCESOS_SIN_JOB: '1' }],
]) {
  for (const [motivo, codigo, cuantos] of [
    ['al terminar', 3, 0],
    ['por tiempo', 124, conJob ? 2 : 1],
    ['por una senal', 130, conJob ? 2 : 1],
  ]) {
    test(`${variante}, ${motivo} se cierra al hijo y no al ajeno, y el log dice a quien`, conJob ? SOLO_WINDOWS : EN_TODOS, async () => {
      await conEstado(async (estado) => {
        const log = path.join(estado, 'log.txt');
        const pedido = path.join(estado, 'senal');
        const senal = await escribirScript(estado, 'senal.mjs', SENAL.replace('ARCHIVO', JSON.stringify(pedido)));
        const corrida = await arrancar(estado, {
          modo: conJob ? 'intermediario' : 'directo',
          opciones: ['--log', log, ...(codigo === 124 ? ['--minutos', '0.2'] : [])],
          node: ['--import', pathToFileURL(senal).href, CON_LIMITE],
          extra,
        });
        // En Linux y macOS al hijo hay que verlo antes de que muera su padre.
        if (!esWindows()) await corrida.registrado();
        if (codigo === 3) await corrida.seguir();
        if (codigo === 130) await fsp.writeFile(pedido, '');
        assert.equal(await corrida.fin(), codigo, corrida.errores);
        assert.equal(corrida.errores, '');
        assert.equal(await estaVivo(corrida.hijo), false);
        assert.equal(await estaVivo(corrida.ajeno), true);
        const cerrados = await leerLog(log, codigo);
        assert.equal(cerrados.length, cuantos + 1, cerrados.join('\n'));
        assert.ok(cerrados.includes(lineaDe(corrida.hijo)), cerrados.join('\n'));
        assert.equal((await registrosDe(estado)).length, 0);
      });
    });
  }

  test(`${variante} y sin --log, los cerrados salen por los errores`, conJob ? SOLO_WINDOWS : EN_TODOS, async () => {
    await conEstado(async (estado) => {
      const corrida = await arrancar(estado, { modo: conJob ? 'intermediario' : 'directo', extra });
      if (!esWindows()) await corrida.registrado();
      await corrida.seguir();
      assert.equal(await corrida.fin(), 3);
      assert.equal(corrida.errores, `${lineaDe(corrida.hijo)}\n`);
      assert.equal(corrida.salida, '');
      assert.equal(await estaVivo(corrida.hijo), false);
      assert.equal(await estaVivo(corrida.ajeno), true);
    });
  });
}

test('con job, si con-limite muere de golpe se cierran los suyos y nada mas', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const corrida = await arrancar(estado, { modo: 'intermediario', extra: { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' } });
    assert.equal(await matarSolo(corrida.proceso), true);
    await esperar(async () => !(await estaVivo(corrida.hijo)), { limiteMs: 15000, descripcion: 'que muera el hijo' });
    assert.equal(await estaVivo(corrida.ajeno), true);
  });
});

test('el job solo acepta a un hijo de quien lanzo al ayudante, y dice quienes eran los miembros', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
    // Este nombre no se puede escribir con la pagina de codigos de la consola.
    const raro = path.join(estado, 'ñandú 日本.exe');
    await fsp.copyFile(process.execPath, raro);
    const propio = spawn(raro, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    vigilar(propio);
    const intermedio = spawn(process.execPath, [comando, estado, 'directo'], { stdio: 'ignore', windowsHide: true });
    vigilar(intermedio);
    const nieto = await vigilarProceso(await leerPid(path.join(estado, 'hijo.pid')));
    assert.ok(nieto, 'el nieto no esta vivo');
    const visto = await vigilarProceso(propio);
    assert.ok(visto, 'el propio no esta vivo');
    const salio = new Promise((resolver) => propio.on('exit', resolver));

    const job = await iniciarJob();
    try {
      assert.equal(await job.asignar(nieto.pid), false);
      assert.equal(job.respuestaAsignacion, 'error 5');
      assert.equal(await job.asignar(propio.pid), true);
      assert.deepEqual(job.miembros, []);
      const pids = await job.cerrar();
      assert.deepEqual(job.miembros.map(({ pid }) => pid), pids);
      assert.deepEqual(
        job.miembros.find(({ pid }) => pid === propio.pid),
        { pid: propio.pid, inicioMs: visto.inicioMs, nombre: 'ñandú 日本.exe' },
      );
    } finally {
      await job.cerrar();
    }
    await esperarCierre(salio, { limiteMs: 15000, descripcion: 'que muera el asignado' });
    assert.equal(await estaVivo(nieto), true);
    await matarArbol(intermedio);
  });
});

test('el host de consola del asignado queda en el job, ya exista o todavia no', SOLO_WINDOWS, async () => {
  const hostDe = async (pid) => (await procesos()).find((uno) => uno.ppid === pid && uno.nombre === 'conhost.exe');
  // Los pares se asignan apenas nacen, y depende del momento: se prueba con varios.
  const probar = async (_, n) => {
    const job = await iniciarJob();
    const { pid } = vigilar(durmiente());
    try {
      if (n % 2 === 1) await esperar(() => hostDe(pid), { descripcion: 'el host de consola' });
      assert.equal(await job.asignar(pid), true);
      const host = await hostDe(pid);
      assert.ok(host, `${pid} no tiene host de consola`);
      const pids = await job.cerrar();
      assert.ok(pids.includes(host.pid), `${host.pid} no esta en ${pids}`);
    } finally {
      await job.cerrar();
    }
  };
  await Promise.all(Array.from({ length: 6 }, probar));
});

// P0 abre una consola, deja ahi a otro programa y termina. El host de esa consola
// sigue diciendo que su padre es P0. Asignar con ese PID a quien la usa es lo que se
// veria si Windows le diera al asignado el PID de P0.
const CONSOLA_COMPARTIDA = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition ([IO.File]::ReadAllText('GUARDIAN'))
function llamar($nombre, $argumentos) {
  [Guardian].GetMethod($nombre, [Reflection.BindingFlags]'NonPublic,Static').Invoke($null, $argumentos)
}
function abrir($id) { [Diagnostics.Process]::GetProcessById($id).Handle }
$job = llamar 'CreateJobObject' @([IntPtr]::Zero, $null)
[void](llamar 'AsignarConsola' @($job, (abrir USUARIO), [int]P0))
'compartida: ' + (llamar 'Miembros' @(,$job))
'suya: ' + (llamar 'EsSuConsola' @((abrir HOST), (abrir DUENO), [int]DUENO))
'de otro PID: ' + (llamar 'EsSuConsola' @((abrir HOST), (abrir DUENO), [int]P0))
'no es un host: ' + (llamar 'EsSuConsola' @((abrir DUENO), (abrir PRUEBA), [int]PRUEBA))
`;

test('el host de una consola compartida no entra en el job aunque el PID de su padre se repita', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const usuario = await escribirScript(estado, 'usuario.mjs', 'setTimeout(() => {}, 60000);\n');
    // El primer texto entre comillas de start es un titulo.
    const p0 = spawn('cmd.exe', ['/d', '/s', '/c', `"start "" /b "${process.execPath}" "${usuario}""`], {
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    await new Promise((resolver) => p0.on('exit', resolver));
    let quien = null;
    await esperar(async () => (quien = await buscarPorComando(usuario)), { descripcion: 'el que se queda en la consola' });
    vigilar(quien);
    assert.deepEqual([quien.ppid, quien.nombre], [p0.pid, 'node.exe']);
    const dueno = await durmienteVigilado();
    let hosts = [];
    await esperar(
      async () => {
        const lista = await procesos();
        hosts = [p0.pid, dueno.pid].map((pid) => lista.find((uno) => uno.ppid === pid && uno.nombre === 'conhost.exe'));
        return hosts.every(Boolean);
      },
      { descripcion: 'los dos hosts de consola' },
    );
    assert.ok(hosts[0].inicioMs <= quien.inicioMs, 'el host ya existia');
    const valores = { GUARDIAN: path.join(RAIZ, 'lib', 'guardian.cs'), USUARIO: quien.pid, P0: p0.pid, HOST: hosts[1].pid, DUENO: dueno.pid, PRUEBA: process.pid };
    const guion = CONSOLA_COMPARTIDA.replace(/GUARDIAN|USUARIO|P0|HOST|DUENO|PRUEBA/g, (clave) => String(valores[clave]).replaceAll("'", "''"));
    const archivo = await escribirScript(estado, 'consola.ps1', guion);
    const { stdout, stderr } = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', archivo],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.deepEqual(lineasDe(stdout), ['compartida: ', 'suya: True', 'de otro PID: False', 'no es un host: False'], stderr);
  });
});

test('descartar mata al ayudante sin cerrar a nadie, y repetirlo no hace nada', SOLO_WINDOWS, async () => {
  const job = await arrancarJob();
  assert.ok(job, 'no arranco el ayudante');
  vigilar(job);
  const ajeno = await durmienteVigilado();
  assert.equal(await estaVivo(job), true);
  await job.descartar();
  assert.equal(await estaVivo(job), false);
  await job.descartar();
  assert.equal(await job.asignar(ajeno.pid), false);
  assert.equal(await job.cerrar(), null);
  assert.equal(await estaVivo(ajeno), true);
});

test('de un PID que ya no es del job no se dan ni la hora ni el nombre', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const ajeno = await durmienteVigilado();
    const copia = await copiaCon(estado, [['string antes = Miembros(job);', `string antes = "${ajeno.pid},2147483587";`]]);
    const { iniciarJob: iniciarCopia } = await import(pathToFileURL(path.join(copia, 'lib', 'procesos.mjs')).href);
    const job = await iniciarCopia();
    assert.deepEqual(await job.cerrar(), [ajeno.pid, 2147483587]);
    assert.deepEqual(job.miembros, [
      { pid: ajeno.pid, inicioMs: 0, nombre: '' },
      { pid: 2147483587, inicioMs: 0, nombre: '' },
    ]);
    assert.equal(await estaVivo(ajeno), true);
  });
});

test('un miembro que no se pudo abrir se nombra por su PID, sin inventarle la hora', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const copia = await copiaCon(estado, [['OpenProcess(CONSULTAR, false, int.Parse(pid))', 'IntPtr.Zero']]);
    const log = path.join(estado, 'log.txt');
    const corrida = await arrancar(estado, {
      modo: 'intermediario',
      opciones: ['--log', log],
      node: [path.join(copia, 'con-limite.mjs')],
      extra: { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' },
    });
    await corrida.seguir();
    assert.equal(await corrida.fin(), 3, corrida.errores);
    const cerrados = await leerLog(log, 3);
    assert.ok(cerrados.includes(`[con-limite] cerrado pid=${corrida.hijo.pid} nombre= inicio=desconocido`), cerrados.join('\n'));
  });
});

const ANOTA_PID = (estado) => [
  'Decir("listo");',
  `File.WriteAllText(@"${path.join(estado, 'ayudante.pid')}", System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); Decir("listo");`,
];

for (const [caso, cambio, respuesta] of [
  ['no responde', 'System.Threading.Thread.Sleep(9000); int error = Asignar(job, pid);', 'sin respuesta'],
  ['responde error', 'int error = 5;', 'error 5'],
  // En estos dos el lanzador queda en el job y muere con el ayudante.
  ['resulta pero no responde', 'int error = Asignar(job, pid); System.Threading.Thread.Sleep(9000);', 'sin respuesta'],
  ['resulta y el ayudante muere', 'int error = Asignar(job, pid); System.Diagnostics.Process.GetCurrentProcess().Kill();', 'sin respuesta'],
]) {
  test(`si la asignacion ${caso}, el ayudante muere antes de lanzar el comando y se sigue sin job`, SOLO_WINDOWS, async () => {
    await conEstado(async (estado) => {
      const copia = await copiaCon(estado, [ANOTA_PID(estado), ['int error = Asignar(job, pid);', cambio]]);
      const corrida = await arrancar(estado, { node: [path.join(copia, 'con-limite.mjs')] });
      await corrida.registrado();
      await corrida.seguir();
      assert.equal(await corrida.fin(), 3, corrida.errores);
      assert.equal(corrida.salida.trim(), 'ayudante muerto');
      assert.deepEqual(lineasDe(corrida.errores), [
        `[con-limite] no se pudo asignar el comando al job: ${respuesta}`,
        lineaDe(corrida.hijo),
      ]);
      assert.equal(await estaVivo(corrida.hijo), false);
      assert.equal(await estaVivo(corrida.ajeno), true);
      assert.equal((await registrosDe(estado)).length, 0);
    });
  });
}

// Si no se deja matar, Node lo avisa con un 'error' en ese mismo momento.
test('un error del lanzador ya descartado no corta la corrida del comando', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const copia = await copiaCon(estado, [['int error = Asignar(job, pid);', 'int error = 5;']]);
    const preparado = await escribirScript(estado, 'no-muere.mjs', `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = childProcess.spawn;
childProcess.spawn = (programa, argumentos, opciones) => {
  const hijo = original(programa, argumentos, opciones);
  if (/lanzador\\.mjs$/.test(argumentos[0])) {
    const matar = hijo.kill.bind(hijo);
    hijo.kill = (senal) => { matar(senal); hijo.emit('error', new Error('kill EPERM')); return false; };
  }
  return hijo;
};
syncBuiltinESMExports();
`);
    const corrida = await arrancar(estado, {
      node: ['--import', pathToFileURL(preparado).href, path.join(copia, 'con-limite.mjs')],
    });
    await corrida.registrado();
    await corrida.seguir();
    assert.equal(await corrida.fin(), 3, corrida.errores);
    assert.deepEqual(lineasDe(corrida.errores), [
      '[con-limite] no se pudo asignar el comando al job: error 5',
      lineaDe(corrida.hijo),
    ]);
  });
});

test('una senal antes de la asignacion descarta el job y cierra al lanzador, que no llega a correr nada', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const pedido = path.join(estado, 'senal');
    const senal = await escribirScript(estado, 'senal.mjs', SENAL.replace('ARCHIVO', JSON.stringify(pedido)));
    const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
    const corrida = spawn(
      process.execPath,
      ['--import', pathToFileURL(senal).href, ...CON_LIMITE_EN_VENTANA, '--', process.execPath, comando, estado, 'directo'],
      { cwd: RAIZ, env: entorno(estado, entornoVentana(estado)), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    vigilar(corrida);
    let errores = '';
    corrida.stderr.on('data', (trozo) => { errores += trozo; });
    const cerrado = new Promise((resolver) => corrida.on('close', resolver));
    let lanzador = null;
    await esperar(
      async () => {
        const [registro] = await registrosDe(estado);
        lanzador = registro?.datos?.descendientes.find((uno) => /lanzador\.mjs/.test(uno.comando)) ?? null;
        return lanzador !== null;
      },
      { limiteMs: 60000, descripcion: 'que el registro traiga al lanzador' },
    );
    const procesoLanzador = await buscarEnArbol(corrida, (uno) => uno.pid === lanzador.pid);
    assert.ok(procesoLanzador);
    vigilar(procesoLanzador);
    await fsp.writeFile(pedido, '');
    assert.equal(await esperarCierre(cerrado, { limiteMs: 60000 }), 130, errores);
    assert.equal(sinChoque(errores), `${lineaDe(lanzador)}\n`);
    assert.equal(await estaVivo(procesoLanzador), false);
    assert.equal(existsSync(path.join(estado, 'hijo.pid')), false, 'el comando se lanzo igual');
    assert.equal(existsSync(path.join(estado, 'termino-solo')), true, 'con-limite tuvo que forzar su salida');
  });
});

test('una senal mientras la asignacion no responde descarta al lanzador, y el comando no corre', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const pedido = path.join(estado, 'senal');
    const asignado = path.join(estado, 'asignado');
    const senal = await escribirScript(estado, 'senal.mjs', SENAL.replace('ARCHIVO', JSON.stringify(pedido)));
    const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
    const copia = await copiaCon(estado, [[
      'int error = Asignar(job, pid);',
      `int error = Asignar(job, pid); File.WriteAllText(@"${asignado}", ""); System.Threading.Thread.Sleep(9000);`,
    ]]);
    const corrida = spawn(
      process.execPath,
      ['--import', pathToFileURL(senal).href, path.join(copia, 'con-limite.mjs'), '--', process.execPath, comando, estado, 'directo'],
      { cwd: RAIZ, env: entorno(estado), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    vigilar(corrida);
    let errores = '';
    corrida.stderr.on('data', (trozo) => { errores += trozo; });
    const cerrado = new Promise((resolver) => corrida.on('close', resolver));
    await esperar(async () => existsSync(asignado), { limiteMs: 60000, descripcion: 'que el ayudante asigne' });
    await fsp.writeFile(pedido, '');
    assert.equal(await esperarCierre(cerrado, { limiteMs: 60000 }), 130, errores);
    assert.deepEqual(lineasDe(sinChoque(errores)), ['[con-limite] no se pudo asignar el comando al job: sin respuesta']);
    assert.equal(existsSync(path.join(estado, 'hijo.pid')), false, 'el comando se lanzo igual');
    assert.equal((await registrosDe(estado)).length, 0);
  });
});

// Se mata al ayudante y Windows cierra a los miembros. Solo se nombra a los que
// trajo la lista final y se comprobo que ya no estan.
for (const [caso, extra, cuantos, aviso] of [
  ['', {}, 3, null],
  [' y falla la lista final', { PROCESOS_PRUEBA_FALLA_LISTA: '1' }, 0, /no se pudo listar procesos al terminar; el registro queda/],
  [' y no se puede comprobar', { PROCESOS_PRUEBA_LISTADO: 'bien,bien,falla,falla' }, 0, /no se pudo comprobar el cierre: .*; el registro queda/s],
]) {
  test(`si el job no responde al cerrar${caso}, igual se cierran los suyos y no el ajeno`, SOLO_WINDOWS, async () => {
    await conEstado(async (estado) => {
      const copia = await copiaCon(estado, [['linea == "cerrar"', 'linea == "nunca"']]);
      const log = path.join(estado, 'log.txt');
      const corrida = await arrancar(estado, {
        opciones: ['--minutos', '0.2', '--log', log],
        node: [path.join(copia, 'con-limite.mjs')],
        extra: { PROCESOS_PRUEBA_FALLA_CIERRE: '1', ...extra },
      });
      await corrida.registrado();
      assert.equal(await corrida.fin(), 124, corrida.errores);
      assert.match(corrida.errores, /\[con-limite\] el job no respondio al cerrar\n/);
      if (aviso) assert.match(corrida.errores, aviso);
      await esperar(async () => !(await estaVivo(corrida.hijo)), { limiteMs: 10000, descripcion: 'que muera el hijo' });
      assert.equal(await estaVivo(corrida.ajeno), true);
      const cerrados = await leerLog(log, 124);
      assert.equal(cerrados.length, cuantos, cerrados.join('\n'));
      if (cuantos > 0) assert.ok(cerrados.includes(lineaDe(corrida.hijo)), cerrados.join('\n'));
      assert.equal((await registrosDe(estado)).length, aviso ? 1 : 0);
    });
  });
}

test('un miembro del job que sigue vivo se avisa, queda en el registro y no se cuenta', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const copia = await copiaCon(estado, [
      ['TerminateJobObject(job, 1);\n        Decir', 'Decir'],
      ['LimitFlags = 0x2000;', 'LimitFlags = 0;'],
    ]);
    const log = path.join(estado, 'log.txt');
    const corrida = await arrancar(estado, {
      modo: 'intermediario',
      opciones: ['--log', log],
      node: [path.join(copia, 'con-limite.mjs')],
      extra: { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' },
    });
    await corrida.seguir();
    assert.equal(await corrida.fin(), 3, corrida.errores);
    // Al salir con-limite muere igual: Node tiene su propio job para sus hijos.
    assert.equal(corrida.errores, `[con-limite] siguen vivos: ${corrida.hijo.pid} node.exe; el registro queda para huerfanos.mjs\n`);
    assert.deepEqual(await leerLog(log, 3), []);
    const [registro] = await registrosDe(estado);
    assert.deepEqual(registro.datos.descendientes, [corrida.hijo]);
  });
});

test('con job, si no se puede comprobar el cierre, el registro nombra al que ninguna lista vio', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const corrida = await arrancar(estado, {
      modo: 'intermediario',
      extra: { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1', PROCESOS_PRUEBA_LISTADO: 'bien,bien,falla,falla' },
    });
    await corrida.seguir();
    assert.equal(await corrida.fin(), 3, corrida.errores);
    assert.match(corrida.errores, /no se pudo comprobar el cierre: .*; el registro queda para huerfanos\.mjs/s);
    const [registro] = await registrosDe(estado);
    const { pid, inicioMs, nombre } = corrida.hijo;
    assert.deepEqual(registro.datos.descendientes.filter((uno) => uno.pid === pid), [{ pid, inicioMs, nombre }]);
  });
});

// Mientras el lanzador arranca, Windows da como host de su consola a con-limite. Si
// el PID de quien creo a con-limite lo reuso el lanzador, comparar el padre no basta:
// aqui se quita esa comparacion.
test('con-limite nunca entra en su propio job', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const copia = await copiaCon(estado, [['if (!EsSuConsola(h, p, pid)) continue;', '']]);
    const corrida = await ejecutarArchivo(path.join(copia, 'con-limite.mjs'), ['--', process.execPath, '-e', 'process.exit(3)'], {
      env: entorno(estado),
    });
    assert.deepEqual([corrida.codigo, corrida.errores], [3, '']);
  });
});

// Al que Windows crea solo no se lo cuenta. Este se llama igual, pero lo lanzo el
// comando por un intermediario que ya murio: solo lo trae la lista final.
test('con job, un conhost.exe que no es el host de consola se nombra y se cuenta', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const log = path.join(estado, 'log.txt');
    const falso = path.join(estado, 'conhost.exe');
    await fsp.copyFile(process.execPath, falso);
    const comando = await escribirScript(estado, 'consola.mjs', `
import { spawn, spawnSync } from 'node:child_process';
const [, yo, falso, modo] = process.argv;
if (modo === 'medio') {
  spawn(falso, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true }).unref();
} else {
  spawnSync(process.execPath, [yo, falso, 'medio'], { windowsHide: true });
  process.exit(3);
}
`);
    const corrida = await ejecutarArchivo(CON_LIMITE, ['--log', log, '--', process.execPath, comando, falso], {
      env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
    });
    assert.equal(corrida.codigo, 3, corrida.errores);
    const texto = await fsp.readFile(log, 'utf8');
    assert.match(texto, /^\[con-limite\] cerrado pid=\d+ nombre=conhost\.exe inicio=\S+Z\n\[con-limite\] fin codigo=3 segundos=\d+ cerrados=1\n$/);
  });
});

test('con job y sin lista final, el host de consola se reconoce por su nombre', SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const log = path.join(estado, 'log.txt');
    const corrida = await arrancar(estado, {
      modo: 'intermediario',
      opciones: ['--minutos', '0.2', '--log', log],
      extra: { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1', PROCESOS_PRUEBA_FALLA_LISTA: '1' },
    });
    assert.equal(await corrida.fin(), 124, corrida.errores);
    // El lanzador, el comando y su hijo.
    assert.equal((await leerLog(log, 124)).length, 3);
  });
});

test('sin job, si falla la lista final se cierra a los ya reconocidos y quedan en el registro', EN_TODOS, async () => {
  await conEstado(async (estado) => {
    const log = path.join(estado, 'log.txt');
    const corrida = await arrancar(estado, {
      opciones: ['--log', log],
      extra: { PROCESOS_SIN_JOB: '1', PROCESOS_PRUEBA_FALLA_LISTA: '1' },
    });
    await corrida.registrado();
    await corrida.seguir();
    assert.equal(await corrida.fin(), 3, corrida.errores);
    assert.match(corrida.errores, /no se pudo listar procesos al terminar; el registro queda para huerfanos\.mjs/);
    assert.equal(await estaVivo(corrida.hijo), false);
    assert.equal(await estaVivo(corrida.ajeno), true);
    assert.deepEqual(await leerLog(log, 3), [lineaDe(corrida.hijo)]);
    const [registro] = await registrosDe(estado);
    assert.ok(registro.datos.descendientes.some((uno) => uno.pid === corrida.hijo.pid && uno.inicioMs === corrida.hijo.inicioMs));
  });
});

test('sin job, el comando que ninguna lista trajo no figura en el registro ni con hora en el log', EN_TODOS, async () => {
  await conEstado(async (estado) => {
    const log = path.join(estado, 'log.txt');
    const corrida = await arrancar(estado, {
      opciones: ['--minutos', '0.2', '--log', log],
      extra: { PROCESOS_SIN_JOB: '1', PROCESOS_PRUEBA_SIN_OBSERVADOR: '1', PROCESOS_PRUEBA_FALLA_LISTA: '1' },
    });
    const [durante] = await registrosDe(estado);
    assert.equal(durante.datos.version, 2);
    assert.deepEqual(durante.datos.descendientes, []);
    assert.equal(await corrida.fin(), 124, corrida.errores);
    const cerrados = await leerLog(log, 124);
    assert.equal(cerrados.length, 1);
    assert.match(cerrados[0], esWindows() ? / nombre=node\.exe inicio=desconocido$/ : / nombre=node inicio=desconocido$/);
    assert.notEqual(Number(/pid=(\d+)/.exec(cerrados[0])[1]), corrida.hijo.pid);
    const [registro] = await registrosDe(estado);
    assert.deepEqual(registro.datos.descendientes, []);
    // El hijo no se pudo reconocer: queda vivo.
    assert.equal(await estaVivo(corrida.hijo), true);
  });
});

// Hace parecer que otro tuvo el PID del comando y dejo un hijo ajeno: lo lanza en
// uno de los dos bordes y en las listas le cambia el ppid. Los bordes son mientras
// se lanza el comando y apenas con-limite recibe el aviso de que termino; entre los
// dos nadie mas puede tener ese PID.
const PID_REUSADO = `
import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = childProcess.spawn;
const cambio = { pid: 0, ppid: 0 };
const filtro = "const [p, h, ...a] = process.argv.slice(1); const r = require('child_process').spawnSync('powershell.exe', a, { encoding: 'utf8', windowsHide: true, maxBuffer: 1e9 });" +
  "const l = JSON.parse(r.stdout); for (const x of l) if (x.pid === Number(h)) x.ppid = Number(p); console.log(JSON.stringify(l));";
childProcess.spawn = (programa, argumentos, opciones) => {
  if (cambio.pid > 0 && argumentos.at(-1).includes('Get-CimInstance')) {
    return original(process.execPath, ['-e', filtro, String(cambio.ppid), String(cambio.pid), ...argumentos], opciones);
  }
  const lanzarAjeno = () => {
    const ajeno = original(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true, windowsHide: true });
    ajeno.unref();
    cambio.pid = ajeno.pid;
    writeFileSync(AJENO, String(ajeno.pid));
  };
  const esComando = programa === process.execPath;
  if (esComando && MIENTRAS) {
    // Que nazca claramente despues de la hora de antes de lanzar.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    lanzarAjeno();
  }
  const hijo = original(programa, argumentos, opciones);
  if (esComando) cambio.ppid = hijo.pid;
  if (esComando && !MIENTRAS) hijo.once('exit', () => process.nextTick(lanzarAjeno));
  return hijo;
};
syncBuiltinESMExports();
`;

for (const [cuando, mientras] of [['despues de su fin', 'false'], ['mientras se lanzaba', 'true']]) test(`sin job, no se cierra al que cuelga del PID del comando pero nacio ${cuando}`, SOLO_WINDOWS, async () => {
  await conEstado(async (estado) => {
    const archivo = path.join(estado, 'ajeno.pid');
    const preparado = await escribirScript(
      estado,
      'reusado.mjs',
      PID_REUSADO.replace('AJENO', JSON.stringify(archivo)).replaceAll('MIENTRAS', mientras),
    );
    const corrida = await arrancar(estado, {
      node: ['--import', pathToFileURL(preparado).href, CON_LIMITE],
      extra: { PROCESOS_SIN_JOB: '1', PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' },
    });
    await corrida.seguir();
    const codigo = await corrida.fin();
    const ajeno = await vigilarProceso(await leerPid(archivo));
    assert.equal(codigo, 3, corrida.errores);
    assert.ok(ajeno, 'se cerro al ajeno');
    // El hijo de verdad si se cierra: la lista cambiada se leyo bien.
    assert.equal(corrida.errores, `${lineaDe(corrida.hijo)}\n`);
  });
});

// Retiene la primera consulta del observador, que se pide antes de lanzar el
// comando, y la entrega despues con lo que diga `tarde.json`. En Linux y macOS la
// primera consulta es la de con-limite: se demora para que esa salga a tiempo.
const LISTA_TARDE = `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = childProcess.spawn;
const windows = process.platform === 'win32';
const carpeta = CARPETA;
const retenida = \`
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const [carpeta, windows] = process.argv.slice(1);
const espera = setInterval(() => {
  if (!existsSync(carpeta + '/tarde.json')) return;
  clearInterval(espera);
  const lista = JSON.parse(readFileSync(carpeta + '/tarde.json', 'utf8'));
  const dePs = ({ pid, ppid, inicioMs, comando }) => [pid, ppid, String(new Date(inicioMs)).slice(0, 24), comando].join(' ');
  console.log(windows ? JSON.stringify(lista) : lista.map(dePs).join(String.fromCharCode(10)));
  writeFileSync(carpeta + '/entregada', '');
  if (windows) setInterval(() => {}, 1000);
}, 50);
\`;
let consultas = 0;
childProcess.spawn = (programa, argumentos, opciones) => {
  const retener = () => original(process.execPath, ['-e', retenida, carpeta, windows ? '1' : ''], opciones);
  if (windows && programa === 'powershell.exe' && argumentos.at(-1).includes('ReadLine')) return retener();
  if (programa === 'ps' && ++consultas === 1) return original('sh', ['-c', 'sleep 1; exec ps "$@"', 'sh', ...argumentos], opciones);
  if (programa === 'ps' && consultas === 2) return retener();
  return original(programa, argumentos, opciones);
};
syncBuiltinESMExports();
`;

test('sin job, una lista pedida antes de lanzar el comando no cuenta aunque llegue despues', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const pedido = path.join(estado, 'senal');
    const senal = await escribirScript(estado, 'senal.mjs', SENAL.replace('ARCHIVO', JSON.stringify(pedido)));
    const tarde = await escribirScript(estado, 'tarde.mjs', LISTA_TARDE.replace('CARPETA', JSON.stringify(estado)));
    const corrida = await arrancar(estado, {
      node: ['--import', pathToFileURL(senal).href, '--import', pathToFileURL(tarde).href, CON_LIMITE],
      extra: { PROCESOS_SIN_JOB: '1' },
    });
    // En esa lista el PID del comando era de otro, que era el padre del ajeno.
    const comando = await buscarEnArbol(corrida.proceso, (uno) => uno.pid === corrida.hijo.ppid);
    assert.ok(comando, 'el comando no esta vivo');
    const lista = [comando, { ...corrida.ajeno, ppid: comando.pid }];
    await fsp.writeFile(path.join(estado, 'tarde.tmp'), JSON.stringify(lista));
    await fsp.rename(path.join(estado, 'tarde.tmp'), path.join(estado, 'tarde.json'));
    await esperar(async () => existsSync(path.join(estado, 'entregada')), { descripcion: 'que se entregue la lista' });
    await new Promise((resolver) => setTimeout(resolver, 500));
    await fsp.writeFile(pedido, '');
    assert.equal(await corrida.fin(), 130, corrida.errores);
    assert.equal(await estaVivo(corrida.ajeno), true, 'se cerro al ajeno');
    assert.equal(await estaVivo(corrida.hijo), false);
    assert.deepEqual(lineasDe(corrida.errores).sort(), [lineaDe(comando), lineaDe(corrida.hijo)].sort());
  });
});

test('si no se pudo leer la hora propia, el registro lleva la del arranque', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    // con-limite empieza a correr 4 s despues de nacer.
    const lento = await escribirScript(estado, 'lento.mjs', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);\n');
    const corrida = await arrancar(estado, {
      node: ['--import', pathToFileURL(lento).href, CON_LIMITE],
      extra: { PROCESOS_PRUEBA_LISTADO: 'falla,falla' },
    });
    const real = await buscarProceso(corrida.proceso);
    assert.ok(real, 'con-limite no esta vivo');
    const [registro] = await registrosDe(estado);
    const diferencia = Math.abs(registro.datos.inicioMs - real.inicioMs);
    assert.ok(diferencia <= 2000, `${diferencia} ms`);
    await corrida.seguir();
    assert.equal(await corrida.fin(), 3, corrida.errores);
  });
});
