// Biblioteca compartida por con-limite.mjs y huerfanos.mjs.
//
// - lista los procesos del equipo (Windows: Get-CimInstance Win32_Process; otros: ps)
// - observa los procesos durante una corrida con un solo proceso de PowerShell en Windows
// - reconoce los procesos que son de una corrida (crearPropios)
// - elige los procesos huerfanos que hay que listar (funcion pura)
// - cierra procesos por identidad
//
// Un proceso se identifica por PID y hora de inicio: Windows reutiliza los PID.

import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOLERANCIA_INICIO_MS = 2000;
export const POLL_MS_DEFECTO = 2000;
// Cuanto puede ir atrasado Date.now() respecto a la hora de inicio que da Windows:
// Node parte de una hora que Windows actualiza cada 15,6 ms y la corrige cada minuto.
export const MARGEN_RELOJ_MS = 20;
export const EDAD_NAVEGADOR_MIN_DEFECTO = 10;
export const NOMBRES_NAVEGADOR = ['chrome', 'msedge', 'chromium', 'headless_shell'];

export function esWindows() {
  return process.platform === 'win32';
}

// Dos horas de inicio son la misma si difieren en 2 s o menos.
export function mismoInicio(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= TOLERANCIA_INICIO_MS;
}

// Si a y b son el mismo proceso. Windows da la hora exacta; ps la redondea al
// segundo y puede variarla, por eso ahi se toleran 2 s.
export function mismaIdentidad(a, b, windows = esWindows()) {
  if (!a || !b || a.pid !== b.pid) return false;
  if (windows) return Number.isFinite(a.inicioMs) && a.inicioMs === b.inicioMs;
  return mismoInicio(a.inicioMs, b.inicioMs);
}

export function carpetaHerramienta() {
  return path.resolve(fileURLToPath(new URL('..', import.meta.url)));
}

// PROCESOS_ESTADO o la carpeta estado/ junto a la herramienta.
export function carpetaEstado(entorno = process.env) {
  const deEntorno = entorno ? entorno.PROCESOS_ESTADO : undefined;
  if (typeof deEntorno === 'string' && deEntorno.trim() !== '') {
    return path.resolve(deEntorno.trim());
  }
  return path.join(carpetaHerramienta(), 'estado');
}

// PROCESOS_POLL_MS: un valor no numerico, 0 o negativo usa 2000.
export function intervaloPollMs(valor = process.env.PROCESOS_POLL_MS) {
  const texto = typeof valor === 'number' ? String(valor) : typeof valor === 'string' ? valor.trim() : '';
  const n = texto === '' ? NaN : Number(texto);
  if (!Number.isFinite(n) || n <= 0) return POLL_MS_DEFECTO;
  return Math.max(1, Math.floor(n));
}

// PROCESOS_EDAD_NAVEGADOR_MIN en milisegundos (10 min por defecto).
export function edadNavegadorMs(valor = process.env.PROCESOS_EDAD_NAVEGADOR_MIN) {
  const texto = typeof valor === 'number' ? String(valor) : typeof valor === 'string' ? valor.trim() : '';
  const n = texto === '' ? NaN : Number(texto);
  const minutos = Number.isFinite(n) && n >= 0 ? n : EDAD_NAVEGADOR_MIN_DEFECTO;
  return minutos * 60000;
}

export function nombreRegistro(pid, inicioMs) {
  return `${pid}-${inicioMs}.json`;
}

function normalizarBruto(bruto) {
  if (!bruto || typeof bruto !== 'object') return null;
  const pid = Number(bruto.pid);
  const ppid = Number(bruto.ppid);
  const inicioMs = Number(bruto.inicioMs);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!Number.isFinite(inicioMs)) return null;
  return {
    pid,
    ppid: Number.isInteger(ppid) ? ppid : 0,
    nombre: typeof bruto.nombre === 'string' ? bruto.nombre : '',
    comando: typeof bruto.comando === 'string' ? bruto.comando : '',
    inicioMs,
  };
}

// Convierte una lista JSON (objeto unico o arreglo) en procesos normalizados.
export function normalizarLista(texto) {
  const limpio = String(texto || '').replace(/^\uFEFF/, '').trim();
  if (limpio === '') return [];
  let datos = JSON.parse(limpio);
  if (!Array.isArray(datos)) datos = [datos];
  const procesos = [];
  for (const bruto of datos) {
    const proceso = normalizarBruto(bruto);
    if (proceso) procesos.push(proceso);
  }
  return procesos;
}

// Si la consulta falla, termina con 1 y el motivo en stderr. La conversion va
// fuera del try: un proceso que muere a mitad del listado queda sin CreationDate
// y se descarta solo el, no la lista entera.
export const SCRIPT_WINDOWS = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  'try {',
  '  $crudos = @(Get-CimInstance Win32_Process -ErrorAction Stop)',
  '} catch {',
  '  [Console]::Error.WriteLine($_.Exception.Message)',
  '  exit 1',
  '}',
  '$p = $crudos | ForEach-Object {',
  '  [pscustomobject]@{',
  '    pid = [int]$_.ProcessId',
  '    ppid = [int]$_.ParentProcessId',
  '    nombre = [string]$_.Name',
  '    comando = [string]$_.CommandLine',
  '    inicioMs = [long]([datetimeoffset]$_.CreationDate).ToUnixTimeMilliseconds()',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @($p) -Compress -Depth 3',
].join('\n');

// Todo el stderr, para que el motivo de una falla no se pierda.
function detalleErrores(errores) {
  return errores.trim() || 'sin stderr';
}

// Corre un programa y devuelve su salida. `entrada` va por su stdin. El error de
// un programa que no respondio a tiempo lleva `sinRespuesta: true` y, en `salida`,
// lo que alcanzo a escribir.
export function ejecutar(programa, argumentos, opciones = {}) {
  const { limiteMs = 30000, entorno, entrada = null } = opciones;
  return new Promise((resolve, reject) => {
    const hijo = spawn(programa, argumentos, {
      stdio: [entrada === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: entorno || process.env,
    });
    if (entrada !== null) {
      hijo.stdin.on('error', () => {
        // El programa termino sin leerla: lo dice su codigo.
      });
      hijo.stdin.end(entrada);
    }
    let salida = '';
    let errores = '';
    let terminado = false;
    const temporizador = setTimeout(() => {
      if (terminado) return;
      terminado = true;
      try {
        hijo.kill('SIGKILL');
      } catch {
        // El proceso ya no existe.
      }
      const error = new Error(`${programa} no respondio a tiempo: ${detalleErrores(errores)}`);
      error.sinRespuesta = true;
      error.salida = salida;
      reject(error);
    }, limiteMs);
    hijo.stdout.setEncoding('utf8');
    hijo.stderr.setEncoding('utf8');
    hijo.stdout.on('data', (trozo) => {
      salida += trozo;
    });
    hijo.stderr.on('data', (trozo) => {
      errores += trozo;
    });
    hijo.on('error', (error) => {
      if (terminado) return;
      terminado = true;
      clearTimeout(temporizador);
      reject(error);
    });
    hijo.on('close', (codigo) => {
      if (terminado) return;
      terminado = true;
      clearTimeout(temporizador);
      if (codigo === 0) {
        resolve(salida);
      } else {
        reject(new Error(`${programa} termino con codigo ${codigo}: ${detalleErrores(errores)}`));
      }
    });
  });
}

// PROCESOS_PRUEBA_LISTADO, solo para pruebas: lo que pasa en cada consulta de
// este proceso, en orden, sin contar las del observador: pide cuando le toca y se
// llevaria la falla de otra. Se revisa entera cada vez, para que el reintento no
// tape un valor mal escrito.
const PASOS_DE_PRUEBA = ['vacia', 'falla', 'cuelga', 'bien'];
let consultasHechas = 0;

function pasoDePrueba() {
  const guion = process.env.PROCESOS_PRUEBA_LISTADO;
  if (!guion || guion.trim() === '') return 'bien';
  const pasos = guion.split(',').map((paso) => paso.trim());
  const desconocido = pasos.find((paso) => !PASOS_DE_PRUEBA.includes(paso));
  if (desconocido !== undefined) {
    throw new Error(`PROCESOS_PRUEBA_LISTADO: valor desconocido "${desconocido}"`);
  }
  return pasos[consultasHechas++] || 'bien';
}

// Una consulta al sistema, sin interpretar su salida. Se exporta para probarla.
export async function consultarProcesos(limiteMs, paso = pasoDePrueba()) {
  if (paso === 'vacia') return '[]';
  if (paso === 'falla') {
    const script = "console.error('falla simulada'); console.error('segunda linea'); process.exitCode = 1";
    return ejecutar(process.execPath, ['-e', script], { limiteMs });
  }
  if (paso === 'cuelga') {
    return ejecutar(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { limiteMs });
  }
  if (esWindows()) {
    return ejecutar(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT_WINDOWS],
      { limiteMs },
    );
  }
  // Sin -ww, el ps de Linux recorta el comando al ancho que diga COLUMNS.
  const ancho = process.platform === 'linux' ? ['-ww'] : [];
  return ejecutar('ps', [...ancho, '-eo', 'pid=,ppid=,lstart=,args='], {
    limiteMs,
    entorno: { ...process.env, LC_ALL: 'C', LANG: 'C' },
  });
}

const LIMITE_LISTADO_MS = 30000;
const LIMITE_REINTENTO_MS = 10000;
const FALLA_RAPIDA_MS = 5000;

// Lista los procesos del equipo. Nunca devuelve una lista vacia: un equipo no
// tiene cero procesos, asi que es un error. Una falla rapida se reintenta una
// vez. `limiteMs` acota el total, con el reintento incluido.
//
// - `consultar`: reemplaza la consulta; recibe el limite en ms y devuelve texto. La
//   usan el observador y las pruebas.
// - `ahora`: reloj en milisegundos, solo para pruebas.
export async function listarProcesos({
  limiteMs = Infinity,
  consultar = consultarProcesos,
  ahora = () => performance.now(),
} = {}) {
  const inicio = ahora();
  const intentar = async (propioMs) => {
    const quedaMs = Math.min(propioMs, limiteMs - (ahora() - inicio));
    if (!(quedaMs > 0)) {
      const error = new Error('no queda tiempo para listar procesos');
      error.sinRespuesta = true;
      throw error;
    }
    const salida = await consultar(quedaMs);
    const lista = esWindows() ? normalizarLista(salida) : parsearPs(salida);
    if (lista.length === 0) throw new Error('la lista de procesos salio vacia');
    return lista;
  };

  try {
    return await intentar(LIMITE_LISTADO_MS);
  } catch (error) {
    if (error.sinRespuesta || ahora() - inicio >= FALLA_RAPIDA_MS) throw error;
  }
  return intentar(LIMITE_REINTENTO_MS);
}

// ps -eo pid=,ppid=,lstart=,args= ; lstart ocupa 24 caracteres.
export function parsearPs(texto) {
  const procesos = [];
  for (const linea of String(texto || '').split(/\r?\n/)) {
    if (linea.trim() === '') continue;
    const coincidencia = /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/.exec(linea);
    if (!coincidencia) continue;
    const pid = Number(coincidencia[1]);
    const ppid = Number(coincidencia[2]);
    const inicioMs = Date.parse(coincidencia[3]);
    const comando = coincidencia[4];
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(inicioMs)) continue;
    const primerToken = comando.trim().split(/\s+/)[0] || '';
    procesos.push({
      pid,
      ppid,
      nombre: path.basename(primerToken),
      comando,
      inicioMs,
    });
  }
  return procesos;
}

// Cada cuanto se mira a los procesos de una corrida.
export function pausaObservadorMs(intervaloMs = POLL_MS_DEFECTO) {
  return Math.max(50, Math.min(Math.floor(intervaloMs) || POLL_MS_DEFECTO, 250));
}

// Observa los procesos durante una corrida. Con cada lista da cuando se pidio, en
// el reloj de performance.now(), que no retrocede.
// Windows: un solo PowerShell que hace una consulta por cada linea que recibe y
// contesta con una linea JSON. Asi el pedido se anota aqui, sin comparar relojes.
// Otros sistemas: consultas periodicas a ps desde este proceso.
export function iniciarObservador({ intervaloMs = POLL_MS_DEFECTO, onLista, onAviso } = {}) {
  const pausa = pausaObservadorMs(intervaloMs);
  let activo = true;
  const limpiadores = [];

  const arrancarJs = () => {
    let ocupado = false;
    const temporizador = setInterval(async () => {
      if (!activo || ocupado) return;
      ocupado = true;
      const pedidaMs = performance.now();
      try {
        const lista = await listarProcesos({
          consultar: (limiteMs) => consultarProcesos(limiteMs, 'bien'),
        });
        if (activo) onLista(lista, pedidaMs);
      } catch (error) {
        if (onAviso) onAviso(error);
      } finally {
        ocupado = false;
      }
    }, Math.max(100, pausa));
    limpiadores.push(() => clearInterval(temporizador));
  };

  if (!esWindows()) {
    arrancarJs();
    return {
      detener() {
        activo = false;
        for (const limpiar of limpiadores) limpiar();
      },
    };
  }

  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'while ($null -ne [Console]::In.ReadLine()) {',
    '  $p = Get-CimInstance Win32_Process | ForEach-Object {',
    '    [pscustomobject]@{',
    '      pid = [int]$_.ProcessId',
    '      ppid = [int]$_.ParentProcessId',
    '      nombre = [string]$_.Name',
    '      comando = [string]$_.CommandLine',
    '      inicioMs = [long]([datetimeoffset]$_.CreationDate).ToUnixTimeMilliseconds()',
    '    }',
    '  }',
    '  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @($p) -Compress -Depth 3))',
    '  [Console]::Out.Flush()',
    '}',
  ].join('\n');

  const hijo = spawn('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script,
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  hijo.stdin.on('error', () => {
    // El programa ya no esta: lo dice su close.
  });

  let pedidaMs = 0;
  const pedir = () => {
    pedidaMs = performance.now();
    hijo.stdin.write('\n');
  };
  let espera = null;
  pedir();

  let buffer = '';
  hijo.stdout.setEncoding('utf8');
  hijo.stdout.on('data', (trozo) => {
    buffer += trozo;
    let corte = buffer.indexOf('\n');
    while (corte >= 0) {
      const linea = buffer.slice(0, corte).replace(/\r$/, '').trim();
      buffer = buffer.slice(corte + 1);
      if (linea !== '') {
        try {
          const lista = normalizarLista(linea);
          if (activo) onLista(lista, pedidaMs);
        } catch (error) {
          if (onAviso) onAviso(error);
        }
      }
      clearTimeout(espera);
      if (activo) espera = setTimeout(pedir, pausa);
      corte = buffer.indexOf('\n');
    }
  });
  hijo.stderr.setEncoding('utf8');
  hijo.stderr.on('data', () => {
    // Los avisos de PowerShell no interrumpen la observacion.
  });

  let avisoCaida = false;
  hijo.on('error', (error) => {
    if (!activo || avisoCaida) return;
    avisoCaida = true;
    if (onAviso) onAviso(error);
    arrancarJs();
  });
  hijo.on('close', () => {
    if (!activo || avisoCaida) return;
    avisoCaida = true;
    clearTimeout(espera);
    arrancarJs();
  });

  limpiadores.push(() => {
    clearTimeout(espera);
    try {
      hijo.kill('SIGKILL');
    } catch {
      // El proceso ya no existe.
    }
  });

  return {
    detener() {
      activo = false;
      for (const limpiar of limpiadores) limpiar();
    },
  };
}

// Reconoce los procesos de una corrida a partir de listas sucesivas. Un hijo es
// nuestro solo en dos casos:
//
// 1. La misma lista trae vivos a su padre, que es nuestro, y a el. En Windows,
//    ademas, el padre empezo antes: si ya tenia ese PID cuando nacio el hijo, no
//    es otro que lo reuso. En Linux y macOS no hacen falta las horas: el sistema
//    cambia el ppid cuando el padre muere, asi que siempre nombra a uno vivo.
// 2. Su padre es el comando lanzado y nacio mientras Node tenia abierto su
//    identificador, porque en ese tiempo nadie mas pudo tener el PID.
//
// Se decide con la lista a la vista, nunca con una anterior. Un PID que falta en
// una lista, o cambia de inicio, deja de ser nuestro: se puede perder uno, pero no
// cerrar uno ajeno.
//
// Una lista pedida antes de que el comando existiera no cuenta, aunque llegue
// despues: ahi su PID podia ser de otro. En un empate se pierde uno propio.
//
// comando: { pid, desdeMs, lanzadoMs, existeMs, hastaMs }. Con Date.now(), como el
// inicio de los procesos: desdeMs, antes de lanzarlo; lanzadoMs, apenas lanzado, y
// hastaMs, despues de su fin y antes de que Node suelte su PID (null hasta entonces).
// existeMs es el mismo momento que lanzadoMs, pero con performance.now(), como
// pedidaMs.
export function crearPropios({ windows = esWindows() } = {}) {
  const propios = new Map(); // pid -> proceso, solo los vivos de la ultima lista

  const enVidaDelComando = (proceso, comando) => {
    if (!windows) return comando.hastaMs === null;
    if (comando.hastaMs !== null && proceso.inicioMs >= comando.hastaMs) return false;
    // Durante el lanzamiento nace el comando. Un hijo nacido ahi puede ser del que
    // tenia antes ese PID.
    const alLanzar = proceso.inicioMs <= comando.lanzadoMs + MARGEN_RELOJ_MS;
    return proceso.pid === comando.pid ? alLanzar && proceso.inicioMs >= comando.desdeMs : !alLanzar;
  };

  const esNuestro = (proceso, comando) => {
    const padre = propios.get(proceso.ppid);
    if (padre && (!windows || padre.inicioMs < proceso.inicioMs)) return true;
    if (!comando || (proceso.pid !== comando.pid && proceso.ppid !== comando.pid)) return false;
    return enVidaDelComando(proceso, comando);
  };

  const agregarLista = (lista, comando, pedidaMs) => {
    // Un equipo no tiene cero procesos: una lista vacia es una falla y no cuenta.
    if (!lista || lista.length === 0) return;
    if (comando && !(pedidaMs > comando.existeMs)) return;
    const porPid = new Map(lista.map((proceso) => [proceso.pid, proceso]));
    for (const [pid, propio] of propios) {
      const actual = porPid.get(pid);
      if (mismaIdentidad(actual, propio, windows)) propios.set(pid, actual);
      else propios.delete(pid);
    }
    // La lista no viene en orden: se repite hasta que una vuelta no agregue nada.
    let pendientes = lista;
    for (let agrego = true; agrego; ) {
      const restantes = [];
      for (const proceso of pendientes) {
        if (propios.has(proceso.pid)) continue;
        if (esNuestro(proceso, comando)) propios.set(proceso.pid, proceso);
        else restantes.push(proceso);
      }
      agrego = restantes.length < pendientes.length;
      pendientes = restantes;
    }
  };

  // Los que dice el job: ahi no hay nada que reconocer.
  const reemplazar = (miembros) => {
    propios.clear();
    for (const miembro of miembros) propios.set(miembro.pid, miembro);
  };

  return { propios, agregarLista, reemplazar };
}

function baseNombre(nombre) {
  const texto = String(nombre || '').trim().toLowerCase();
  const base = texto.split(/[\\/]/).pop() || '';
  return base.replace(/\.exe$/, '');
}

export function esNavegadorHeadless(proceso) {
  if (!proceso) return false;
  if (!NOMBRES_NAVEGADOR.includes(baseNombre(proceso.nombre))) return false;
  const comando = String(proceso.comando || '');
  if (!/(?:^|\s)--headless(?:\s|=|$)/i.test(comando)) return false;
  if (/(?:^|\s)--type=/i.test(comando)) return false;
  return true;
}

// El host de consola que Windows crea para un proceso: conhost.exe 0x<hex>, con
// la ruta absoluta opcional (y \??\ solo delante de una unidad). Las carpetas no
// llevan espacios ni caracteres invalidos, para que un "conhost.exe --headless
// ...\conhost.exe 0x4" no pase por una ruta.
const FORMA_HOST_CONSOLA =
  /^(?:(?:\\\?\?\\)?[a-z]:\\(?:[^<>:"/\\|?*\s\x00-\x1f]+\\)*)?conhost\.exe 0x[0-9a-f]+$/i;

export function esHostDeConsola(proceso) {
  if (!proceso) return false;
  if (String(proceso.nombre || '').trim().toLowerCase() !== 'conhost.exe') return false;
  return FORMA_HOST_CONSOLA.test(String(proceso.comando || '').trim());
}

function pidsPropios(propios) {
  const conjunto = new Set();
  for (const elemento of propios || []) {
    if (typeof elemento === 'number' && Number.isInteger(elemento)) conjunto.add(elemento);
    else if (elemento && Number.isInteger(elemento.pid)) conjunto.add(elemento.pid);
  }
  return conjunto;
}

// Version del registro que escribe con-limite. Los de antes no la llevan y pueden
// nombrar procesos ajenos.
export const VERSION_REGISTRO = 2;

// Si el con-limite de un registro sigue vivo. Aca los 2 s de tolerancia protegen:
// ante la duda, el registro no se trata como abandonado.
//
// En Linux, si el reloj del equipo salta, ps corre la hora de inicio de todos: ahi
// tambien vale que el comando del dueno del PID lleve un "--" entre espacios, como todo
// con-limite que llega a escribir su registro. Si es otro programa, el registro queda.
export function conLimiteVivo(registro, procesos, linux = process.platform === 'linux') {
  return procesos.some(
    ({ pid, inicioMs, comando }) =>
      pid === registro.pid &&
      (mismoInicio(inicioMs, registro.inicioMs) ||
        (linux && /\s--(?:\s|$)/.test(comando))),
  );
}

// Los procesos que siguen vivos de un registro abandonado, con la hora de inicio
// que dice el registro: es la que hay que comparar al cerrarlos.
export function vivosDeRegistro(registro, procesos, windows = esWindows()) {
  // Un registro viejo solo se informa: con 2 s de margen no se pierde ninguno.
  const comprobado = registro.version === VERSION_REGISTRO;
  const etiqueta = typeof registro.etiqueta === 'string' ? registro.etiqueta.trim() : '';
  const origen = etiqueta !== '' ? registro.etiqueta : registro.comando || '';
  const vivos = [];
  for (const descendiente of registro.descendientes || []) {
    const vivo = procesos.find((proceso) =>
      mismaIdentidad(proceso, descendiente, windows && comprobado),
    );
    if (!vivo) continue;
    vivos.push({
      pid: vivo.pid,
      ppid: Number.isInteger(vivo.ppid) ? vivo.ppid : 0,
      nombre: vivo.nombre || descendiente.nombre || '',
      comando: vivo.comando || descendiente.comando || '',
      inicioMs: descendiente.inicioMs,
      origen,
    });
  }
  return vivos;
}

function sinRepetir(elegidos) {
  const porPid = new Map();
  for (const elegido of elegidos) if (!porPid.has(elegido.pid)) porPid.set(elegido.pid, elegido);
  return [...porPid.values()].sort((a, b) => a.pid - b.pid);
}

// Funcion pura: los procesos vivos de registros abandonados sin version. No se
// sabe si son nuestros, asi que se informan y no se cierran.
export function elegirSinComprobar({
  registros = [],
  procesos = [],
  propios = [],
} = {}) {
  const propiosPids = pidsPropios(propios);
  return sinRepetir(
    registros
      .filter((registro) => registro.version !== VERSION_REGISTRO && !conLimiteVivo(registro, procesos))
      .flatMap((registro) => vivosDeRegistro(registro, procesos))
      .filter((vivo) => !propiosPids.has(vivo.pid)),
  );
}

// Funcion pura: decide que procesos vivos hay que listar como huerfanos.
export function elegirHuerfanos({
  registros = [],
  procesos = [],
  ahoraMs = Date.now(),
  edadNavegadorMs: edadNavegador = 0,
  propios = [],
  windows = esWindows(),
} = {}) {
  const propiosPids = pidsPropios(propios);
  const deRegistros = registros
    .filter((registro) => registro.version === VERSION_REGISTRO && !conLimiteVivo(registro, procesos))
    .flatMap((registro) => vivosDeRegistro(registro, procesos, windows));

  // Un navegador de una corrida en curso no esta abandonado, y uno de un registro
  // sin version no se cierra por ningun camino.
  const intocables = [
    ...registros
      .filter((registro) => conLimiteVivo(registro, procesos))
      .flatMap((registro) => (registro.descendientes || []).filter(Boolean)),
    ...elegirSinComprobar({ registros, procesos }),
  ];
  const navegadores = procesos
    .filter((proceso) => {
      if (!esNavegadorHeadless(proceso)) return false;
      if (!Number.isFinite(proceso.inicioMs)) return false;
      if (!(ahoraMs - proceso.inicioMs > edadNavegador)) return false;
      if (intocables.some((otro) => otro.pid === proceso.pid && mismoInicio(otro.inicioMs, proceso.inicioMs))) {
        return false;
      }
      return !procesos.some(
        (posible) => posible.pid === proceso.ppid && posible.inicioMs <= proceso.inicioMs,
      );
    })
    .map(({ pid, ppid, nombre, comando, inicioMs }) => ({
      pid,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      nombre: nombre || '',
      comando: comando || '',
      inicioMs,
      origen: 'navegador headless',
    }));

  return sinRepetir([...deRegistros, ...navegadores].filter((elegido) => !propiosPids.has(elegido.pid)));
}

// PIDs del propio proceso y de sus ancestros.
export function propiosDe(pid, procesos) {
  const propios = new Set();
  if (!Number.isInteger(pid)) return propios;
  const porPid = new Map();
  for (const proceso of procesos || []) {
    if (!porPid.has(proceso.pid)) porPid.set(proceso.pid, []);
    porPid.get(proceso.pid).push(proceso);
  }
  let actual = pid;
  for (let i = 0; i < 200 && Number.isInteger(actual) && actual > 0; i++) {
    propios.add(actual);
    const candidatos = porPid.get(actual) || [];
    if (candidatos.length === 0) break;
    const ppid = candidatos[0].ppid;
    if (!Number.isInteger(ppid) || ppid <= 0 || ppid === actual || propios.has(ppid)) break;
    actual = ppid;
  }
  return propios;
}

// Recibe por stdin una linea "<pid> <inicioMs>" por proceso y repite la de cada
// uno que cerro. Con el proceso abierto su PID no se reusa, y Kill usa ese
// mismo identificador: se cierra el que se comprobo. Sin permiso, Handle devuelve
// $null sin lanzar, y StartTime abriria otro.
const SCRIPT_CERRAR = [
  "$ErrorActionPreference = 'Stop'",
  "foreach ($linea in ([Console]::In.ReadToEnd() -split '\\n')) {",
  '  $linea = $linea.Trim()',
  "  $partes = $linea -split ' '",
  '  try {',
  '    $p = [Diagnostics.Process]::GetProcessById([int]$partes[0])',
  '    $abierto = $p.Handle',
  '    if ($null -ne $abierto) {',
  '      $inicio = ([datetimeoffset]$p.StartTime).ToUnixTimeMilliseconds()',
  '      if ([string]$inicio -ceq $partes[1]) {',
  '        $p.Kill()',
  '        [Console]::Out.WriteLine($linea)',
  '      }',
  '    }',
  '  } catch {',
  '    # Ya no existe o no se deja: sigue con el siguiente.',
  '  }',
  '}',
].join('\n');

const LIMITE_CIERRE_MS = 30000;

// Cierra cada proceso solo si el que tiene ese PID es el mismo (mismaIdentidad),
// y devuelve los que cerro. No cierra a sus hijos. Sin tiempo no lanza nada. Si no
// pudo ni intentarlo con todos, se lo dice a `onAviso`.
//
// Opciones solo para pruebas: `windows`, `listar` y `matar` prueban el camino de
// los demas sistemas en cualquiera.
export async function cerrarPorIdentidad(
  procesos,
  {
    limiteMs = LIMITE_CIERRE_MS,
    onAviso = () => {},
    windows = esWindows(),
    listar = listarProcesos,
    matar = (pid, senal) => process.kill(pid, senal),
  } = {},
) {
  if (procesos.length === 0 || !(limiteMs > 0)) return [];
  if (process.env.PROCESOS_PRUEBA_FALLA_CIERRE === '1') return [];

  if (windows) {
    let salida = '';
    try {
      salida = await ejecutar(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT_CERRAR],
        {
          limiteMs,
          entrada: procesos.map(({ pid, inicioMs }) => `${pid} ${inicioMs}\n`).join(''),
        },
      );
    } catch (error) {
      onAviso(error);
      // Si se corto a la mitad, los que ya cerro cuentan.
      salida = error.salida || '';
    }
    const cerrados = new Set(salida.split(/\r?\n/));
    return procesos.filter(({ pid, inicioMs }) => cerrados.has(`${pid} ${inicioMs}`));
  }

  let lista;
  try {
    lista = await listar({ limiteMs });
  } catch (error) {
    onAviso(error);
    return [];
  }
  return procesos.filter((proceso) => {
    if (!lista.some((actual) => mismaIdentidad(actual, proceso, false))) return false;
    try {
      matar(proceso.pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  });
}

// Un plazo que se reparte entre varios pasos: cada uno pide lo que queda.
export function crearPlazo(ms, ahora = () => performance.now()) {
  const fin = ahora() + ms;
  return { queda: () => Math.max(0, fin - ahora()) };
}

// Espera a que los objetivos (pid + inicio) dejen de estar vivos. Si un listado
// falla, devuelve `lista: null` y el error. Deja de esperar a los `limiteMs`;
// el listado en curso puede pasarse, pero nunca de `plazo`.
export async function esperarQueMueran(
  objetivos,
  { limiteMs = 5000, intervaloMs = 150, plazo = null } = {},
) {
  const inicio = Date.now();
  let lista = null;
  for (;;) {
    try {
      lista = await listarProcesos(plazo ? { limiteMs: plazo.queda() } : {});
    } catch (error) {
      return { lista: null, vivos: objetivos, error };
    }
    const vivos = objetivos.filter((objetivo) =>
      lista.some((proceso) => mismaIdentidad(proceso, objetivo)),
    );
    if (vivos.length === 0) return { lista, vivos };
    if (Date.now() - inicio >= limiteMs) return { lista, vivos };
    await new Promise((resolve) => setTimeout(resolve, intervaloMs));
  }
}

// Arranca el ayudante que sostiene un Job Object de Windows.
// Devuelve null si no es Windows, si PROCESOS_SIN_JOB === '1' o si el ayudante
// no dice "listo" a tiempo o muere antes (en esos dos casos avisa).
//
// Opciones solo para pruebas:
// - `ayudante`: [programa, ...argumentos] que reemplaza a powershell.exe con
//   guardian.ps1, para lanzar un ayudante falso escrito en node.
// - `plazoMs`: plazo de cada peticion (5000 por defecto).
export async function iniciarJob({
  limiteMs = 15000,
  onAviso,
  ayudante: ayudanteDePrueba,
  plazoMs = 5000,
} = {}) {
  if (!esWindows() || process.env.PROCESOS_SIN_JOB === '1') return null;
  const avisar = typeof onAviso === 'function' ? onAviso : () => {};

  let programa = 'powershell.exe';
  let argumentos = [];
  if (Array.isArray(ayudanteDePrueba) && ayudanteDePrueba.length > 0) {
    programa = ayudanteDePrueba[0];
    argumentos = ayudanteDePrueba.slice(1);
  } else {
    const nombre = process.env.PROCESOS_PRUEBA_FALLA_JOB === '1'
      ? 'guardian-que-no-existe.ps1'
      : 'guardian.ps1';
    const ruta = path.join(carpetaHerramienta(), 'lib', nombre);
    argumentos = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ruta];
  }
  const ayudante = spawn(programa, argumentos, {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });

  let vivo = true;
  let cerradoJob = false;
  let respuestaAsignacion = null;
  const miembros = [];
  let mirados = [];
  // Una sola peticion esperando a la vez. Las lineas que no acepta se descartan
  // (por ejemplo, la respuesta atrasada de una peticion anterior).
  let esperando = null;
  let cola = Promise.resolve();

  ayudante.stdin.on('error', () => {
    // El ayudante ya no esta; las peticiones devuelven false o null.
  });
  if (ayudante.stdout) {
    ayudante.stdout.on('error', () => {
      // Igual que arriba: no hay a quien avisarle.
    });
    let pendiente = '';
    ayudante.stdout.setEncoding('utf8');
    ayudante.stdout.on('data', (trozo) => {
      pendiente += trozo;
      let corte;
      while ((corte = pendiente.indexOf('\n')) !== -1) {
        const linea = pendiente.slice(0, corte).replace(/\r$/, '');
        pendiente = pendiente.slice(corte + 1);
        const miembro = /^miembro (\d+) (\d+) (.*)$/.exec(linea);
        if (miembro) {
          miembros.push({ pid: Number(miembro[1]), inicioMs: Number(miembro[2]), nombre: miembro[3] });
          continue;
        }
        const vivoAhora = /^vivo (\d+) (\d+) (\d+) (\S+) (.*)$/.exec(linea);
        if (vivoAhora) {
          const [, pid, ppid, inicioMs, comando, nombre] = vivoAhora;
          mirados.push({
            pid: Number(pid),
            ppid: Number(ppid),
            nombre,
            comando: comando === '-' ? '' : Buffer.from(comando, 'base64').toString('utf8'),
            inicioMs: Number(inicioMs),
          });
          continue;
        }
        if (!esperando || !esperando.acepta(linea)) continue;
        const actual = esperando;
        esperando = null;
        if (actual.limite) clearTimeout(actual.limite);
        actual.resolver(linea);
      }
    });
  }

  // La muerte se detecta con 'close' (no con 'exit'): en Windows 'exit' puede
  // llegar antes que la ultima linea de stdout.
  let avisarMuerte = null;
  const muerte = new Promise((resolver) => {
    avisarMuerte = resolver;
  });
  const alMorir = () => {
    vivo = false;
    if (esperando) {
      const actual = esperando;
      esperando = null;
      if (actual.limite) clearTimeout(actual.limite);
      actual.resolver(null);
    }
  };
  const aceptaVistos = (texto) => texto === 'error' || texto.startsWith('vistos ');
  const alMirarDescartado = () => {
    const actual = esperando;
    esperando = null;
    clearTimeout(actual.limite);
    actual.resolver(null);
  };
  ayudante.on('exit', avisarMuerte);
  ayudante.on('error', avisarMuerte);
  ayudante.on('close', alMorir);
  ayudante.on('error', alMorir);

  // Espera una linea que acepte `acepta`, o null si el ayudante murio o se
  // agoto el plazo.
  const esperarLinea = (ms, acepta) => {
    if (!vivo) return Promise.resolve(null);
    return new Promise((resolver) => {
      const actual = { acepta, resolver, limite: null };
      esperando = actual;
      if (ms > 0 && Number.isFinite(ms)) {
        actual.limite = setTimeout(() => {
          if (esperando !== actual) return;
          esperando = null;
          resolver(null);
        }, ms);
      }
    });
  };

  const primera = await esperarLinea(limiteMs, () => true);
  if (primera !== 'listo') {
    vivo = false;
    try {
      ayudante.kill();
    } catch {
      // Ya habia terminado.
    }
    avisar(new Error('el ayudante del job no arranco'));
    return null;
  }

  const escribir = (linea) => {
    if (!vivo || !ayudante.stdin || !ayudante.stdin.writable) return false;
    try {
      ayudante.stdin.write(`${linea}\n`);
      return true;
    } catch {
      return false;
    }
  };

  // Una peticion a la vez: cada una espera a que termine la anterior (con su
  // plazo) antes de escribir la suya.
  const enTurno = (accion) => {
    const resultado = cola.then(accion);
    cola = resultado.then(
      () => {},
      () => {},
    );
    return resultado;
  };

  const pedir = (linea, acepta) =>
    enTurno(async () => {
      if (!escribir(linea)) return null;
      return esperarLinea(plazoMs, acepta);
    });

  return {
    pid: ayudante.pid,
    get vivo() {
      return vivo;
    },
    // Ultima linea que respondio el ayudante a asignar(): "ok", "error <n>" o null.
    get respuestaAsignacion() {
      return respuestaAsignacion;
    },
    async asignar(pid) {
      respuestaAsignacion = null;
      // Despues de cerrar() no se escribe nada mas al ayudante.
      if (cerradoJob || !Number.isInteger(pid) || pid <= 0) return false;
      const linea = await pedir(
        `asignar ${pid}`,
        (texto) => texto === 'ok' || texto.startsWith('error '),
      );
      respuestaAsignacion = linea;
      return linea === 'ok';
    },
    // Los miembros vivos, con la misma forma que listarProcesos, o null si no se supo.
    // Despues de un null no se vuelve a llamar: la respuesta puede llegar tarde.
    mirar() {
      if (cerradoJob) return Promise.resolve(null);
      return enTurno(async () => {
        mirados = [];
        if (cerradoJob || !escribir('mirar')) return null;
        // El numero descarta una respuesta incompleta.
        const linea = await esperarLinea(plazoMs, aceptaVistos);
        return linea === `vistos ${mirados.length}` ? mirados : null;
      });
    },
    // Los que cerro cerrar(), con PID, inicio y nombre. El inicio es 0 si el
    // ayudante no pudo abrir al proceso.
    get miembros() {
      return miembros;
    },
    // Para un job sin nadie adentro: mata al ayudante sin pedirle nada y espera a
    // que muera. Una asignacion que quedo sin responder ya no se puede aplicar.
    async descartar() {
      cerradoJob = true;
      if (!vivo) return;
      ayudante.kill();
      await muerte;
    },
    async cerrar() {
      if (cerradoJob || !vivo) return null;
      // Se marca al entrar: una segunda llamada, aunque sea concurrente, no
      // escribe nada.
      cerradoJob = true;
      // No se gasta el plazo del cierre esperando a que termine de mirar.
      if (esperando && esperando.acepta === aceptaVistos) alMirarDescartado();
      let linea = null;
      try {
        linea = await pedir('cerrar', (texto) => texto.startsWith('cerrados'));
      } finally {
        // Al terminar, el ayudante no queda vivo en ningun caso. Si respondio,
        // ya cerro el job; si vencio el plazo, al morir su handle Windows mata
        // a los miembros.
        if (vivo) {
          try {
            ayudante.kill();
          } catch {
            // Ya habia terminado.
          }
        }
      }
      if (linea === null) return null;
      const texto = linea.slice('cerrados'.length).trim();
      if (texto === '') return [];
      return texto
        .split(',')
        .map((valor) => Number(valor))
        .filter((valor) => Number.isInteger(valor) && valor > 0);
    },
  };
}

export function archivoRegistro(estado, pid, inicioMs) {
  return path.join(estado, nombreRegistro(pid, inicioMs));
}

// Escribe el registro de forma atomica (archivo temporal y renombre).
export async function escribirRegistro(estado, datos) {
  await fsp.mkdir(estado, { recursive: true });
  const destino = archivoRegistro(estado, datos.pid, datos.inicioMs);
  const temporal = `${destino}.${process.pid}.tmp`;
  await fsp.writeFile(temporal, JSON.stringify(datos, null, 2), 'utf8');
  await fsp.rename(temporal, destino);
  return destino;
}

export async function borrarRegistro(archivo) {
  try {
    await fsp.unlink(archivo);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Lee un registro. Devuelve null si el archivo desaparecio (ENOENT) y lanza el
// error si el contenido es invalido.
export async function leerRegistro(archivo) {
  let texto;
  try {
    texto = await fsp.readFile(archivo, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const datos = JSON.parse(texto);
  if (!datos || typeof datos !== 'object' || Array.isArray(datos)) {
    throw new Error('no es un objeto');
  }
  if (!Number.isInteger(datos.pid) || !Number.isFinite(datos.inicioMs)) {
    throw new Error('sin pid o inicioMs');
  }
  return {
    ...datos,
    archivo,
    nombre: path.basename(archivo),
    descendientes: Array.isArray(datos.descendientes) ? datos.descendientes : [],
  };
}

// Lee los registros de <estado>. Un registro invalido se informa y se omite.
export async function leerRegistros(estado) {
  const registros = [];
  const errores = [];
  let entradas = [];
  try {
    entradas = await fsp.readdir(estado);
  } catch (error) {
    if (error.code === 'ENOENT') return { registros, errores };
    throw error;
  }
  for (const nombre of entradas.slice().sort()) {
    if (!/^\d+-\d+\.json$/.test(nombre)) continue;
    const archivo = path.join(estado, nombre);
    try {
      const registro = await leerRegistro(archivo);
      // El archivo desaparecio entre readdir y readFile: no es un registro invalido.
      if (registro === null) continue;
      registros.push(registro);
    } catch (error) {
      errores.push(`registro invalido: ${archivo} (${error.message})`);
    }
  }
  return { registros, errores };
}
