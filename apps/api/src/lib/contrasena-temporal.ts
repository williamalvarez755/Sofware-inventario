import { randomInt } from 'node:crypto';

/**
 * Contraseña temporal legible por teléfono: sin caracteres ambiguos (l/1/O/0),
 * porque alguien se la va a dictar a otra persona —el super admin al cliente,
 * el dueño al cajero— en una llamada o por WhatsApp (D-029).
 *
 * Siempre se entrega junto con `mustChangePassword`: la conocen dos personas,
 * así que no puede quedar puesta.
 */
export function contrasenaTemporal(): string {
  const letras = 'abcdefghijkmnpqrstuvwxyz';
  const digitos = '23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += letras[randomInt(letras.length)];
  out += '-';
  for (let i = 0; i < 4; i++) out += digitos[randomInt(digitos.length)];
  return out;
}
