// Ocupa el lugar de lib/procesos.mjs en un huerfanos.mjs que corre sin cambios: la
// lista de procesos es la de SIMULADOS y no se cierra a nadie, solo se anota.
import * as real from '../lib/procesos.mjs';

export * from '../lib/procesos.mjs';

const vivos = new Map(JSON.parse(process.env.SIMULADOS).map((proceso) => [proceso.pid, proceso]));

export const listarProcesos = async () => [...vivos.values()];

export const cerrarPorIdentidad = async (procesos) => {
  const cerrados = procesos.filter((proceso) => real.mismaIdentidad(vivos.get(proceso.pid), proceso));
  for (const { pid } of cerrados) {
    vivos.delete(pid);
    process.stdout.write(`se cierra ${pid}\n`);
  }
  return cerrados;
};

export const esperarQueMueran = async (objetivos) => {
  const lista = await listarProcesos();
  return { lista, vivos: objetivos.filter((uno) => lista.some((otro) => real.mismaIdentidad(uno, otro))) };
};
