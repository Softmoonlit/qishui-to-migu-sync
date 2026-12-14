import fs from 'node:fs';
import { startService } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { registerShutdownSignals } from './shutdown.js';

async function main(): Promise<void> {
  if (fs.existsSync('.env') && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile('.env');
  }

  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const logger = createLogger({
    level: config.logLevel,
    format: config.logFormat,
  });

  try {
    const service = await startService({ config, logger });
    registerShutdownSignals({
      onShutdown: (signal) => service.shutdown(signal),
    });
  } catch (error) {
    logger.error('service_bootstrap_failed', { error });
    process.exit(1);
  }
}

void main();
