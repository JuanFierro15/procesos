// Biblioteca compartida por con-limite.mjs y huerfanos.mjs.
//
// - lista los procesos del equipo (Windows: Get-CimInstance Win32_Process; otros: ps)
// - observa los procesos durante una corrida con un solo proceso de PowerShell en Windows
// - arma el arbol de descendientes de un proceso lanzado
// - elige los procesos huerfanos que hay que listar (funcion pura)
// - cierra procesos con su arbol
//
// Un proceso se identifica por PID y hora de inicio: Windows reutiliza los PID.

import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOLERANCIA_INICIO_MS = 2000;
export const POLL_MS_DEFECTO = 2000;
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

// Corre un programa y devuelve su salida. El error de un programa que no
// respondio a tiempo lleva `sinRespuesta: true`.
export function ejecutar(programa, argumentos, opciones = {}) {
  const { limiteMs = 30000, entorno } = opciones;
  return new Promise((resolve, reject) => {
    const hijo = spawn(programa, argumentos, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: entorno || process.env,
    });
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
// este proceso, en orden. Se revisa entera cada vez, para que el reintento no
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
export async function consultarProcesos(limiteMs) {
  const paso = pasoDePrueba();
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
  return ejecutar('ps', ['-eo', 'pid=,ppid=,lstart=,args='], {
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
// Opciones solo para pruebas:
// - `consultar`: reemplaza la consulta; recibe el limite en ms y devuelve texto.
// - `ahora`: reloj en milisegundos.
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

// Observa los procesos durante una corrida.
// Windows: un solo PowerShell que repite la consulta y escribe una linea JSON por vuelta.
// Otros sistemas: consultas periodicas a ps desde este proceso.
export function iniciarObservador({ intervaloMs = POLL_MS_DEFECTO, onLista, onAviso } = {}) {
  const pausa = Math.max(50, Math.min(Math.floor(intervaloMs) || POLL_MS_DEFECTO, 250));
  let activo = true;
  const limpiadores = [];

  const arrancarJs = () => {
    let ocupado = false;
    const temporizador = setInterval(async () => {
      if (!activo || ocupado) return;
      ocupado = true;
      try {
        const lista = await listarProcesos();
        if (activo) onLista(lista);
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
    'while ($true) {',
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
    `  Start-Sleep -Milliseconds ${pausa}`,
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
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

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
          if (activo) onLista(lista);
        } catch (error) {
          if (onAviso) onAviso(error);
        }
      }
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
    arrancarJs();
  });

  limpiadores.push(() => {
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

const claveDe = (proceso) => `${proceso.pid}|${proceso.inicioMs}`;

// Inicio del proceso olvidado que reuso el pid de uno que se conserva. Es un
// simbolo para que no salga en el registro.
const RELEVADO_MS = Symbol('relevadoMs');

// Padre de cada proceso (hijo -> padre): el candidato con ese pid y el inicio
// mas reciente que no sea posterior al del hijo. Si a ese candidato ya lo habia
// relevado otro proceso, el padre verdadero se olvido y no hay eslabon.
function padresDe(lista) {
  const porPid = new Map();
  for (const proceso of lista) {
    if (!porPid.has(proceso.pid)) porPid.set(proceso.pid, []);
    porPid.get(proceso.pid).push(proceso);
  }

  const padres = new Map();
  for (const proceso of lista) {
    const candidatos = (porPid.get(proceso.ppid) || []).filter(
      (posible) => posible.inicioMs <= proceso.inicioMs && claveDe(posible) !== claveDe(proceso),
    );
    if (candidatos.length > 0) {
      candidatos.sort((a, b) => b.inicioMs - a.inicioMs);
      if (candidatos[0][RELEVADO_MS] <= proceso.inicioMs) continue;
      padres.set(proceso, candidatos[0]);
    }
  }
  return padres;
}

export const LISTAS_PARA_OLVIDAR = 120;

// Guarda lo observado. Con cada lista agrega lo nuevo y olvida lo que falto en
// las ultimas LISTAS_PARA_OLVIDAR, salvo los fijos (la raiz y el provisional) y
// los antepasados de lo que se conserva. Una lista vacia es una falla: no cuenta.
export function crearObservados() {
  const procesos = new Map();
  const vistoEn = new Map();
  let numero = 0;

  const agregarLista = (lista, fijos = []) => {
    if (lista.length === 0) return;
    numero++;
    const inicioDe = new Map();
    for (const proceso of lista) {
      const clave = claveDe(proceso);
      if (!procesos.has(clave)) procesos.set(clave, proceso);
      inicioDe.set(proceso.pid, proceso.inicioMs);
    }
    // Visto es con mismoInicio, igual que al cerrar: ps puede variar 1 s, y la
    // entrada con el inicio anterior puede ser la unica que lleva al comando.
    for (const [clave, { pid, inicioMs }] of procesos) {
      if (mismoInicio(inicioDe.get(pid), inicioMs)) vistoEn.set(clave, numero);
    }

    const padres = padresDe([...procesos.values()]);
    const conservados = new Set();
    for (const [clave, proceso] of procesos) {
      const reciente = numero - vistoEn.get(clave) < LISTAS_PARA_OLVIDAR;
      const fijo = fijos.some(
        (otro) => otro && otro.pid === proceso.pid && mismoInicio(otro.inicioMs, proceso.inicioMs),
      );
      if (!reciente && !fijo) continue;
      let actual = proceso;
      while (actual && !conservados.has(actual)) {
        conservados.add(actual);
        actual = padres.get(actual);
      }
    }

    const olvidados = [];
    for (const [clave, proceso] of procesos) {
      if (conservados.has(proceso)) continue;
      procesos.delete(clave);
      vistoEn.delete(clave);
      olvidados.push(proceso);
    }

    // Sin esta marca, un hijo tardio del olvidado se colgaria del proceso anterior
    // con ese pid. Con el mismo padre y casi el mismo inicio no es un relevo: es
    // el mismo proceso visto con dos horas.
    for (const { pid, ppid, inicioMs } of olvidados) {
      for (const [clave, proceso] of procesos) {
        if (proceso.pid !== pid || proceso.inicioMs > inicioMs) continue;
        if (proceso.ppid === ppid && mismoInicio(proceso.inicioMs, inicioMs)) continue;
        if (proceso[RELEVADO_MS] <= inicioMs) continue;
        procesos.set(clave, { ...proceso, [RELEVADO_MS]: inicioMs });
      }
    }
  };

  return { procesos, agregarLista };
}

// Arma el arbol de descendientes de raiz usando todo lo observado, aunque un
// intermedio ya haya muerto. Un eslabon cuenta solo si su hora de inicio no es
// posterior a la de su hijo (un PID reutilizado corta la cadena).
export function armarArbol({ raiz, procesos }) {
  if (!raiz || !Number.isInteger(Number(raiz.pid)) || !Number.isFinite(Number(raiz.inicioMs))) return [];
  const lista = Array.isArray(procesos) ? procesos : [];
  const padres = padresDe(lista);

  const raizPid = Number(raiz.pid);
  const raizInicio = Number(raiz.inicioMs);
  const esRaiz = (proceso) => proceso.pid === raizPid && mismoInicio(proceso.inicioMs, raizInicio);
  const resultado = [];
  const yaVistos = new Set();

  for (const proceso of lista) {
    if (esRaiz(proceso)) continue;
    const cadena = new Set();
    let actual = proceso;
    let llega = false;
    while (actual) {
      const k = claveDe(actual);
      if (cadena.has(k)) break;
      cadena.add(k);
      if (esRaiz(actual)) {
        llega = true;
        break;
      }
      actual = padres.get(actual);
    }
    if (!llega) continue;
    const k = claveDe(proceso);
    if (yaVistos.has(k)) continue;
    yaVistos.add(k);
    resultado.push({
      pid: proceso.pid,
      ppid: proceso.ppid,
      nombre: proceso.nombre,
      comando: proceso.comando,
      inicioMs: proceso.inicioMs,
    });
  }

  resultado.sort((a, b) => a.pid - b.pid || a.inicioMs - b.inicioMs);
  return resultado;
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

// Funcion pura: decide que procesos vivos hay que listar como huerfanos.
export function elegirHuerfanos({
  registros = [],
  procesos = [],
  ahoraMs = Date.now(),
  edadNavegadorMs: edadNavegador = 0,
  propios = [],
} = {}) {
  const lista = Array.isArray(procesos) ? procesos : [];
  const propiosPids = pidsPropios(propios);
  const porPid = new Map();
  for (const proceso of lista) {
    if (!porPid.has(proceso.pid)) porPid.set(proceso.pid, []);
    porPid.get(proceso.pid).push(proceso);
  }

  const vivoDe = (pid, inicioMs) =>
    (porPid.get(pid) || []).find((proceso) => mismoInicio(proceso.inicioMs, inicioMs)) || null;

  const conLimiteVivo = (registro) =>
    Boolean(vivoDe(registro.pid, registro.inicioMs));

  // Descendientes de registros cuyo con-limite sigue vivo: no se marcan como
  // navegadores huerfanos, porque son parte de una corrida en curso.
  const descendientesDeVivos = [];
  for (const registro of Array.isArray(registros) ? registros : []) {
    if (!registro) continue;
    if (!conLimiteVivo(registro)) continue;
    for (const descendiente of registro.descendientes || []) {
      if (descendiente) descendientesDeVivos.push(descendiente);
    }
  }
  const protegidoPorRegistroVivo = (proceso) =>
    descendientesDeVivos.some(
      (descendiente) =>
        descendiente.pid === proceso.pid &&
        mismoInicio(descendiente.inicioMs, proceso.inicioMs),
    );

  const resultado = [];
  const agregados = new Set();
  const agregar = (proceso, origen) => {
    if (!proceso || !Number.isInteger(proceso.pid)) return;
    if (propiosPids.has(proceso.pid)) return;
    const k = `${proceso.pid}|${proceso.inicioMs}`;
    if (agregados.has(k)) return;
    agregados.add(k);
    resultado.push({
      pid: proceso.pid,
      ppid: Number.isInteger(proceso.ppid) ? proceso.ppid : 0,
      nombre: proceso.nombre || '',
      comando: proceso.comando || '',
      inicioMs: proceso.inicioMs,
      origen,
    });
  };

  for (const registro of Array.isArray(registros) ? registros : []) {
    if (!registro) continue;
    if (conLimiteVivo(registro)) continue;
    const etiqueta = typeof registro.etiqueta === 'string' ? registro.etiqueta.trim() : '';
    const origen = etiqueta !== '' ? registro.etiqueta : registro.comando || '';
    for (const descendiente of registro.descendientes || []) {
      if (!descendiente) continue;
      const vivo = vivoDe(descendiente.pid, descendiente.inicioMs);
      if (!vivo) continue;
      agregar(
        {
          ...vivo,
          nombre: vivo.nombre || descendiente.nombre || '',
          comando: vivo.comando || descendiente.comando || '',
        },
        origen,
      );
    }
  }

  for (const proceso of lista) {
    if (!esNavegadorHeadless(proceso)) continue;
    if (!Number.isFinite(proceso.inicioMs)) continue;
    if (!(ahoraMs - proceso.inicioMs > edadNavegador)) continue;
    if (protegidoPorRegistroVivo(proceso)) continue;
    const tienePadre = (porPid.get(proceso.ppid) || []).some(
      (posible) => Number.isFinite(posible.inicioMs) && posible.inicioMs <= proceso.inicioMs,
    );
    if (tienePadre) continue;
    agregar(proceso, 'navegador headless');
  }

  resultado.sort((a, b) => a.pid - b.pid || a.inicioMs - b.inicioMs);
  return resultado;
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

// Cierra un proceso con su arbol: taskkill /PID /T /F en Windows, SIGKILL en otros.
// Con `limiteMs`, un taskkill que no termina a tiempo cuenta como que no cerro.
export async function cerrarProceso(pid, { limiteMs = Infinity } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (esWindows()) {
    if (!(limiteMs > 0)) return false;
    return new Promise((resolve) => {
      const hijo = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const limite = Number.isFinite(limiteMs)
        ? setTimeout(() => {
            hijo.kill('SIGKILL');
            resolve(false);
          }, limiteMs)
        : null;
      hijo.on('error', () => {
        clearTimeout(limite);
        resolve(false);
      });
      hijo.on('close', (codigo) => {
        clearTimeout(limite);
        resolve(codigo === 0);
      });
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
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
      lista.some((proceso) => proceso.pid === objetivo.pid && mismoInicio(proceso.inicioMs, objetivo.inicioMs)),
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
  const alMorir = () => {
    vivo = false;
    if (esperando) {
      const actual = esperando;
      esperando = null;
      if (actual.limite) clearTimeout(actual.limite);
      actual.resolver(null);
    }
  };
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
    async cerrar() {
      if (cerradoJob || !vivo) return null;
      // Se marca al entrar: una segunda llamada, aunque sea concurrente, no
      // escribe nada.
      cerradoJob = true;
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
