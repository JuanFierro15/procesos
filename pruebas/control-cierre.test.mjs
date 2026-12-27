// Fuera de ayudas.mjs las pruebas no cierran a nadie con una orden propia: por un PID
// suelto se puede cerrar un programa ajeno. Las ayudas ya rechazan un PID; este control
// lee las pruebas y busca lo que no pasa por ellas.
//
// hijo.kill() de un ChildProcess si vale: es del proceso que lanzo la prueba.
//
// Limite: busca textos, para atrapar un descuido. No sigue a process con otro nombre
// (const p = process) ni ve una orden que se arma uniendo textos.

import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { RAIZ, borrarEstado, crearEstado } from './ayudas.mjs';

const AYUDAS = 'pruebas/ayudas.mjs';

// Este archivo tambien se revisa: aqui las ordenes van partidas, con [ ] o con ~.
const entera = (texto) => texto.replaceAll('~', '');

const ORDENES = [
  /\b(task[k]ill|ts[k]ill|stop-proces[s]|spp[s]|p[k]ill|kil[l]all)\b/gi,
  /\bprocess\s*\??\.\s*kill\b/gi,
  // Sacado de process: const { ki~ll } = process, o importado del modulo.
  /\bkill\b[^{]*\}\s*(=|from)[^;]*\bprocess\b/g,
  // kill como orden de una terminal: seguido de lo que cierra, o solo entre comillas.
  // Lo segundo encuentra tambien process['ki~ll'].
  /(?<![\w.])kill(\.exe)?(['"`]|[ \t]+[-$%\d'"`(@\\])/gi,
  /\|\s*kill\b/gi,
  // El metodo de .NET. PowerShell no distingue mayusculas; en .mjs, .kill() es de Node.
  /\.\s*Kill\s*\(/g,
  // ps solo tras un parentesis: tambien puede ser el nombre de una variable.
  /(\$([\w:{}.]|\[(\[[^\]]*\]|[^[\]])*\])+|(\b(Get-Process|gps|GetProcessById|GetCurrentProcess)|\(\s*ps)\b.*)\s*\.\s*kill\s*\(/gi,
];

const SIMULADO = 'simulado: se reemplaza y se restaura';
const NOMBRE = 'solo se nombra';
const EXCEPCIONES = [
  ['pruebas/ayudas.test.mjs', 'const original = process~.kill;', SIMULADO],
  ['pruebas/ayudas.test.mjs', 'process~.kill = falso;', SIMULADO],
  ['pruebas/ayudas.test.mjs', 'process~.kill = original;', SIMULADO],
  ['pruebas/ayudas.test.mjs', 'kill: process~.kill,', SIMULADO],
  ['pruebas/ayudas.test.mjs', 'process~.kill = (pid, senal) =>', SIMULADO],
  ['pruebas/ayudas.test.mjs', 'process~.kill = originales.kill;', SIMULADO],
  ['pruebas/ayudas.test.mjs', 'process~.kill = (...senal) =>', SIMULADO],
  ['pruebas/ayudas.test.mjs', '/taskki~ll/i', 'simulado: rechaza esa orden'],
  ['pruebas/ayudas.test.mjs', 'process~.kill(pid, 0) que no lanza', NOMBRE],
  ['pruebas/ayudas.test.mjs', 'sin llamar a process~.kill', NOMBRE],
  ['pruebas-verificador-vivo/vivo.test.mjs', '// Reemplaza process~.kill', NOMBRE],
  ['pruebas-verificador-vivo/vivo.test.mjs', 'const killOriginal = process~.kill;', SIMULADO],
  ['pruebas-verificador-vivo/vivo.test.mjs', 'process~.kill = killFalso;', SIMULADO],
  ['pruebas-verificador-vivo/vivo.test.mjs', 'process~.kill = killOriginal;', SIMULADO],
  ['pruebas/observados.test.mjs', "process~.kill(process.pid, 'SIGKILL');", 'el guion se cierra a si mismo'],
  [
    'pruebas/propiedad.test.mjs',
    "process~.kill(Number(readFileSync(path.join(carpeta, 'ayudante.pid'), 'utf8')), 0)",
    'solo mira si el ayudante ya murio, sin darle tiempo',
  ],
  [
    'pruebas/propiedad.test.mjs',
    'System.Diagnostics.Process.GetCurrentProcess().Ki~ll()',
    'el ayudante se cierra a si mismo',
  ],
].map(([archivo, texto, motivo]) => ({ archivo, texto: entera(texto), motivo }));

function buscarOrdenes(contenido) {
  return ORDENES.flatMap((orden) => [...contenido.matchAll(orden)]).map((hallada) => ({
    linea: contenido.slice(0, hallada.index).split('\n').length,
    texto: hallada[0],
  }));
}

// Los .mjs de pruebas*/, sin ayudas.mjs. Uno que no se puede leer es un error.
async function leerPruebas(raiz) {
  const archivos = new Map();
  for (const carpeta of await fsp.readdir(raiz, { withFileTypes: true })) {
    if (!carpeta.isDirectory() || !carpeta.name.startsWith('pruebas')) continue;
    for (const nombre of await fsp.readdir(path.join(raiz, carpeta.name), { recursive: true })) {
      const archivo = `${carpeta.name}/${nombre.replaceAll('\\', '/')}`;
      if (!archivo.endsWith('.mjs') || archivo === AYUDAS) continue;
      const contenido = await fsp.readFile(path.join(raiz, archivo), 'utf8');
      // En UTF-16 cada letra comun trae un NUL y no se encontraria ninguna orden.
      if (contenido.includes('\0')) throw new Error(`${archivo} no esta en UTF-8`);
      archivos.set(archivo, contenido);
    }
  }
  return archivos;
}

// Una linea por cada orden que no cubre una excepcion y por cada excepcion que no cubre
// ninguna orden.
async function revisar(raiz, excepciones) {
  const archivos = await leerPruebas(raiz);
  const problemas = [];
  for (const { archivo, texto, motivo } of excepciones) {
    const contenido = archivos.get(archivo) ?? '';
    const resto = contenido.replaceAll(texto, ' '.repeat(texto.length));
    if (buscarOrdenes(resto).length === buscarOrdenes(contenido).length) {
      problemas.push(`${archivo}: excepcion sin usar (${motivo}): ${texto}`);
    }
    archivos.set(archivo, resto);
  }
  for (const [archivo, contenido] of archivos) {
    for (const { linea, texto } of buscarOrdenes(contenido)) problemas.push(`${archivo}:${linea}: ${texto}`);
  }
  return problemas;
}

// Revisa una carpeta con esos archivos.
async function revisarCon(contenidos, excepciones = []) {
  const estado = await crearEstado();
  try {
    for (const [archivo, contenido] of Object.entries(contenidos)) {
      await fsp.mkdir(path.dirname(path.join(estado, archivo)), { recursive: true });
      await fsp.writeFile(path.join(estado, archivo), contenido);
    }
    return await revisar(estado, excepciones);
  } finally {
    await borrarEstado(estado);
  }
}

test('ninguna prueba cierra procesos con una orden propia', async () => {
  assert.deepEqual(await revisar(RAIZ, EXCEPCIONES), []);
});

test('detecta cada orden de cierre, sin distinguir mayusculas, y dice donde esta', async () => {
  const ordenes = [
    "spawnSync('taskki~ll', ['/PID', pid]);",
    "exec('TASKKI~LL.exe /F /PID 5');",
    "exec('tski~ll 5');",
    'Stop~-Process -Id $id',
    'stop~-process $id',
    'Get-Process node | sp~ps',
    "exec('pki~ll node');",
    "exec('killa~ll node');",
    "process~.kill(pid, 'SIGKILL');",
    'process~?.kill(pid);',
    "process['ki~ll'](pid);",
    'process?.["ki~ll"](pid);',
    'process~\n  .kill(pid);',
    'process~. kill(pid);',
    'process~.\n  kill(pid);',
    'const matar = Process~.Kill;',
    'const { ki~ll } = process;',
    'const {ki~ll}=process;',
    'const { pid, ki~ll: matar } = globalThis.process;',
    'const { a: { ki~ll } } = process;',
    "const { ki~ll }=await import('node:process');",
    "import { ki~ll } from 'node:process';",
    'import { ki~ll as matar, pid }\n  from "process";',
    "spawn('ki~ll', ['-9', pid]);",
    'spawn(`ki~ll`, [pid]);',
    "spawn('/bin/ki~ll', [pid]);",
    'spawn("ki~ll.exe", [pid]);',
    'ki~ll.exe -f 5',
    "exec('ki~ll -9 ' + pid);",
    "exec('KI~LL -TERM 5');",
    'exec(`ki~ll ${pid}`);',
    "exec('ki~ll ' + pid);",
    'sh -c "sleep 1; ki~ll 5"',
    'ki~ll "$pid"',
    'ki~ll  $pid',
    'ki~ll\t%1',
    'ki~ll `$pid',
    'ki~ll (Get-Process node)',
    'ki~ll @(5, 6)',
    'exec("ki~ll \\"$pid\\"");',
    'Get-Process node | ki~ll',
    'Get-Process node |ki~ll',
    'Get-Process node |  KI~LL',
    '$p.Ki~ll()',
    '$p.ki~ll()',
    '$p  .  ki~ll()',
    '$p.ki~ll  ()',
    '$lista[].ki~ll()',
    '$lista[0].ki~ll($true)',
    "$h['a'].ki~ll()",
    '$h["a b"].hijo.ki~ll()',
    '$h[$i[0]].ki~ll()',
    '$h[$i[]].ki~ll()',
    "$h[$n['a']].ki~ll()",
    '$lista[[int]$i].ki~ll()',
    '${env:uno}.hijo.ki~ll ()',
    '(Get-Process -Id 5).Ki~ll()',
    '(get-process -Id 5).ki~ll()',
    '(Get-Process -Id 5)\n  .ki~ll()',
    '(gps node).ki~ll()',
    'gps.ki~ll()',
    '(ps -Id 5).ki~ll()',
    '(  ps -Id 5).ki~ll()',
    '[Diagnostics.Process]::GetProcessById(5).ki~ll()',
    'Process.GetCurrentProcess().ki~ll();',
    'proceso.Ki~ll();',
    'proceso.  Ki~ll();',
    'proceso.Ki~ll  ();',
  ].map(entera);
  for (const orden of ordenes) {
    const problemas = await revisarCon({ 'pruebas/una.test.mjs': `\n// uno\n${orden}\n` });
    assert.ok(problemas.length > 0, `no detecta: ${orden}`);
    for (const problema of problemas) assert.match(problema, /^pruebas\/una\.test\.mjs:3: ./, orden);
  }
});

test('no confunde a un ChildProcess ni a un nombre parecido con una orden', async () => {
  const contenido = `
hijo.kill();
hijo.kill('SIGKILL');
corrida.proceso.kill('SIGTERM');
durmiente().kill();
unProcess.kill();
hijo.kill = () => false;
const matar = hijo.kill.bind(hijo);
const falso = { kill: () => true };
const { kill } = falso;
hijo.emit('error', new Error('kill EPERM'));
// un kill que no lanza, killFalso, skill
mytaskkill(hijo); taskkiller(hijo);
unProcess.killed || process.killed;
const { skill } = process;
const { killed } = process;
import { kill } from './subprocess.mjs';
const { kill } = processes;
const { kill } = new Process();
const { kill } = otro; process.exit();
const { kill } = otro; const { pid } = process;
const kill = process;
cerrar({ kill }, process.pid);
// hijo.kill (el de Node)
kill-exe $x
ps | killer
Kill(5);
proceso.Killed;
$.kill();
miGps.kill();
gpsx.kill();
// gps: kill(5)
$p.killed
$a[0]; hijos[1].kill();
$a[hijos[0].kill()]
$a[b[0]]; hijos[[1]].kill();
if (programa === 'ps') hijo.kill();
const ps = lanzar(); ps.kill();
for (const p of ps) p.kill();
await matarSolo(hijo);
`;
  assert.deepEqual(await revisarCon({ 'pruebas/una.test.mjs': contenido }), []);
});

test('revisa todas las carpetas de pruebas y sus subcarpetas, y solo ayudas.mjs queda fuera', async () => {
  const orden = entera('process~.kill(5);\n');
  const problemas = await revisarCon({
    'pruebas/ayudas.mjs': orden,
    'pruebas/una.test.mjs': orden,
    'pruebas/dentro/ayudas.mjs': orden,
    'pruebas/notas.txt': orden,
    'pruebas-otras/ayudas.mjs': orden,
    'pruebas-otras/ultima.test.mjs': `${orden}${orden}`,
    'lib/procesos.mjs': orden,
    'pruebas.mjs': orden,
  });
  assert.deepEqual(problemas.sort(), [
    entera('pruebas-otras/ayudas.mjs:1: process~.kill'),
    entera('pruebas-otras/ultima.test.mjs:1: process~.kill'),
    entera('pruebas-otras/ultima.test.mjs:2: process~.kill'),
    entera('pruebas/dentro/ayudas.mjs:1: process~.kill'),
    entera('pruebas/una.test.mjs:1: process~.kill'),
  ]);
});

test('una excepcion vale para su texto y en su archivo, y la que ya no se usa falla', async () => {
  const orden = entera('process~.kill(5);');
  const otra = entera('process~.kill(6);');
  const contenidos = {
    'pruebas/una.test.mjs': `${orden}\n${orden} ${otra}\n`,
    'pruebas/otra.test.mjs': `${orden}\nhijo.kill();\n`,
  };
  const excepcion = (archivo, texto) => ({ archivo, texto, motivo: 'porque si' });
  const problemas = await revisarCon(contenidos, [
    excepcion('pruebas/una.test.mjs', orden),
    excepcion('pruebas/una.test.mjs', entera('process~.kill(7);')),
    // Esta en el archivo, pero no es una orden.
    excepcion('pruebas/otra.test.mjs', 'hijo.kill();'),
    excepcion('pruebas/borrada.test.mjs', orden),
  ]);
  assert.deepEqual(problemas.sort(), [
    entera('pruebas/una.test.mjs: excepcion sin usar (porque si): process~.kill(7);'),
    'pruebas/otra.test.mjs: excepcion sin usar (porque si): hijo.kill();',
    `pruebas/borrada.test.mjs: excepcion sin usar (porque si): ${orden}`,
    entera('pruebas/otra.test.mjs:1: process~.kill'),
    entera('pruebas/una.test.mjs:2: process~.kill'),
  ].sort());
});

test('un archivo que no se puede leer es un error', async () => {
  const estado = await crearEstado();
  try {
    // Una carpeta con ese nombre no se puede leer como archivo.
    await fsp.mkdir(path.join(estado, 'pruebas', 'roto.mjs'), { recursive: true });
    await assert.rejects(revisar(estado, []), { code: 'EISDIR' });
  } finally {
    await borrarEstado(estado);
  }
});

test('un archivo que no esta en UTF-8 es un error: no se podria revisar', async () => {
  for (const [inicio, girar] of [['\ufeff', false], ['', false], ['\ufeff', true]]) {
    const contenido = Buffer.from(entera(`${inicio}taskki~ll /PID 5`), 'utf16le');
    if (girar) contenido.swap16();
    await assert.rejects(revisarCon({ 'pruebas/una.test.mjs': contenido }), {
      name: 'Error',
      message: /pruebas\/una\.test\.mjs no esta en UTF-8/,
    });
  }
});
