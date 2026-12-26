// Se precarga (--import) en con-limite para probar la ventana de asignacion sin
// medir tiempos. La ventana sigue abierta hasta que la prueba crea `soltar`, o
// hasta que con-limite ya no tiene nada mas que esperar: ahi puede crear un
// temporizador tardio. Si termina solo, escribe `termino-solo`; con un
// temporizador vivo, con-limite tiene que forzar su salida y no lo escribe.

import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const carpeta = process.env.PROCESOS_PRUEBA_VENTANA;
const ventanaMs = Number(process.env.PROCESOS_PRUEBA_ESPERA_ASIGNAR_MS);
const crear = globalThis.setTimeout;
let cerrarVentana = null;

globalThis.setTimeout = (funcion, ms, ...resto) => {
  if (ms !== ventanaMs) return crear(funcion, ms, ...resto);
  const sondeo = setInterval(() => {
    if (existsSync(path.join(carpeta, 'soltar'))) cerrarVentana?.();
  }, 25);
  sondeo.unref();
  cerrarVentana = () => {
    cerrarVentana = null;
    clearInterval(sondeo);
    funcion();
  };
  return sondeo;
};

// Solo se emite si no queda nada vivo; con process.exit() no.
process.on('beforeExit', () => {
  if (cerrarVentana) {
    cerrarVentana();
    // Una vuelta mas, para que con-limite siga despues de su espera.
    crear(() => {}, 0);
    return;
  }
  writeFileSync(path.join(carpeta, 'termino-solo'), '');
});
