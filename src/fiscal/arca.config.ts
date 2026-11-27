// Certificado con el que Tavolapp se identifica ante ARCA. Es uno solo para toda la plataforma: cada negocio
// autoriza ese CUIT en ARCA para que facture en su nombre. Se configura con variables de entorno, nunca en el código:
//   ARCA_ENV=homologacion | produccion       (por defecto, homologacion = pruebas)
//   ARCA_CERT_PATH / ARCA_KEY_PATH           rutas a los archivos (en tu compu)
//   ARCA_CERT_BASE64 / ARCA_KEY_BASE64       el contenido en base64 (en el servidor)
import { createPrivateKey, X509Certificate } from 'crypto';
import { readFileSync } from 'fs';
import { ArcaEnv } from './arca/codes';

export interface ArcaConfig {
  env: ArcaEnv;
  certPem: string;
  keyPem: string;
  /** CUIT dueño del certificado: el que cada negocio tiene que autorizar. */
  representativeCuit: string;
  fingerprint: string;
  certExpires: string; // ISO
}

export type ArcaSetup = { env: ArcaEnv; config: ArcaConfig; problem: null } | { env: ArcaEnv; config: null; problem: string };

export function loadArcaConfig(vars: NodeJS.ProcessEnv = process.env, now = new Date()): ArcaSetup {
  const env: ArcaEnv = vars.ARCA_ENV?.trim() === 'produccion' ? 'produccion' : 'homologacion';
  const problem = (message: string): ArcaSetup => ({ env, config: null, problem: message });

  const read = (name: 'CERT' | 'KEY'): string | null => {
    const inline = vars[`ARCA_${name}_BASE64`]?.trim();
    if (inline) return Buffer.from(inline, 'base64').toString('utf8');
    const path = vars[`ARCA_${name}_PATH`]?.trim();
    return path ? readFileSync(path, 'utf8') : null;
  };

  let certPem: string | null;
  let keyPem: string | null;
  try {
    certPem = read('CERT');
    keyPem = read('KEY');
  } catch {
    return problem('No se pudo leer el certificado o la clave: revisá las rutas configuradas');
  }
  if (!certPem || !keyPem) return problem('Falta configurar el certificado de ARCA en el servidor');

  try {
    const certificate = new X509Certificate(certPem);
    if (!certificate.checkPrivateKey(createPrivateKey(keyPem))) return problem('El certificado de ARCA no corresponde a la clave privada');
    const cuit = /serialNumber=CUIT (\d{11})/.exec(certificate.subject)?.[1];
    if (!cuit) return problem('El certificado no tiene el CUIT: no parece un certificado de ARCA');
    const expires = new Date(certificate.validTo);
    if (expires.getTime() < now.getTime()) return problem('El certificado de ARCA está vencido');
    return {
      env,
      problem: null,
      config: { env, certPem, keyPem, representativeCuit: cuit, fingerprint: certificate.fingerprint256.replace(/:/g, '').slice(0, 24), certExpires: expires.toISOString() },
    };
  } catch {
    return problem('El certificado o la clave de ARCA no se pueden leer');
  }
}
