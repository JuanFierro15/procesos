#!/usr/bin/env node
// Lanza un comando con limite de tiempo opcional, registra los procesos que va
// creando y, al terminar (bien, por tiempo o por una senal), cierra los que queden
// vivos. Solo cierra lo que se comprobo que es de la corrida: en la duda, avisa.

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MARGEN_RELOJ_MS,
  VERSION_REGISTRO,
  borrarRegistro,
  carpetaEstado,
  cerrarPorIdentidad,
  crearPlazo,
  crearPropios,
  escribirRegistro,
  esHostDeConsola,
  esperarQueMueran,
  iniciarJob,
  iniciarObservador,
  intervaloPollMs,
  listarProcesos,
  mismaIdentidad,
  nombreRegistro,
  pausaObservadorMs,
} from './lib/procesos.mjs';
import { CODIGO_SIN_TURNO, ESPERA_MIN_DEFECTO, SinTurno, TURNOS, tomarTurnos } from './lib/turnos.mjs';

const USO =
  'uso: node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] [--turno <turno>[,<turno>] [--espera <min>]] -- <comando> [args...]';

const HUERFANOS = fileURLToPath(new URL('./huerfanos.mjs', import.meta.url));
const LANZADOR = fileURLToPath(new URL('./lib/lanzador.mjs', import.meta.url));

// Terminar tarda TOPE_MS como maximo. Listar, cerrar y esperar se reparten un
// solo plazo, que acaba RESERVA_MS antes: lo que falta despues son el job (5 s),
// la salida (3 s) y el log (2 s). El primer listado no puede gastarse el plazo:
// tiene que quedar para cerrar los procesos.
const TOPE_MS = 30000;
const RESERVA_MS = 12000;
const PRIMER_LISTADO_MS = 9000;

function leerArgumentos(argv) {
  let minutos = null;
  let minutosTexto = null;
  let log = null;
  let etiqueta = '';
  let turnos = [];
  let espera = null;
  let separador = -1;

  for (let i = 0; i < argv.length; i++) {
    const argumento = argv[i];
    if (argumento === '--') {
      separador = i;
      break;
    }
    if (argumento === '--minutos' || argumento === '--log' || argumento === '--etiqueta') {
      const valor = argv[i + 1];
      if (valor === undefined) {
        return { error: argumento === '--minutos' ? 'minutos' : 'uso' };
      }
      i++;
      if (argumento === '--minutos') {
        const numero = Number(valor);
        if (!Number.isFinite(numero) || numero <= 0) return { error: 'minutos' };
        minutos = numero;
        minutosTexto = valor;
      } else if (argumento === '--log') {
        log = valor;
      } else {
        etiqueta = valor;
      }
      continue;
    }
    if (argumento === '--turno') {
      turnos = (argv[++i] ?? '').split(',').map((turno) => turno.trim());
      if (!turnos.every((turno) => TURNOS.includes(turno))) return { error: 'turno' };
      continue;
    }
    if (argumento === '--espera') {
      espera = Number(argv[++i]);
      if (!Number.isFinite(espera) || espera <= 0) return { error: 'espera' };
      continue;
    }
    return { error: 'uso' };
  }

  if (separador === -1 || (espera !== null && turnos.length === 0)) return { error: 'uso' };
  const comandoArgs = argv.slice(separador + 1);
  if (comandoArgs.length === 0) return { error: 'uso' };
  return { minutos, minutosTexto, log, etiqueta, turnos, espera: espera ?? ESPERA_MIN_DEFECTO, comandoArgs };
}

const ERRORES = {
  uso: USO,
  minutos: '--minutos debe ser un numero mayor que 0',
  espera: '--espera debe ser un numero mayor que 0',
  turno: `--turno debe ser uno o varios de estos, separados por comas: ${TURNOS.join(', ')}`,
};

const SENALES = ['SIGINT', 'SIGTERM', 'SIGHUP'];
if (process.platform === 'win32') SENALES.push('SIGBREAK');

const avisar = (mensaje) => {
  process.stderr.write(`[con-limite] ${mensaje}\n`);
};

// Hace la fila. Mientras espera no hay nada que vigilar: ni registro, ni job, ni lista
// de procesos. Devuelve los turnos, o null si no se corre (con el codigo ya puesto).
async function esperarTurnos(config) {
  const corte = new AbortController();
  const cortar = () => corte.abort();
  for (const senal of SENALES) process.on(senal, cortar);
  try {
    const turnos = await tomarTurnos(config.turnos, {
      esperaMs: config.espera * 60000,
      datos: { comando: config.comandoArgs.join(' '), carpeta: process.cwd(), etiqueta: config.etiqueta },
      avisar,
      senal: corte.signal,
      huerfanos: HUERFANOS,
    });
    if (!turnos) process.exitCode = 130;
    return turnos;
  } catch (error) {
    if (!(error instanceof SinTurno)) throw error;
    avisar(error.message);
    process.exitCode = CODIGO_SIN_TURNO;
    return null;
  } finally {
    for (const senal of SENALES) process.off(senal, cortar);
  }
}

async function main() {
  const config = leerArgumentos(process.argv.slice(2));
  if (config.error) {
    process.stderr.write(`${ERRORES[config.error]}\n`);
    process.exitCode = 2;
    return;
  }
  // Antes que el log, que se trunca al abrirlo y puede ser el de quien esta corriendo.
  let turnos = null;
  if (config.turnos.length > 0) {
    turnos = await esperarTurnos(config);
    if (!turnos) return;
    Object.assign(process.env, turnos.entorno);
  }

  const estado = carpetaEstado();
  const pollMs = intervaloPollMs();
  const inicio = Date.now();
  const comandoTexto = config.comandoArgs.join(' ');

  let flujoLog = null;
  if (config.log) {
    flujoLog = createWriteStream(path.resolve(config.log), { flags: 'w' });
    flujoLog.on('error', (error) => {
      process.stderr.write(`no se pudo escribir el log: ${error.message}\n`);
    });
  }

  const propios = crearPropios();
  let hijo = null;
  // El proceso lanzado, como lo pide crearPropios.
  let comando = null;
  let codigoHijo = null;
  let fase = 'corriendo';
  let promesaFinal = null;
  let temporizador = null;
  let intervaloRegistro = null;
  let promesaEscritura = Promise.resolve();
  let job = null;
  // Si el comando quedo dentro del job; `asignacion` es la promesa que lo decide.
  let enJob = false;
  let asignacion = null;
  let conLanzador = false;
  let codigoComando = null;
  let esperaCodigo = null;
  let conservarRegistro = false;
  let archivo = null;
  // Hasta leer la real. El arranque de este proceso queda a menos de 2 s de ella:
  // con la hora de ahora, huerfanos.mjs podria darlo por muerto.
  let inicioPropio = Math.round(performance.timeOrigin);
  let observador = null;

  const escribirAhora = () =>
    escribirRegistro(estado, {
      version: VERSION_REGISTRO,
      pid: process.pid,
      inicioMs: inicioPropio,
      comando: comandoTexto,
      carpeta: process.cwd(),
      etiqueta: config.etiqueta,
      descendientes: [...propios.propios.values()],
    });

  const encolarEscritura = () => {
    promesaEscritura = promesaEscritura
      .then(() => escribirAhora())
      .catch((error) => avisar(`no se pudo escribir el registro: ${error.message}`));
    return promesaEscritura;
  };

  const destinoSalida = flujoLog || process.stdout;
  const destinoErrores = flujoLog || process.stderr;

  const esperarFinSalida = (limiteMs) => {
    if (!hijo) return Promise.resolve();
    const flujos = [hijo.stdout, hijo.stderr].filter(
      (flujo) => flujo && !flujo.readableEnded && !flujo.destroyed,
    );
    if (flujos.length === 0) return Promise.resolve();
    return Promise.race([
      Promise.all(
        flujos.map(
          (flujo) =>
            new Promise((resolver) => {
              flujo.once('end', resolver);
              flujo.once('close', resolver);
            }),
        ),
      ),
      new Promise((resolver) => {
        const limite = setTimeout(resolver, limiteMs);
        if (limite.unref) limite.unref();
      }),
    ]);
  };

  const cerrarLog = () =>
    new Promise((resolver) => {
      if (!flujoLog) return resolver();
      let resuelto = false;
      let limite = null;
      const terminar = () => {
        if (resuelto) return;
        resuelto = true;
        if (limite) clearTimeout(limite);
        resolver();
      };
      limite = setTimeout(terminar, 2000);
      try {
        flujoLog.end(terminar);
      } catch {
        terminar();
      }
    });

  const anotarFinal = (linea) => {
    (flujoLog || process.stderr).write(`${linea}\n`);
  };

  const dejarRegistro = (motivo) => {
    conservarRegistro = true;
    avisar(`${motivo}; el registro queda para huerfanos.mjs`);
  };

  const dejarSiSiguen = (vivos) => {
    if (vivos.length === 0) return;
    const cuales = vivos.map((vivo) => `${vivo.pid} ${vivo.nombre || ''}`.trim()).join(', ');
    dejarRegistro(`siguen vivos: ${cuales}`);
  };

  // Comprueba que los objetivos murieron. Devuelve los que siguen vivos, o null si
  // no se pudo saber.
  const comprobarCierre = async (objetivos, que, plazo) => {
    if (objetivos.length === 0) return [];
    const { lista, vivos, error } = await esperarQueMueran(objetivos, { plazo });
    // Un miembro del job que ninguna lista habia traido tambien va al registro. Si
    // no se pudo listar, `vivos` son todos los objetivos.
    for (const vivo of vivos) {
      const visto = (lista || [...propios.propios.values()]).find((proceso) => mismaIdentidad(proceso, vivo));
      propios.propios.set(vivo.pid, visto || vivo);
    }
    if (!lista) {
      dejarRegistro(`no se pudo comprobar ${que}: ${error.message}`);
      return null;
    }
    dejarSiSiguen(vivos);
    return vivos;
  };

  // Mata al ayudante de un job donde el comando no quedo.
  const soltarJob = async () => {
    const vacio = job;
    job = null;
    await vacio.descartar();
  };

  // Decide solo el job: aca no se cierra a nadie mas. Las listas dicen cual es el
  // host de consola, que no se cuenta porque sale solo cuando muere su cliente.
  const cerrarConJob = async (lista, plazo) => {
    const respondio = (await job.cerrar()) !== null;
    if (!respondio) avisar('el job no respondio al cerrar');
    // Sin respuesta se mato al ayudante y Windows cerro a los miembros, pero no se
    // sabe cuales eran: se miran los reconocidos.
    const vistos = [...propios.propios.values()];
    const miembros = respondio ? job.miembros : vistos;
    const vivos = await comprobarCierre(miembros.filter(({ inicioMs }) => inicioMs > 0), 'el cierre', plazo);
    // Ahi solo se nombra al que la lista final traia vivo y ya no esta.
    if (!respondio && !(lista && vivos)) return [];
    return miembros.filter((miembro) => {
      if (vivos && vivos.includes(miembro)) return false;
      const visto = (lista || vistos).find((proceso) => mismaIdentidad(proceso, miembro));
      // Uno que ninguna lista trae no tiene comando que mirar.
      return visto ? !esHostDeConsola(visto) : miembro.nombre.toLowerCase() !== 'conhost.exe';
    });
  };

  // Sin job, una sola pasada: el comando, con el identificador que Node tiene
  // abierto, y los que reconocio crearPropios.
  const cerrarSinJob = async (plazo) => {
    const objetivos = [...propios.propios.values()];
    const cerrados = [];
    let que = 'el cierre';
    if (comando && hijo.exitCode === null && hijo.signalCode === null && hijo.kill('SIGKILL')) {
      que = 'el cierre del comando';
      // Si ninguna lista lo trajo no se sabe su hora de inicio.
      cerrados.push(
        propios.propios.get(comando.pid) ||
          { pid: comando.pid, nombre: path.basename(hijo.spawnfile), inicioMs: 0 },
      );
    }
    const otros = objetivos.filter(({ pid }) => !comando || pid !== comando.pid);
    const onAviso = (error) => avisar(`no se pudieron cerrar todos: ${error.message}`);
    cerrados.push(...(await cerrarPorIdentidad(otros, { limiteMs: plazo.queda(), onAviso })));
    const vivos = await comprobarCierre(objetivos, que, plazo);
    // Sin job nadie mas cierra el host de consola, pero tampoco se cuenta.
    return cerrados.filter(
      (cerrado) => !(vivos && vivos.includes(cerrado)) && !esHostDeConsola(cerrado),
    );
  };

  const listarSeguro = async (limiteMs) => {
    if (process.env.PROCESOS_PRUEBA_FALLA_LISTA === '1') {
      avisar('no se pudo listar procesos: falla simulada');
      return null;
    }
    try {
      return await listarProcesos({ limiteMs });
    } catch (error) {
      avisar(`no se pudo listar procesos: ${error.message}`);
      return null;
    }
  };

  const salir = (codigo) => {
    process.exitCode = codigo;
    if (hijo) {
      const flujos = [hijo.stdout, hijo.stderr, hijo.stdio ? hijo.stdio[3] : null];
      for (const flujo of flujos) {
        if (flujo && !flujo.destroyed) {
          try {
            flujo.destroy();
          } catch {
            // El flujo ya estaba cerrado.
          }
        }
      }
    }
    const limite = setTimeout(() => process.exit(codigo), 3000);
    if (limite.unref) limite.unref();
  };

  const procesarLineaFd = (linea) => {
    if (linea.startsWith('error ')) {
      avisar(`error del comando: ${linea.slice('error '.length)}`);
      return;
    }
    if (linea.startsWith('codigo ')) {
      const numero = Number(linea.slice('codigo '.length).trim());
      if (!Number.isInteger(numero) || numero < 0) return;
      codigoComando = numero;
      if (esperaCodigo) {
        const resolver = esperaCodigo;
        esperaCodigo = null;
        resolver();
      }
    }
  };

  // Espera hasta ms el "codigo <n>" del fd 3. Devuelve true si llego.
  const esperarCodigoInformado = (ms) =>
    new Promise((resolver) => {
      if (codigoComando !== null) {
        resolver(true);
        return;
      }
      let resuelto = false;
      let limite = null;
      const terminar = () => {
        if (resuelto) return;
        resuelto = true;
        if (limite) clearTimeout(limite);
        if (esperaCodigo === terminar) esperaCodigo = null;
        resolver(codigoComando !== null);
      };
      esperaCodigo = terminar;
      limite = setTimeout(terminar, ms);
    });

  const finalizar = (motivo) => {
    if (fase !== 'corriendo') return promesaFinal;
    fase = 'terminando';

    const codigoProbable =
      motivo === 'tiempo' ? 124 : motivo === 'senal' ? 130 : codigoHijo === null ? 1 : codigoHijo;
    const plazo = crearPlazo(TOPE_MS - RESERVA_MS);
    // Solo se llega aqui si algo sin limite se cuelga, como el disco.
    const tope = setTimeout(() => {
      if (hijo && hijo.exitCode === null && hijo.signalCode === null) hijo.kill('SIGKILL');
      process.exit(codigoProbable);
    }, TOPE_MS);
    if (tope.unref) tope.unref();

    promesaFinal = (async () => {
      try {
        if (temporizador) clearTimeout(temporizador);
        if (intervaloRegistro) clearInterval(intervaloRegistro);
        if (observador) observador.detener();
        try {
          await promesaEscritura;
        } catch {
          // La escritura fallo; el registro puede no existir.
        }

        // Una asignacion a medias se espera: dice si decide el job o no.
        if (asignacion) await asignacion;
        if (job && !enJob) await soltarJob();

        const pedidaMs = performance.now();
        const lista = await listarSeguro(Math.min(PRIMER_LISTADO_MS, plazo.queda()));
        if (lista) propios.agregarLista(lista, comando, pedidaMs);
        else dejarRegistro('no se pudo listar procesos al terminar');

        const cerrados = enJob ? await cerrarConJob(lista, plazo) : await cerrarSinJob(plazo);
        for (const { pid, nombre, inicioMs } of cerrados) {
          const inicioTexto = inicioMs > 0 ? new Date(inicioMs).toISOString() : 'desconocido';
          anotarFinal(`[con-limite] cerrado pid=${pid} nombre=${nombre} inicio=${inicioTexto}`);
        }

        if (conservarRegistro) {
          // Con lo ultimo que se vio: si falta uno vivo, nadie lo encuentra despues.
          await encolarEscritura();
        } else if (archivo) {
          try {
            await borrarRegistro(archivo);
          } catch (error) {
            avisar(`no se pudo borrar el registro: ${error.message}`);
          }
        }

        await esperarFinSalida(3000);

        const codigo = codigoProbable;
        const segundos = Math.max(0, Math.round((Date.now() - inicio) / 1000));
        if (motivo === 'tiempo') {
          anotarFinal(`[con-limite] tiempo agotado tras ${config.minutosTexto} min`);
        }
        if (flujoLog) {
          flujoLog.write(
            `[con-limite] fin codigo=${codigo} segundos=${segundos} cerrados=${cerrados.length}\n`,
          );
          await cerrarLog();
        }
        // Si quedo algo vivo, el siguiente lo comprueba con el registro.
        await turnos?.soltar({ conRestos: conservarRegistro });
        salir(codigo);
      } catch (error) {
        // No se sabe que quedo vivo: el registro no se borra.
        avisar(`error al terminar: ${error.message}`);
        await turnos?.soltar({ conRestos: true });
        salir(codigoProbable);
      }
    })();

    return promesaFinal;
  };

  // Las senales se registran antes de esperar al ayudante del job: ese arranque
  // puede tardar varios segundos y una senal en esa ventana debe cerrar todo.
  for (const senal of SENALES) {
    process.on(senal, () => {
      if (fase === 'corriendo') finalizar('senal');
    });
  }

  const sinObservador = process.env.PROCESOS_PRUEBA_SIN_OBSERVADOR === '1';

  const actualizarPropios = (actualizar) => {
    const visto = () => comando !== null && propios.propios.has(comando.pid);
    const antes = visto();
    actualizar();
    // Apenas se ve el comando, sin esperar al registro periodico.
    if (!antes && visto()) encolarEscritura();
  };

  const observar = () => {
    if (sinObservador) return;
    observador = iniciarObservador({
      intervaloMs: pollMs,
      onLista(lista, pedidaMs) {
        actualizarPropios(() => propios.agregarLista(lista, comando, pedidaMs));
      },
      onAviso(error) {
        avisar(`observador: ${error.message}`);
      },
    });
  };

  // Con job, el ayudante dice quienes estan adentro y el observador se apaga: listar
  // el equipo entero cada 250 ms gasta un quinto de un nucleo por corrida.
  const mirarJob = async () => {
    const este = job;
    while (fase === 'corriendo') {
      const vivos = await este.mirar();
      if (fase !== 'corriendo') return;
      if (!vivos) {
        // Si el ayudante murio, el comando murio con el.
        if (!este.vivo) return;
        avisar('el job no dice que procesos tiene: se sigue con el observador');
        if (!observador) observar();
        return;
      }
      if (observador) observador.detener();
      observador = null;
      actualizarPropios(() => propios.reemplazar(vivos));
      await new Promise((resolver) => {
        setTimeout(resolver, pausaObservadorMs(pollMs)).unref();
      });
    }
  };

  // Desde el arranque, porque todavia no se sabe si habra job.
  observar();

  // Identidad propia (PID + hora de inicio) para el registro.
  try {
    const procesos = await listarProcesos();
    const propio = procesos.find((proceso) => proceso.pid === process.pid);
    if (propio) inicioPropio = propio.inicioMs;
  } catch (error) {
    avisar(`no se pudo listar procesos al arrancar: ${error.message}`);
  }
  if (fase !== 'corriendo') return promesaFinal;

  archivo = path.join(estado, nombreRegistro(process.pid, inicioPropio));

  try {
    await encolarEscritura();
  } catch (error) {
    avisar(`no se pudo escribir el registro: ${error.message}`);
  }
  if (fase !== 'corriendo') return promesaFinal;
  // Antes de lanzar: si este proceso muere, el siguiente sabe donde mirar.
  await turnos?.marcar(archivo);
  if (fase !== 'corriendo') return promesaFinal;

  // El ayudante sostiene el Job Object. Si no hay job se sigue como siempre,
  // con el observador y el registro.
  job = await iniciarJob({
    onAviso() {
      avisar('job no disponible: se sigue solo con el observador');
    },
  });

  if (fase !== 'corriendo') {
    // Llego una senal mientras se esperaba al ayudante: no se lanza el comando.
    if (job) await job.cerrar();
    return promesaFinal;
  }

  // Con job, lanza al lanzador, que espera a que lo suelten; sin job, el comando.
  const lanzar = () => {
    const opcionesHijo = {
      stdio: job ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    };
    const desdeMs = Date.now();
    conLanzador = job !== null;
    try {
      if (conLanzador) {
        hijo = spawn(process.execPath, [LANZADOR, ...config.comandoArgs], opcionesHijo);
      } else if (config.comandoArgs.length === 1) {
        hijo = spawn(config.comandoArgs[0], { ...opcionesHijo, shell: true });
      } else {
        hijo = spawn(config.comandoArgs[0], config.comandoArgs.slice(1), opcionesHijo);
      }
    } catch (error) {
      avisar(`no se pudo lanzar el comando: ${error.message}`);
      codigoHijo = 127;
    }

    // Enganchar todo justo despues del spawn: si el lanzador muere mientras se
    // espera la asignacion, el exit no se puede perder.
    if (hijo) {
      if (hijo.stdin) {
        hijo.stdin.on('error', () => {
          // El lanzador murio antes de soltarlo: lo informa su exit.
        });
      }
      hijo.stdout.pipe(destinoSalida, { end: false });
      hijo.stderr.pipe(destinoErrores, { end: false });

      const flujoFd = hijo.stdio ? hijo.stdio[3] : null;
      if (flujoFd) {
        let pendienteFd = '';
        flujoFd.setEncoding('utf8');
        flujoFd.on('error', () => {
          // El lanzador ya no esta.
        });
        flujoFd.on('data', (trozo) => {
          pendienteFd += trozo;
          let corte;
          while ((corte = pendienteFd.indexOf('\n')) !== -1) {
            const linea = pendienteFd.slice(0, corte).replace(/\r$/, '');
            pendienteFd = pendienteFd.slice(corte + 1);
            procesarLineaFd(linea);
          }
        });
      }

      const este = hijo;
      hijo.on('exit', async (codigo) => {
        // Un lanzador descartado: el comando ya va en otro proceso.
        if (hijo !== este) return;
        // Al volver de este aviso Node suelta su identificador y Windows puede reusar
        // el PID. Se espera antes lo que Date.now() puede ir atrasado, para que la
        // hora no quede antes del fin: se perderian sus ultimos hijos.
        if (process.platform === 'win32') {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, MARGEN_RELOJ_MS);
        }
        if (comando) comando.hastaMs = Date.now();
        // Fuera de la corrida solo se anota el codigo: finalizar lo usa para no
        // cerrar un PID que ya termino (y que Windows puede reusar).
        if (fase !== 'corriendo') {
          if (codigoHijo === null) codigoHijo = codigo === null ? 1 : codigo;
          return;
        }
        let final = codigo === null ? 1 : codigo;
        if (conLanzador) {
          const informado = await esperarCodigoInformado(1000);
          if (hijo !== este) return;
          if (fase !== 'corriendo') {
            // finalizar ya entro mientras se esperaba el codigo: solo se anota,
            // sin avisar nada.
            if (codigoHijo === null) codigoHijo = informado ? codigoComando : final;
            return;
          }
          if (informado) {
            final = codigoComando;
          } else {
            avisar('el comando termino sin informar su codigo (job cerrado desde fuera)');
            if (final === 0) final = 1;
          }
        }
        codigoHijo = final;
        if (fase === 'corriendo') finalizar('normal');
      });
      hijo.on('error', (error) => {
        if (hijo !== este) return;
        avisar(`error del comando: ${error.message}`);
        if (codigoHijo === null) codigoHijo = 127;
        if (fase === 'corriendo') finalizar('normal');
      });
    }

    if (hijo && Number.isInteger(hijo.pid)) {
      comando = { pid: hijo.pid, desdeMs, lanzadoMs: Date.now(), existeMs: performance.now(), hastaMs: null };
    }
  };

  const lanzadoMs = Date.now();
  lanzar();

  // Registro periodico y limite de tiempo: se crean en el mismo tramo sincrono
  // del spawn, antes de cualquier await. Si finalizar entra durante la espera
  // de la asignacion (o porque el spawn fallo), ya los encuentra y los limpia.
  // Nada nuevo se crea despues de un await.
  intervaloRegistro = setInterval(() => {
    encolarEscritura();
  }, pollMs);

  if (config.minutos) {
    const restante = Math.max(0, lanzadoMs + config.minutos * 60000 - Date.now());
    temporizador = setTimeout(() => {
      if (fase === 'corriendo') finalizar('tiempo');
    }, restante);
  }

  if (job && hijo && fase === 'corriendo') {
    const esperaAsignar = Number(process.env.PROCESOS_PRUEBA_ESPERA_ASIGNAR_MS);
    if (Number.isFinite(esperaAsignar) && esperaAsignar > 0) {
      await new Promise((resolver) => {
        const limite = setTimeout(resolver, esperaAsignar);
        if (limite.unref) limite.unref();
      });
    }
    if (fase === 'corriendo') {
      asignacion = (async () => {
        enJob = await job.asignar(hijo.pid);
        if (enJob) {
          if (!sinObservador) mirarJob();
          return;
        }
        avisar(`no se pudo asignar el comando al job: ${job.respuestaAsignacion || 'sin respuesta'}`);
        // Si no respondio, el lanzador pudo quedar adentro y va a morir con el job.
        // Todavia no corrio nada: se lo descarta y se lanza el comando sin job.
        const descartado = hijo;
        hijo = null;
        comando = null;
        descartado.kill('SIGKILL');
        await soltarJob();
        if (fase === 'corriendo') lanzar();
      })();
      await asignacion;
    }
  }

  // Solo se suelta al lanzador si sigue la corrida: si hubo una senal mientras
  // se esperaba, el comando no debe arrancar.
  if (fase === 'corriendo' && hijo && hijo.stdin) {
    try {
      hijo.stdin.write('x');
      hijo.stdin.end();
    } catch {
      // El lanzador ya no esta.
    }
  } else if (!hijo && fase === 'corriendo') {
    finalizar('normal');
  }
}

main();
