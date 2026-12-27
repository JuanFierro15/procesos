#!/usr/bin/env node
// Encuentra lo que quedo vivo de corridas de con-limite que murieron de golpe,
// y los navegadores headless abandonados. Los lista o los cierra. Los de un
// registro sin version solo los informa: pueden ser ajenos.

import { fileURLToPath } from 'node:url';
import {
  VERSION_REGISTRO,
  borrarRegistro,
  carpetaEstado,
  cerrarPorIdentidad,
  conLimiteVivo,
  edadNavegadorMs,
  elegirHuerfanos,
  elegirSinComprobar,
  esperarQueMueran,
  leerRegistro,
  leerRegistros,
  listarProcesos,
  propiosDe,
  vivosDeRegistro,
} from './lib/procesos.mjs';

const RUTA = fileURLToPath(import.meta.url);

const USO = 'uso: node huerfanos.mjs [--cerrar | --resumen]';

function recortar(texto, limite = 120) {
  const valor = typeof texto === 'string' ? texto : '';
  return valor.slice(0, limite);
}

function minutosVivo(ahoraMs, inicioMs) {
  if (!Number.isFinite(inicioMs)) return 0;
  return Math.max(0, Math.floor((ahoraMs - inicioMs) / 60000));
}

function nombresDe(procesos) {
  return [...new Set(procesos.map(({ nombre }) => nombre).filter(Boolean))].join(', ');
}

async function main() {
  const argumentos = process.argv.slice(2);
  const desconocido = argumentos.find(
    (argumento) => argumento !== '--cerrar' && argumento !== '--resumen',
  );
  if (desconocido !== undefined) {
    process.stderr.write(`huerfanos: argumento desconocido: ${desconocido}\n${USO}\n`);
    process.exitCode = 2;
    return;
  }
  const modoCerrar = argumentos.includes('--cerrar');
  const modoResumen = argumentos.includes('--resumen');
  if (modoCerrar && modoResumen) {
    process.stderr.write(`huerfanos: --cerrar y --resumen no van juntos\n${USO}\n`);
    process.exitCode = 2;
    return;
  }

  const estado = carpetaEstado();
  const { registros, errores } = await leerRegistros(estado);
  for (const error of errores) process.stderr.write(`${error}\n`);

  let procesos = null;
  try {
    procesos = await listarProcesos();
  } catch (error) {
    process.stderr.write(`no se pudo obtener la lista de procesos: ${error.message}\n`);
  }

  const ahoraMs = Date.now();
  const limiteEdad = edadNavegadorMs();
  const propios = procesos ? [...propiosDe(process.pid, procesos)] : [process.pid];

  const huerfanos = elegirHuerfanos({
    registros,
    procesos: procesos || [],
    ahoraMs,
    edadNavegadorMs: limiteEdad,
    propios,
  });
  const sinComprobar = elegirSinComprobar({ registros, procesos: procesos || [], propios });

  if (modoCerrar) {
    const onAviso = (error) => process.stderr.write(`no se pudieron cerrar todos: ${error.message}\n`);
    let cerrados = (await cerrarPorIdentidad(huerfanos, { onAviso })).length;
    let listaParaBorrar = procesos;
    if (huerfanos.length > 0) {
      // La lista de antes de cerrar ya no sirve: sin la de despues no se borra nada.
      const { lista, vivos, error } = await esperarQueMueran(huerfanos, { limiteMs: 5000, intervaloMs: 200 });
      listaParaBorrar = lista;
      if (lista) {
        cerrados = huerfanos.length - vivos.length;
      } else {
        process.stderr.write(
          `no se pudo listar procesos despues de cerrar; los registros quedan: ${error.message}\n`,
        );
      }
    }

    // Borrar los registros abandonados (tambien los que ya no tienen procesos vivos).
    // Nunca se borra el registro de un con-limite vivo ni un registro invalido.
    for (const registro of registros) {
      if (!listaParaBorrar) break;
      if (conLimiteVivo(registro, listaParaBorrar)) continue;
      // Pudo cambiar desde que se leyo. Su con-limite ya no esta: nadie mas lo escribe.
      let actual;
      try {
        actual = await leerRegistro(registro.archivo);
      } catch (error) {
        process.stderr.write(`no se pudo volver a leer ${registro.archivo}; queda: ${error.message}\n`);
      }
      if (!actual) continue;
      // El registro es lo unico que dice que esos procesos eran nuestros.
      const vivos = vivosDeRegistro(actual, listaParaBorrar);
      if (vivos.length > 0) {
        const cuales = vivos.map((vivo) => `${vivo.pid} ${vivo.nombre}`.trim()).join(', ');
        const motivo =
          registro.version === VERSION_REGISTRO
            ? 'siguen vivos y su registro queda'
            : 'de un registro viejo, sin comprobar: no se cierran y su registro queda';
        process.stderr.write(`${motivo}: ${cuales}\n`);
        continue;
      }
      try {
        await borrarRegistro(registro.archivo);
      } catch (error) {
        process.stderr.write(`no se pudo borrar ${registro.archivo}: ${error.message}\n`);
      }
    }

    process.stdout.write(`cerrados: ${cerrados}\n`);
    return;
  }

  if (modoResumen) {
    if (huerfanos.length > 0) {
      process.stdout.write(
        `Procesos huerfanos de corridas anteriores: ${huerfanos.length} (${nombresDe(huerfanos)}). ` +
          `Cierralos con: node "${RUTA}" --cerrar\n`,
      );
    }
    if (sinComprobar.length > 0) {
      process.stdout.write(
        `Procesos de registros viejos, sin comprobar: ${sinComprobar.length} (${nombresDe(sinComprobar)}). ` +
          `Miralos con: node "${RUTA}"\n`,
      );
    }
    return;
  }

  const imprimir = ({ pid, nombre, inicioMs, origen, comando }) => {
    const minutos = minutosVivo(ahoraMs, inicioMs);
    process.stdout.write(`${pid} ${nombre} ${minutos} min ${origen} ${recortar(comando)}\n`);
  };
  huerfanos.forEach(imprimir);
  process.stdout.write(`${huerfanos.length} procesos huerfanos\n`);
  if (sinComprobar.length > 0) {
    process.stdout.write('De registros viejos, sin comprobar (pueden ser ajenos; --cerrar no los cierra):\n');
    sinComprobar.forEach(imprimir);
  }
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exitCode = 1;
});
