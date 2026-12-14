import { startService } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';

async function main(): Promise<void> {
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
    await startService({ config, logger });
  } catch (error) {
    logger.error('service_bootstrap_failed', { error });
    process.exit(1);
  }
}

void main();
