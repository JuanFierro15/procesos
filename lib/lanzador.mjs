// Espera a que con-limite lo meta en el job y recien entonces lanza el comando.
// Por el fd 3 informa el error de lanzamiento y el codigo del comando: si muere
// sin informar (job cerrado desde fuera), con-limite no lo da por exito.
import { spawn } from 'node:child_process';
import { readSync, writeSync } from 'node:fs';

let leidos = 0;
try { leidos = readSync(0, Buffer.alloc(1)); } catch { leidos = 0; }
if (leidos === 0) process.exit(125); // con-limite murio antes de soltar

const args = process.argv.slice(2);
const opciones = { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true };
const informar = (linea) => {
  try { writeSync(3, `${linea}\n`); } catch { /* con-limite ya no esta */ }
};
const fallo = (error) => {
  informar(`error ${error.message}`);
  informar('codigo 127');
  process.exitCode = 127;
};
try {
  const hijo = args.length === 1
    ? spawn(args[0], { ...opciones, shell: true })
    : spawn(args[0], args.slice(1), opciones);
  hijo.on('error', fallo);
  hijo.on('exit', (codigo) => {
    const final = codigo === null ? 1 : codigo;
    informar(`codigo ${final}`);
    process.exit(final);
  });
} catch (error) {
  fallo(error);
}
