#!/usr/bin/env node
// Lanza un comando con limite de tiempo opcional, registra el arbol de procesos
// que va creando y, al terminar (bien, por tiempo o por una senal), cierra todo
// lo que quede vivo de ese arbol. Nunca cierra procesos que no haya lanzado.

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  armarArbol,
  borrarRegistro,
  carpetaEstado,
  cerrarProceso,
  crearPlazo,
  escribirRegistro,
  esHostDeConsola,
  esperarQueMueran,
  iniciarJob,
  iniciarObservador,
  intervaloPollMs,
  listarProcesos,
  mismoInicio,
  nombreRegistro,
} from './lib/procesos.mjs';

const USO =
  'uso: node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] -- <comando> [args...]';

const LANZADOR = fileURLToPath(new URL('./lib/lanzador.mjs', import.meta.url));

// Terminar tarda TOPE_MS como maximo. Listar, cerrar y esperar se reparten un
// solo plazo, que acaba RESERVA_MS antes: lo que falta despues son el job (5 s),
// la salida (3 s) y el log (2 s). El primer listado no puede gastarse el plazo:
// tiene que quedar para cerrar el comando.
const TOPE_MS = 30000;
const RESERVA_MS = 12000;
const PRIMER_LISTADO_MS = 9000;

function leerArgumentos(argv) {
  let minutos = null;
  let minutosTexto = null;
  let log = null;
  let etiqueta = '';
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
    return { error: 'uso' };
  }

  if (separador === -1) return { error: 'uso' };
  const comandoArgs = argv.slice(separador + 1);
  if (comandoArgs.length === 0) return { error: 'uso' };
  return { minutos, minutosTexto, log, etiqueta, comandoArgs };
}

async function main() {
  const config = leerArgumentos(process.argv.slice(2));
  if (config.error) {
    if (config.error === 'minutos') {
      process.stderr.write('--minutos debe ser un numero mayor que 0\n');
    } else {
      process.stderr.write(`${USO}\n`);
    }
    process.exitCode = 2;
    return;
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

  const avisar = (mensaje) => {
    process.stderr.write(`[con-limite] ${mensaje}\n`);
  };

  const observados = new Map();
  let hijo = null;
  let raiz = null;
  let inicioLanzamiento = null;
  let codigoHijo = null;
  let fase = 'corriendo';
  let promesaFinal = null;
  let temporizador = null;
  let intervaloRegistro = null;
  let promesaEscritura = Promise.resolve();
  let provisional = null;
  let job = null;
  let codigoComando = null;
  let esperaCodigo = null;
  let cerrados = 0;
  let conservarRegistro = false;
  let archivo = null;
  let inicioPropio = Date.now();
  let observador = null;

  const esRaizRegistrada = (proceso) =>
    Boolean(raiz) && proceso.pid === raiz.pid && mismoInicio(proceso.inicioMs, raiz.inicioMs);

  // Descendientes del registro: el arbol observado mas el comando lanzado, que
  // armarArbol deja afuera por ser la raiz. Va una sola vez: el proceso real si
  // ya se vio, o el provisional del lanzamiento si todavia no aparece.
  const descendientesConRaiz = (procesos) => {
    if (!raiz) return [];
    const descendientes = armarArbol({ raiz, procesos });
    if (descendientes.some(esRaizRegistrada)) return descendientes;
    const real = procesos.find((proceso) => proceso !== provisional && esRaizRegistrada(proceso));
    const entrada = real || provisional;
    if (entrada) descendientes.push(entrada);
    return descendientes;
  };

  const escribirAhora = async () => {
    const descendientes = descendientesConRaiz([...observados.values()]);
    await escribirRegistro(estado, {
      pid: process.pid,
      inicioMs: inicioPropio,
      comando: comandoTexto,
      carpeta: process.cwd(),
      etiqueta: config.etiqueta,
      descendientes,
    });
  };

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

  const anotar = (lista) => {
    for (const proceso of lista) {
      const clave = `${proceso.pid}|${proceso.inicioMs}`;
      if (!observados.has(clave)) observados.set(clave, proceso);
    }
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

        let lista = await listarSeguro(Math.min(PRIMER_LISTADO_MS, plazo.queda()));
        if (lista) anotar(lista);
        else dejarRegistro('no se pudo listar procesos al terminar');

        // Si mataron o vencieron al comando, cerrar su arbol. Nunca un PID que
        // ya termino: Windows puede haberlo reusado apenas salio.
        if (
          motivo !== 'normal' &&
          hijo &&
          hijo.exitCode === null &&
          hijo.signalCode === null
        ) {
          if (!lista) {
            // Sin lista no se puede confirmar el inicio, pero Node mantiene
            // reservado el PID del hijo mientras no lo recoja: es seguro.
            if (codigoHijo === null && (await cerrarProceso(hijo.pid, { limiteMs: plazo.queda() }))) cerrados++;
          } else {
            const objetivoHijo = lista.find(
              (proceso) =>
                proceso.pid === hijo.pid &&
                (raiz ? mismoInicio(proceso.inicioMs, raiz.inicioMs) : proceso.inicioMs >= inicioLanzamiento - 2000),
            );
            if (objetivoHijo) {
              if (await cerrarProceso(hijo.pid, { limiteMs: plazo.queda() })) cerrados++;
              const resultado = await esperarQueMueran([objetivoHijo], { limiteMs: 5000, plazo });
              if (resultado.lista) {
                anotar(resultado.lista);
                dejarSiSiguen(resultado.vivos);
              } else {
                dejarRegistro(`no se pudo comprobar el cierre del comando: ${resultado.error.message}`);
              }
              // Si fallo, la de antes ya no sirve para cerrar por PID.
              lista = resultado.lista;
            }
          }
        }

        // Ultima lista y descendientes registrados que sigan vivos. El comando
        // (la raiz) no se cierra aca: con tiempo agotado o una senal ya se cerro
        // arriba, y en una salida normal ya termino.
        const descendientes = descendientesConRaiz([...observados.values()]);

        const objetivos = [];
        if (lista) {
          for (const descendiente of descendientes) {
            if (esRaizRegistrada(descendiente)) continue;
            const vivo = lista.some(
              (proceso) =>
                proceso.pid === descendiente.pid &&
                mismoInicio(proceso.inicioMs, descendiente.inicioMs),
            );
            if (!vivo) continue;
            objetivos.push(descendiente);
            if (await cerrarProceso(descendiente.pid, { limiteMs: plazo.queda() })) {
              // El host de consola se cierra (sin job nadie mas lo haria), pero no
              // se cuenta: sale solo cuando muere su cliente. Si la lista final
              // fallo y el job lo cierra, si se cuenta (no se sabe que lo es).
              if (!esHostDeConsola(descendiente)) cerrados++;
            }
          }
        }
        if (objetivos.length > 0) {
          const resultado = await esperarQueMueran(objetivos, { limiteMs: 4000, plazo });
          if (resultado.lista) dejarSiSiguen(resultado.vivos);
          else dejarRegistro(`no se pudo comprobar el cierre: ${resultado.error.message}`);
        }

        // El job cierra lo que el observador no alcanzo a ver, tambien si fallo
        // la lista. Devuelve los PID que seguian vivos.
        if (job) {
          const quedaban = await job.cerrar();
          if (quedaban === null) avisar('el job no respondio al cerrar');
          else cerrados += quedaban.length;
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
          const linea = `[con-limite] tiempo agotado tras ${config.minutosTexto} min\n`;
          if (flujoLog) flujoLog.write(linea);
          else process.stderr.write(linea);
        }
        if (flujoLog) {
          flujoLog.write(
            `[con-limite] fin codigo=${codigo} segundos=${segundos} cerrados=${cerrados}\n`,
          );
          await cerrarLog();
        }
        salir(codigo);
      } catch (error) {
        // No se sabe que quedo vivo: el registro no se borra.
        avisar(`error al terminar: ${error.message}`);
        salir(codigoProbable);
      }
    })();

    return promesaFinal;
  };

  // Las senales se registran antes de esperar al ayudante del job: ese arranque
  // puede tardar varios segundos y una senal en esa ventana debe cerrar todo.
  const senales = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (process.platform === 'win32') senales.push('SIGBREAK');
  for (const senal of senales) {
    process.on(senal, () => {
      if (fase === 'corriendo') finalizar('senal');
    });
  }

  observador =
    process.env.PROCESOS_PRUEBA_SIN_OBSERVADOR === '1'
      ? { detener() {} }
      : iniciarObservador({
          intervaloMs: pollMs,
          onLista(lista) {
            for (const proceso of lista) {
              const clave = `${proceso.pid}|${proceso.inicioMs}`;
              if (!observados.has(clave)) observados.set(clave, proceso);
              if (
                hijo !== null &&
                proceso.pid === hijo.pid &&
                inicioLanzamiento !== null &&
                proceso.inicioMs >= inicioLanzamiento - 2000 &&
                (raiz === null || raiz.inicioMs !== proceso.inicioMs)
              ) {
                raiz = { pid: proceso.pid, inicioMs: proceso.inicioMs };
                encolarEscritura();
              }
            }
          },
          onAviso(error) {
            avisar(`observador: ${error.message}`);
          },
        });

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

  const opcionesHijo = {
    stdio: job ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  };
  inicioLanzamiento = Date.now();
  try {
    if (job) {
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

    hijo.on('exit', async (codigo) => {
      // Fuera de la corrida solo se anota el codigo: finalizar lo usa para no
      // cerrar un PID que ya termino (y que Windows puede reusar).
      if (fase !== 'corriendo') {
        if (codigoHijo === null) codigoHijo = codigo === null ? 1 : codigo;
        return;
      }
      let final = codigo === null ? 1 : codigo;
      if (job) {
        const informado = await esperarCodigoInformado(1000);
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
      avisar(`error del comando: ${error.message}`);
      if (codigoHijo === null) codigoHijo = 127;
      if (fase === 'corriendo') finalizar('normal');
    });
  }

  // Raiz provisional: el comando pudo terminar antes de la primera observacion.
  // Con esto sus hijos se reconocen y se cierran igual.
  if (hijo && Number.isInteger(hijo.pid) && hijo.pid > 0) {
    raiz = { pid: hijo.pid, inicioMs: inicioLanzamiento };
    provisional = {
      pid: hijo.pid,
      ppid: process.pid,
      nombre: path.basename(config.comandoArgs[0]),
      comando: comandoTexto,
      inicioMs: inicioLanzamiento,
    };
    observados.set(`${provisional.pid}|${provisional.inicioMs}`, provisional);
    encolarEscritura();
  }

  // Registro periodico y limite de tiempo: se crean en el mismo tramo sincrono
  // del spawn, antes de cualquier await. Si finalizar entra durante la espera
  // de la asignacion (o porque el spawn fallo), ya los encuentra y los limpia.
  // Nada nuevo se crea despues de un await.
  intervaloRegistro = setInterval(() => {
    encolarEscritura();
  }, pollMs);

  if (config.minutos) {
    const restante = Math.max(0, inicioLanzamiento + config.minutos * 60000 - Date.now());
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
      const asignado = await job.asignar(hijo.pid);
      if (!asignado) {
        const respuesta = job.respuestaAsignacion || 'sin respuesta';
        avisar(`no se pudo asignar el comando al job: ${respuesta}`);
      }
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
